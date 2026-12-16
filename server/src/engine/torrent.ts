import { createHash, webcrypto } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { Socket } from 'node:net';
import { join } from 'node:path';
import { BDict, decode, encode, isDict } from '../bencode/bencode.js';
import type { WorkerPool } from '../compression/pool.js';
import type { IDhtNode } from '../discovery/dht.js';
import { AnnounceEvent, announce } from '../discovery/tracker-client.js';
import { Metainfo, parseInfo } from '../torrent/metainfo.js';
import { Bitfield } from './bitfield.js';
import { Choker } from './choker.js';
import { PeerOwner, PeerSession } from './peer-session.js';
import { BlockRequest, PartialPiece, PieceManager } from './piece-manager.js';
import { SpeedMeter, TokenBucketLimiter } from './rate.js';
import { RarestFirstStrategy, SequentialStrategy } from './selection.js';
import { Storage } from './storage.js';
import { BLOCK, decodeCompactPeers, encodeCompactPeers } from './wire.js';

export type Mode = 'running' | 'paused' | 'stopped';
export type State =
  | 'RESOLVING_METADATA' | 'AWAITING_SELECTION' | 'CHECKING' | 'DOWNLOADING'
  | 'SEEDING' | 'PAUSED' | 'STOPPED' | 'FINISHED' | 'ERROR';

export interface EngineContext {
  readonly peerId: Buffer;
  readonly listenPort: number;
  readonly dht: IDhtNode | undefined;
  readonly pool: WorkerPool;
  readonly up: TokenBucketLimiter;
  readonly down: TokenBucketLimiter;
  readonly maxPeers: number;
  readonly uploadSlots: number;
  readonly stateDir: string;
  isBanned(host: string, port: number): boolean;
  ban(host: string, port: number): void;
}

export interface PieceReport { piece: number; size: number; ok: boolean; peers: string[]; ms: number }

export interface TorrentListener {
  metadata(t: Torrent): void;
  piece(t: Torrent, r: PieceReport): void;
  fileComplete(t: Torrent, file: number): void;
  finished(t: Torrent): void;
  log(t: Torrent, level: 'info' | 'warn' | 'error', message: string): void;
}

export interface TrackerState {
  url: string;
  status: 'idle' | 'updating' | 'working' | 'error';
  message: string;
  seeds: number;
  peers: number;
  nextAt: number;
  failures: number;
  /** The tracker has accepted our "started" event. */
  joined: boolean;
}

interface Candidate { host: string; port: number; source: string; nextTry: number; failures: number }

export interface TorrentInit {
  infoHash: Buffer;
  name: string;
  trackers: string[];
  savePath: string;
  meta?: Metainfo;
  mode: Mode;
  hold?: boolean;
  sequential?: boolean;
  uploaded?: number;
  downloaded?: number;
  filePriorities?: number[];
}

const MAX_METADATA = 16 * 1024 * 1024;
const MAX_UNWRITTEN = 128 * 1024 * 1024;
const MAX_CANDIDATES = 1000;

/** One torrent and its swarm: finds peers, schedules blocks, verifies pieces, seeds them back. */
export class Torrent implements PeerOwner {
  readonly infoHash: Buffer;
  readonly hash: string;
  readonly peers = new Set<PeerSession>();
  readonly upLimit = new TokenBucketLimiter();
  readonly downLimit = new TokenBucketLimiter();
  readonly up = new SpeedMeter();
  readonly down = new SpeedMeter();
  readonly trackers: TrackerState[];
  savePath: string;
  name: string;
  meta?: Metainfo;
  storage?: Storage;
  pieces?: PieceManager<PeerSession>;
  mode: Mode;
  hold: boolean;
  error?: string;
  checking?: { done: number; total: number };
  wasted = 0;
  hashFailures = 0;
  filePriority: number[] = [];
  fileDone: number[] = [];
  dhtStatus: { message: string; peers: number; nextAt: number } = { message: '', peers: 0, nextAt: 0 };

  private sequential_: boolean;
  private readonly uploadedBefore: number;
  private readonly downloadedBefore: number;
  private readonly candidates = new Map<string, Candidate>();
  private readonly choker: Choker<PeerSession>;
  private readonly metadataFetches = new Map<PeerSession, { parts: (Buffer | undefined)[]; size: number }>();
  private unwritten = 0;
  private seconds = 0;
  private completedAnnounced = false;
  private resumeDirty = false;
  private closing = false;

  constructor(private readonly ctx: EngineContext, private readonly listener: TorrentListener, init: TorrentInit) {
    this.infoHash = init.infoHash;
    this.hash = init.infoHash.toString('hex');
    this.name = init.name;
    this.savePath = init.savePath;
    this.mode = init.mode;
    this.hold = init.hold ?? false;
    this.sequential_ = init.sequential ?? false;
    this.uploadedBefore = init.uploaded ?? 0;
    this.downloadedBefore = init.downloaded ?? 0;
    this.trackers = init.trackers.map((url) => ({ url, status: 'idle', message: '', seeds: 0, peers: 0, nextAt: 0, failures: 0, joined: false }));
    this.choker = new Choker(ctx.uploadSlots);
    if (init.meta) this.attach(init.meta, init.filePriorities);
  }

  // ---- derived state -------------------------------------------------------

  get peerId(): Buffer { return this.ctx.peerId; }
  get listenPort(): number { return this.ctx.listenPort; }
  get dhtPort(): number | undefined { return this.ctx.dht?.port; }
  get pieceCount(): number | undefined { return this.meta?.pieceCount; }
  get metadataSize(): number | undefined { return this.meta?.infoRaw.length; }
  get uploaded(): number { return this.uploadedBefore + this.up.total; }
  get downloaded(): number { return this.downloadedBefore + this.down.total; }
  get complete(): boolean { return this.pieces?.complete ?? false; }
  get wantedSize(): number { return this.meta?.files.reduce((n, f, i) => n + (this.filePriority[i] > 0 ? f.length : 0), 0) ?? 0; }
  get wantedDone(): number { return this.fileDone.reduce((n, d, i) => n + (this.filePriority[i] > 0 ? d : 0), 0); }
  get haveBytes(): number { return this.fileDone.reduce((a, b) => a + b, 0); }
  get sequential(): boolean { return this.sequential_; }

  set sequential(v: boolean) {
    this.sequential_ = v;
    if (this.pieces) this.pieces.strategy = v ? new SequentialStrategy() : new RarestFirstStrategy();
  }

  get state(): State {
    if (this.error) return 'ERROR';
    if (this.checking) return 'CHECKING';
    if (!this.meta) return this.mode === 'stopped' ? 'STOPPED' : 'RESOLVING_METADATA';
    if (this.hold) return 'AWAITING_SELECTION';
    if (this.mode === 'paused') return 'PAUSED';
    if (this.mode === 'stopped') return this.complete ? 'FINISHED' : 'STOPPED';
    return this.complete ? 'SEEDING' : 'DOWNLOADING';
  }

  /** Distributed copies in the swarm, ours included: whole copies plus the share of pieces above that. */
  get swarmAvailability(): number {
    if (!this.pieces || this.mode === 'stopped') return 0;
    const { availability, have } = this.pieces;
    let min = Infinity;
    for (let i = 0; i < have.size; i++) min = Math.min(min, availability[i] + (have.has(i) ? 1 : 0));
    let above = 0;
    for (let i = 0; i < have.size; i++) if (availability[i] + (have.has(i) ? 1 : 0) > min) above++;
    return min + above / have.size;
  }

  set uploadSlots(n: number) { this.choker.slots = n; }

  private get transferring(): boolean { return this.mode === 'running' && !this.hold && !this.checking && !this.error && this.meta !== undefined; }

  // ---- lifecycle -----------------------------------------------------------

  private attach(meta: Metainfo, priorities?: number[]): void {
    this.meta = meta;
    this.name = meta.name;
    this.storage = new Storage(meta, this.savePath, join(this.ctx.stateDir, `${this.hash}.parts`));
    this.pieces = new PieceManager(new Bitfield(meta.pieceCount), (i) => this.storage!.pieceSize(i), new RarestFirstStrategy());
    this.sequential = this.sequential_;
    this.filePriority = meta.files.map((_, i) => priorities?.[i] ?? 2);
    this.fileDone = meta.files.map(() => 0);
    this.applyPriorities();
  }

  private get resumePath(): string { return join(this.ctx.stateDir, `${this.hash}.resume`); }

  /** Restores progress. Files changed since the last run are re-hashed instead of trusted. */
  async open(knownComplete = false): Promise<void> {
    if (!this.storage || !this.pieces) return;
    await this.storage.init();
    if (knownComplete) {
      for (let i = 0; i < this.pieces.have.size; i++) this.credit(i);
      this.pieces.recount();
      this.completedAnnounced = true;
      return this.saveResume();
    }
    const now = await this.storage.fingerprint();
    const saved = await readFile(this.resumePath).then(decode).catch(() => undefined);
    if (isDict(saved) && Buffer.isBuffer(saved['bitfield'])) {
      const same = (k: string, v: number[]): boolean => Array.isArray(saved[k]) && JSON.stringify(saved[k]) === JSON.stringify(v);
      if (same('file_sizes', now.sizes) && same('file_mtimes', now.mtimes)) {
        const bits = new Bitfield(this.meta!.pieceCount, saved['bitfield']);
        for (let i = 0; i < bits.size; i++) if (bits.has(i)) this.credit(i);
        this.pieces.recount();
        this.completedAnnounced = this.complete;
        return;
      }
    }
    if (now.sizes.some((s) => s >= 0)) await this.recheck();
  }

  async recheck(): Promise<void> {
    if (!this.storage || !this.pieces || this.checking) return;
    for (const p of [...this.peers]) p.close('re-checking files');
    await this.settled();
    await this.storage.close();
    const { have } = this.pieces;
    for (let i = 0; i < have.size; i++) have.clear(i);
    this.pieces.partial.clear();
    this.fileDone.fill(0);
    this.error = undefined;
    const job = this.checking = { done: 0, total: have.size };
    let next = 0;
    const lane = async (): Promise<void> => {
      while (next < job.total && !this.closing) {
        const i = next++;
        // A missing or short file simply means the piece is not there.
        const digest = await this.ctx.pool.run({ kind: 'sha1', segments: this.storage!.segments(i) }).catch(() => undefined);
        if (digest?.equals(this.expectedHash(i))) this.credit(i);
        job.done++;
      }
    };
    await Promise.all(Array.from({ length: this.ctx.pool.size }, lane));
    this.checking = undefined;
    if (this.closing) return;
    this.pieces.recount();
    this.completedAnnounced = this.complete;
    this.listener.log(this, 'info', `Check finished: ${have.count} of ${have.size} pieces are valid`);
    await this.saveResume();
  }

  start(): void {
    this.error = undefined;
    const wasStopped = this.mode === 'stopped';
    this.mode = 'running';
    if (wasStopped) {
      for (const t of this.trackers) { t.nextAt = 0; t.failures = 0; t.joined = false; }
      this.redial();
    }
    this.dhtStatus.nextAt = 0;
    this.refresh();
  }

  /** Keeps connections open but stops all transfers. */
  pause(): void {
    this.mode = 'paused';
    for (const p of this.peers) {
      this.dropRequests(p, true);
      p.setChoking(true);
      p.setInterested(false);
    }
  }

  async stop(): Promise<void> {
    if (this.mode !== 'stopped') this.announceAll('stopped');
    this.mode = 'stopped';
    await this.disconnect('torrent stopped');
  }

  private async disconnect(reason: string): Promise<void> {
    for (const p of [...this.peers]) p.close(reason);
    await this.settled();
    if (this.checking) return;
    await this.storage?.close();
    await this.saveResume();
  }

  /** Waits until pieces that are already complete have reached the disk. */
  private async settled(): Promise<void> { while (this.unwritten > 0) await new Promise((r) => setTimeout(r, 20)); }

  /** Process shutdown. The stored mode is kept so the torrent continues next time. */
  async close(): Promise<void> {
    this.closing = true;
    if (this.mode !== 'stopped') await Promise.race([this.announceAll('stopped'), new Promise((r) => setTimeout(r, 1500))]);
    await this.disconnect('client is shutting down');
  }

  async saveResume(): Promise<void> {
    if (!this.storage || !this.pieces || this.checking) return;
    this.resumeDirty = false;
    const bitfield = Buffer.from(this.pieces.have.bytes);
    const { sizes, mtimes } = await this.storage.fingerprint();
    await mkdir(this.ctx.stateDir, { recursive: true });
    const temp = `${this.resumePath}.tmp`;
    await writeFile(temp, encode({ 'info-hash': this.infoHash, bitfield, file_sizes: sizes, file_mtimes: mtimes }));
    await rename(temp, this.resumePath);
  }

  async deleteState(): Promise<void> {
    await rm(this.resumePath, { force: true });
    await rm(join(this.ctx.stateDir, `${this.hash}.parts`), { recursive: true, force: true });
  }

  /** Confirms the Add Torrent dialog: the user has chosen files, the transfer may begin. */
  release(): void { this.hold = false; this.refresh(); }

  /** Changes the destination while the Add Torrent dialog is open, before anything was written. */
  async relocate(path: string): Promise<void> {
    if (!this.hold || this.checking) throw new Error('the folder can only be changed before the download starts');
    if (path === this.savePath) return;
    this.savePath = path;
    if (!this.meta) return;
    await this.storage?.close();
    this.attach(this.meta, this.filePriority);
    for (const p of this.readyPeers()) if (p.bitfield) this.pieces!.addPeer(p.bitfield);
    await this.open();
  }

  // ---- file selection ------------------------------------------------------

  async setFilePriority(files: number[], priority: number): Promise<void> {
    if (!this.meta || !this.storage || !this.pieces) throw new Error('metadata is not available yet');
    if (![0, 1, 2, 3].includes(priority)) throw new Error('priority must be 0 to 3');
    const added = files.filter((f) => this.filePriority[f] === 0 && priority > 0);
    for (const f of files) {
      if (this.meta.files[f] === undefined) throw new Error(`no file with index ${f}`);
      this.filePriority[f] = priority;
    }
    this.applyPriorities();
    for (const f of added) {
      await this.storage.adopt(f, (p) => this.pieces!.have.has(p), (i) => this.filePriority[i] > 0);
      if (this.isFileComplete(f)) this.listener.fileComplete(this, f);
    }
    if (!this.complete) this.redial();
    this.refresh();
  }

  /** A piece takes the highest priority of the files it touches, so shared boundary pieces are kept. */
  private applyPriorities(): void {
    const next = new Uint8Array(this.meta!.pieceCount);
    this.meta!.files.forEach((f, i) => {
      if (f.length === 0) return;
      const [first, last] = this.storage!.piecesOf(i);
      for (let p = first; p <= last; p++) next[p] = Math.max(next[p], this.filePriority[i]);
    });
    this.pieces!.setPriorities(next);
    if (!this.complete) this.completedAnnounced = false;
  }

  isFileComplete(i: number): boolean { return this.fileDone[i] === this.meta!.files[i].length; }

  private credit(piece: number): void {
    if (!this.pieces!.have.set(piece)) return;
    for (const s of this.storage!.slices(piece)) this.fileDone[s.file] += s.length;
  }

  private expectedHash(i: number): Buffer { return this.meta!.pieces.subarray(i * 20, i * 20 + 20); }

  // ---- timers --------------------------------------------------------------

  /** Once a second. */
  tick(): void {
    const now = Date.now();
    this.seconds++;
    for (const p of [...this.peers]) {
      p.housekeeping(now);
      if (p.inflight.size > 0 && now - p.lastBlockAt > 30_000) {
        p.snubbed = true;
        this.dropRequests(p, true);
      }
    }
    if (this.mode === 'stopped' || this.checking || this.error) return;

    for (const t of this.trackers) if (t.status !== 'updating' && now >= t.nextAt) void this.announceTo(t, t.joined ? undefined : 'started');
    if (this.ctx.dht && !this.meta?.private && now >= this.dhtStatus.nextAt) void this.searchDht();
    this.connectMore(now);
    if (this.transferring && this.seconds % 10 === 0) this.choker.run(this.readyPeers(), this.complete);
    if (this.seconds % 60 === 0) this.sendPex();
    if (this.resumeDirty && this.seconds % 30 === 0) void this.saveResume().catch(() => undefined);
  }

  /** Ten times a second: continues transfers that a rate limit had paused. */
  pump(): void {
    if (!this.transferring) return;
    for (const p of this.peers) { p.pumpUploads(); this.fill(p); }
  }

  // ---- discovery -----------------------------------------------------------

  private announceAll(event: AnnounceEvent): Promise<unknown> {
    return Promise.all(this.trackers.filter((t) => t.joined).map((t) => this.announceTo(t, event)));
  }

  forceAnnounce(): void {
    for (const t of this.trackers) if (t.status !== 'updating') t.nextAt = 0;
    this.dhtStatus.nextAt = 0;
  }

  private async announceTo(t: TrackerState, event?: AnnounceEvent): Promise<void> {
    t.status = 'updating';
    try {
      const r = await announce(t.url, {
        infoHash: this.infoHash, peerId: this.peerId, port: this.listenPort, event, numWant: 50,
        uploaded: this.up.total, downloaded: this.down.total,
        // Size is unknown before the metadata arrives; any non-zero value marks us as a leecher.
        left: this.meta ? this.meta.length - this.haveBytes : BLOCK,
      });
      Object.assign(t, { status: 'working', message: '', seeds: r.seeders, peers: r.leechers, failures: 0, joined: event !== 'stopped', nextAt: Date.now() + Math.max(30, r.interval) * 1000 });
      if (event !== 'stopped') for (const p of r.peers) this.addCandidate(p.host, p.port, 'tracker');
    } catch (e) {
      t.failures++;
      Object.assign(t, { status: 'error', message: (e as Error).message, nextAt: Date.now() + Math.min(1800, 15 * 2 ** t.failures) * 1000 });
      if (t.failures === 1) this.listener.log(this, 'warn', `Tracker ${t.url}: ${t.message}`);
    }
  }

  private async searchDht(): Promise<void> {
    this.dhtStatus = { message: 'searching', peers: this.dhtStatus.peers, nextAt: Date.now() + 5 * 60_000 };
    const seen = new Set<string>();
    await this.ctx.dht!.findPeers(this.infoHash, this.listenPort, (found) => {
      for (const p of found) { seen.add(`${p.host}:${p.port}`); this.addCandidate(p.host, p.port, 'DHT'); }
    });
    // An empty routing table is normal right after start, so look again soon.
    const retry = this.ctx.dht!.nodeCount === 0 ? 10_000 : seen.size === 0 ? 60_000 : 5 * 60_000;
    this.dhtStatus = { message: this.ctx.dht!.nodeCount > 0 ? 'working' : 'no nodes', peers: seen.size, nextAt: Date.now() + retry };
  }

  addCandidate(host: string, port: number, source: string): void {
    const k = `${host}:${port}`;
    if (this.candidates.has(k) || this.candidates.size >= MAX_CANDIDATES || port < 1 || port > 65535) return;
    this.candidates.set(k, { host, port, source, nextTry: 0, failures: 0 });
  }

  private connectMore(now: number): void {
    if (this.mode !== 'running' || this.peers.size >= this.ctx.maxPeers) return;
    const connected = new Set([...this.peers].map((p) => p.address));
    let opened = 0;
    for (const [k, c] of this.candidates) {
      if (opened >= 10 || this.peers.size >= this.ctx.maxPeers) break;
      if (now < c.nextTry || connected.has(k) || this.ctx.isBanned(c.host, c.port)) continue;
      c.nextTry = now + Math.min(600_000, 10_000 * 2 ** c.failures);
      opened++;
      this.dial(c);
    }
  }

  /** Forgets earlier delays, because this client now needs peers it had no use for before. */
  private redial(): void {
    for (const c of this.candidates.values()) if (c.nextTry !== Infinity) { c.nextTry = 0; c.failures = 0; }
  }

  private dial(c: Candidate): void {
    const socket = new Socket();
    socket.setNoDelay(true);
    socket.connect(c.port, c.host); // must come first: the session writes its handshake at once
    this.peers.add(new PeerSession(socket, c.host, c.port, true, this));
  }

  /** Accepts an inbound connection that asked for this torrent. */
  accept(p: PeerSession): boolean {
    if (this.mode !== 'running' || this.checking || this.error || this.peers.size >= this.ctx.maxPeers || this.ctx.isBanned(p.host, p.port)) return false;
    this.peers.add(p);
    return true;
  }

  private readyPeers(): PeerSession[] { return [...this.peers].filter((p) => p.ready); }

  private sendPex(): void {
    if (this.meta?.private) return;
    const ready = this.readyPeers().filter((p) => p.outgoing || p.remoteListenPort);
    for (const p of ready) {
      if (!p.remotePexId) continue;
      const now = new Set(ready.filter((o) => o !== p).map((o) => o.address));
      const toCompact = (a: string[]): Buffer => encodeCompactPeers(a.slice(0, 50).map((s) => ({ host: s.slice(0, s.lastIndexOf(':')), port: Number(s.slice(s.lastIndexOf(':') + 1)) })));
      const added = toCompact([...now].filter((a) => !p.pexKnown.has(a)));
      const dropped = toCompact([...p.pexKnown].filter((a) => !now.has(a)));
      p.pexKnown = now;
      if (added.length + dropped.length > 0) p.sendExtension(p.remotePexId, { added, 'added.f': Buffer.alloc(added.length / 6), dropped });
    }
  }

  // ---- PeerOwner: connection events ----------------------------------------

  onReady(p: PeerSession): boolean {
    if (p.peerId!.equals(this.peerId)) {
      const self = this.candidates.get(`${p.host}:${p.port}`);
      if (self) self.nextTry = Infinity; // trackers and DHT hand our own address back to us
      return false;
    }
    const twin = [...this.peers].find((o) => o !== p && o.ready && o.peerId!.equals(p.peerId!));
    if (twin) {
      // Both sides dialled at once. Both apply the same rule, so the same connection survives.
      const keepOutgoing = Buffer.compare(this.peerId, p.peerId!) < 0;
      if (twin.outgoing === p.outgoing || twin.outgoing === keepOutgoing) return false;
      twin.close('duplicate connection');
    }
    const c = this.candidates.get(`${p.host}:${p.port}`);
    if (c) c.failures = 0;
    if (this.pieces) p.sendBitfield(this.pieces.have);
    this.listener.log(this, 'info', `Connected to ${p.host}:${p.port}`);
    return true;
  }

  onClosed(p: PeerSession, reason: string): void {
    if (!this.peers.delete(p)) return;
    this.metadataFetches.delete(p);
    if (this.pieces) {
      this.dropRequests(p, false);
      this.pieces.forget(p);
      if (p.bitfield) this.pieces.removePeer(p.bitfield);
    }
    const c = p.outgoing ? this.candidates.get(`${p.host}:${p.port}`) : undefined;
    if (c && ++c.failures > 8) this.candidates.delete(`${p.host}:${p.port}`);
    // A seed needs nothing from a peer that hung up. If that peer wants more, it will call us.
    else if (c && p.peerId && this.complete) c.nextTry = Math.max(c.nextTry, Date.now() + 10 * 60_000);
    if (p.peerId && !p.peerId.equals(this.peerId)) this.listener.log(this, 'info', `Disconnected from ${p.address}: ${reason}`);
    for (const o of this.peers) this.fill(o);
  }

  onHaveChanged(p: PeerSession, piece?: number): void {
    if (!this.pieces) return;
    if (piece === undefined) this.pieces.addPeer(p.bitfield!); else this.pieces.availability[piece]++;
    if (this.complete && p.isSeed) return this.partWays(p);
    this.updateInterest(p);
    this.fill(p);
  }

  /** Two seeds have nothing to trade; do not dial this one again for a while. */
  private partWays(p: PeerSession): void {
    const c = this.candidates.get(p.address);
    if (c) c.nextTry = Date.now() + 30 * 60_000;
    p.close('both sides are complete');
  }

  onChoke(p: PeerSession, dropped: BlockRequest[]): void {
    this.pieces?.release(p, dropped);
    for (const o of this.peers) if (o !== p) this.fill(o);
  }

  onUnchoke(p: PeerSession): void { this.fill(p); }

  onInterest(p: PeerSession): void {
    if (p.peerInterested && this.transferring) this.choker.admit(p, this.readyPeers());
  }

  onDhtPort(p: PeerSession, port: number): void { if (port > 0) this.ctx.dht?.addNode(p.host, port); }

  onPex(_p: PeerSession, msg: BDict): void {
    if (this.meta?.private || !Buffer.isBuffer(msg['added'])) return;
    for (const a of decodeCompactPeers(msg['added']).slice(0, 100)) this.addCandidate(a.host, a.port, 'PEX');
  }

  // ---- PeerOwner: metadata exchange (BEP-9) --------------------------------

  onMetadataOffered(p: PeerSession, size: number): void {
    if (this.meta || size <= 0 || size > MAX_METADATA || this.metadataFetches.has(p)) return;
    const count = Math.ceil(size / BLOCK);
    this.metadataFetches.set(p, { size, parts: new Array<Buffer | undefined>(count).fill(undefined) });
    p.batch(() => { for (let piece = 0; piece < count; piece++) p.sendExtension(p.remoteMetadataId!, { msg_type: 0, piece }); });
  }

  onMetadataMessage(p: PeerSession, msg: BDict, tail: Buffer): void {
    const type = msg['msg_type'], piece = msg['piece'];
    if (typeof piece !== 'number' || piece < 0) return;
    if (type === 0 && p.remoteMetadataId) {
      const data = this.meta?.infoRaw.subarray(piece * BLOCK, (piece + 1) * BLOCK);
      if (!this.meta || !data?.length) p.sendExtension(p.remoteMetadataId, { msg_type: 2, piece });
      else p.sendExtension(p.remoteMetadataId, { msg_type: 1, piece, total_size: this.meta.infoRaw.length }, data);
      return;
    }
    const fetch = this.metadataFetches.get(p);
    if (type !== 1 || !fetch || this.meta || piece >= fetch.parts.length) return;
    fetch.parts[piece] = Buffer.from(tail);
    if (fetch.parts.some((b) => b === undefined)) return;

    this.metadataFetches.delete(p);
    const raw = Buffer.concat(fetch.parts as Buffer[]);
    // The magnet link's hash is the only thing we trust; it proves these bytes are genuine.
    if (!createHash('sha1').update(raw).digest().equals(this.infoHash)) {
      this.listener.log(this, 'warn', `${p.address} sent metadata that does not match the info-hash`);
      this.ctx.ban(p.host, p.remoteListenPort ?? p.port);
      return p.close('sent false metadata');
    }
    void this.adoptMetadata(raw);
  }

  private async adoptMetadata(raw: Buffer): Promise<void> {
    try {
      this.attach(parseInfo(raw, this.trackers.map((t) => t.url)));
    } catch (e) {
      this.fail(`Unusable metadata: ${(e as Error).message}`);
      return;
    }
    this.metadataFetches.clear();
    this.listener.log(this, 'info', `Metadata received: ${this.meta!.files.length} file(s), ${this.meta!.pieceCount} pieces`);
    this.listener.metadata(this);
    for (const p of this.readyPeers()) {
      try {
        p.applyMetadata(this.meta!.pieceCount);
        this.pieces!.addPeer(p.bitfield!);
      } catch (e) { p.close((e as Error).message); }
    }
    await this.open();
    this.refresh();
  }

  // ---- download path -------------------------------------------------------

  private updateInterest(p: PeerSession): void {
    p.setInterested(this.transferring && this.pieces!.isInteresting(p.bitfield));
  }

  /** Re-evaluates every peer after the state or the file selection changed. */
  private refresh(): void {
    if (!this.pieces) return;
    if (this.transferring) void this.storage!.createEmptyFiles((i) => this.filePriority[i] > 0).catch((e: Error) => this.fail(e.message));
    for (const p of this.readyPeers()) {
      this.updateInterest(p);
      if (this.transferring && p.peerInterested) this.choker.admit(p, this.readyPeers());
      this.fill(p);
    }
    this.checkFinished();
  }

  /** Keeps a peer's request pipeline full. */
  private fill(p: PeerSession): void {
    if (!this.transferring || !p.ready || p.peerChoking || !p.amInterested || this.unwritten > MAX_UNWRITTEN) return;
    const depth = p.snubbed ? 1 : p.pipelineDepth;
    // Top up in batches; one tiny packet per block would waste both CPU and bandwidth.
    if (p.inflight.size > depth / 2) return;
    p.batch(() => {
      while (p.inflight.size < depth && this.ctx.down.available(BLOCK) && this.downLimit.available(BLOCK)) {
        const r = this.pieces!.nextBlock(p);
        if (!r) break;
        if (p.inflight.size === 0) p.lastBlockAt = Date.now();
        this.ctx.down.take(r.length);
        this.downLimit.take(r.length);
        p.request(r);
      }
    });
  }

  private dropRequests(p: PeerSession, tell: boolean): void {
    const open = [...p.inflight.values()];
    if (tell) p.batch(() => { for (const r of open) p.cancel(r); });
    p.inflight.clear();
    this.pieces?.release(p, open);
  }

  onBlock(p: PeerSession, r: BlockRequest, data: Buffer): void {
    this.down.add(data.length);
    const { accepted, cancel, completed } = this.pieces!.receive(p, r, data);
    if (!accepted) this.wasted += data.length;
    for (const other of cancel) other.cancel(r);
    if (completed) void this.finishPiece(completed);
    this.fill(p);
  }

  private async finishPiece(piece: PartialPiece<PeerSession>): Promise<void> {
    const { index, data } = piece;
    const peers = [...piece.contributors];
    this.unwritten += data.length;
    try {
      const digest = Buffer.from(await webcrypto.subtle.digest('SHA-1', data));
      const ok = digest.equals(this.expectedHash(index));
      this.listener.piece(this, { piece: index, size: data.length, ok, peers: peers.map((p) => p.address), ms: Date.now() - piece.startedAt });
      if (!ok) return this.rejectPiece(index, data.length, peers);

      await this.storage!.writePiece(index, data, (f) => this.filePriority[f] > 0);
      for (const p of peers) p.parole = false;
      const before = this.storage!.slices(index).filter((s) => !this.isFileComplete(s.file)).map((s) => s.file);
      this.pieces!.verified(index);
      for (const s of this.storage!.slices(index)) this.fileDone[s.file] += s.length;
      this.resumeDirty = true;
      for (const p of this.readyPeers()) {
        p.sendHave(index);
        if (p.amInterested) this.updateInterest(p);
      }
      for (const f of before) if (this.isFileComplete(f) && this.filePriority[f] > 0) this.listener.fileComplete(this, f);
      this.checkFinished();
    } catch (e) {
      this.pieces!.rejected(index);
      this.fail(`Cannot write to disk: ${(e as Error).message}`);
    } finally {
      this.unwritten -= data.length;
      for (const p of this.peers) this.fill(p);
    }
  }

  /**
   * One contributor: it is guilty. Several: nobody can tell which block was bad, so each
   * goes on parole and must deliver a whole piece alone, which settles the question.
   */
  private rejectPiece(index: number, size: number, peers: PeerSession[]): void {
    this.hashFailures++;
    this.wasted += size;
    this.pieces!.rejected(index);
    this.listener.log(this, 'warn', `Piece ${index} failed its hash check (from ${peers.map((p) => p.address).join(', ')})`);
    if (peers.length === 1) {
      this.ctx.ban(peers[0].host, peers[0].remoteListenPort ?? peers[0].port);
      this.listener.log(this, 'warn', `Banned ${peers[0].address} for sending corrupt data`);
      peers[0].close('sent corrupt data');
    } else for (const p of peers) p.parole = true;
  }

  private checkFinished(): void {
    if (!this.transferring || !this.complete || this.completedAnnounced) return;
    this.completedAnnounced = true;
    this.listener.log(this, 'info', 'Download finished');
    this.listener.finished(this);
    if (this.haveBytes === this.meta!.length) void this.announceAll('completed');
    void this.saveResume().catch(() => undefined);
    for (const p of this.readyPeers()) if (p.isSeed) this.partWays(p);
  }

  private fail(message: string): void {
    if (this.error) return;
    this.error = message;
    this.listener.log(this, 'error', message);
    for (const p of [...this.peers]) p.close(message);
  }

  // ---- upload path ---------------------------------------------------------

  canServe(r: BlockRequest): boolean {
    return this.transferring && r.piece < this.meta!.pieceCount && this.pieces!.have.has(r.piece) && r.begin + r.length <= this.storage!.pieceSize(r.piece);
  }

  async readBlock(r: BlockRequest): Promise<Buffer> {
    const piece = await this.storage!.readPiece(r.piece);
    this.up.add(r.length);
    return piece.subarray(r.begin, r.begin + r.length);
  }

  acquireUpload(bytes: number): boolean { return TokenBucketLimiter.consume(bytes, this.ctx.up, this.upLimit); }
}
