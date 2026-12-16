import { randomBytes } from 'node:crypto';
import { mkdir, rm, rmdir, stat, statfs } from 'node:fs/promises';
import { createServer, Server } from 'node:net';
import { isAbsolute, join, resolve } from 'node:path';
import { decompressFile, isChunked } from './compression/codec.js';
import { SUFFIX } from './compression/format.js';
import { WorkerPool } from './compression/pool.js';
import type { EventStore } from './db/mongo.js';
import type { Repository, TorrentRow } from './db/mysql.js';
import { Dht } from './discovery/dht.js';
import { PeerSession } from './engine/peer-session.js';
import { TokenBucketLimiter } from './engine/rate.js';
import { EngineContext, PieceReport, Torrent, TorrentListener } from './engine/torrent.js';
import { UserError } from './errors.js';
import { CreateRequest, JobRunner, JobView } from './jobs.js';
import { buildMagnet, parseMagnet } from './torrent/magnet.js';
import { Metainfo, encodeTorrent, parseTorrent, safeSegment } from './torrent/metainfo.js';

export interface Settings {
  download_dir: string;
  ul_limit_bps: number;
  dl_limit_bps: number;
  max_peers: number;
  upload_slots: number;
  auto_extract: boolean;
  compression_level: number;
}

export interface SessionConfig {
  bindAddress: string;
  peerPort: number;
  dataDir: string;
  trackers: string[];
  dhtBootstrap: { host: string; port: number }[];
}

export interface Extraction { state: 'queued' | 'running' | 'done' | 'error'; done: number; total: number; error?: string }

export interface Entry { torrent: Torrent; row: TorrentRow; extractions: Map<number, Extraction> }

interface AddOptions { savePath?: string; hold: boolean; sequential: boolean }

const FILTERS: Record<string, (t: Torrent) => boolean> = {
  all: () => true,
  downloading: (t) => !t.complete,
  seeding: (t) => t.state === 'SEEDING',
  completed: (t) => t.complete,
  active: (t) => t.up.speed + t.down.speed > 0,
  inactive: (t) => t.up.speed + t.down.speed === 0,
};

/** The running client: owns every torrent and connects the engine to the databases. */
export class Session implements TorrentListener {
  readonly jobs: JobRunner;
  readonly stagingDir: string;
  settings: Settings;
  private readonly entries = new Map<string, Entry>();
  private readonly pool = new WorkerPool();
  private readonly up = new TokenBucketLimiter();
  private readonly down = new TokenBucketLimiter();
  private readonly banned = new Set<string>();
  private readonly context: { -readonly [K in keyof EngineContext]: EngineContext[K] };
  private readonly dht: Dht;
  private readonly server: Server;
  private readonly incoming = new Set<PeerSession>();
  private readonly timers: NodeJS.Timeout[] = [];
  private extractionQueue: Promise<void> = Promise.resolve();
  private readonly shutdown = new AbortController();

  constructor(private readonly config: SessionConfig, private readonly db: Repository, private readonly events: EventStore) {
    this.stagingDir = join(config.dataDir, 'staging');
    this.settings = {
      download_dir: join(config.dataDir, 'downloads'), ul_limit_bps: 0, dl_limit_bps: 0,
      max_peers: 50, upload_slots: 4, auto_extract: true, compression_level: 6,
    };
    this.dht = new Dht(config.dhtBootstrap);
    this.context = {
      peerId: Buffer.concat([Buffer.from('-KB1000-'), randomBytes(12)]),
      listenPort: config.peerPort, dht: this.dht, pool: this.pool, up: this.up, down: this.down,
      maxPeers: 50, uploadSlots: 4, stateDir: join(config.dataDir, 'state'),
      isBanned: (host, port) => this.banned.has(`${host}:${port}`),
      ban: (host, port) => { this.banned.add(`${host}:${port}`); },
    };
    this.server = createServer({ noDelay: true }, (socket) => {
      const p: PeerSession = new PeerSession(socket, (socket.remoteAddress ?? '').replace(/^::ffff:/, ''), socket.remotePort ?? 0, false, (hash) => {
        this.incoming.delete(p);
        const t = this.entries.get(hash.toString('hex'))?.torrent;
        return t?.accept(p) ? t : undefined;
      });
      // Until the handshake names a torrent, nobody else is responsible for this socket.
      this.incoming.add(p);
      socket.once('close', () => this.incoming.delete(p));
    });
    this.jobs = new JobRunner(this.pool, db, join(config.dataDir, 'shared'), (m, savePath) => this.addCreated(m, savePath),
      (level, message) => this.events.log({ level, message }));
  }

  async start(): Promise<void> {
    await rm(this.stagingDir, { recursive: true, force: true }); // uploads cannot be resumed after a restart
    this.applySettings(parseSettings(await this.db.settings(), this.settings));
    for (const d of [this.stagingDir, this.settings.download_dir, this.context.stateDir]) await mkdir(d, { recursive: true });

    await new Promise<void>((ok, fail) => {
      this.server.once('error', fail);
      this.server.listen(this.config.peerPort, this.config.bindAddress, ok);
    });
    await this.dht.listen(this.config.peerPort, this.config.bindAddress);

    for (const row of await this.db.torrents()) {
      const torrent = new Torrent(this.context, this, {
        infoHash: Buffer.from(row.info_hash, 'hex'), name: row.name, savePath: row.save_path, mode: row.mode, hold: row.awaiting_selection,
        sequential: row.sequential, uploaded: row.uploaded, downloaded: row.downloaded,
        meta: await this.events.loadMetainfo(row.info_hash),
        trackers: await this.db.trackers(row.info_hash), filePriorities: await this.db.priorities(row.info_hash),
      });
      torrent.upLimit.rate = row.ul_limit_bps;
      torrent.downLimit.rate = row.dl_limit_bps;
      // Progress is restored before the torrent is listed, so peers never see it half loaded.
      await torrent.open().catch((e: Error) => this.log(torrent, 'error', `Cannot restore: ${e.message}`));
      this.entries.set(row.info_hash, { torrent, row, extractions: new Map() });
      await this.findExtracted(torrent);
    }

    this.timers.push(
      setInterval(() => {
        for (const p of this.incoming) p.housekeeping(Date.now());
        for (const { torrent } of this.entries.values()) torrent.tick();
      }, 1000),
      setInterval(() => { for (const { torrent } of this.entries.values()) torrent.pump(); }, 100),
      setInterval(() => { void this.sampleSpeed(); }, 5000),
      setInterval(() => { void this.saveCounters(); }, 30_000),
    );
    this.events.log({ level: 'info', message: `Client started, listening on ${this.config.bindAddress}:${this.config.peerPort}` });
  }

  async close(): Promise<void> {
    this.timers.forEach(clearInterval);
    this.shutdown.abort(new Error('client is shutting down'));
    await this.jobs.close();
    await this.extractionQueue;
    this.server.close();
    for (const p of this.incoming) p.close('client is shutting down');
    await Promise.all([...this.entries.values()].map((e) => e.torrent.close()));
    await this.saveCounters();
    this.dht.close();
    await this.pool.close();
  }

  // ---- torrents ------------------------------------------------------------

  find(hash: string): Entry {
    const e = this.entries.get(hash.toLowerCase());
    if (!e) throw new UserError('No such torrent', 404);
    return e;
  }

  list(filter = 'all'): Entry[] {
    if (!Object.hasOwn(FILTERS, filter)) throw new UserError(`Unknown filter "${filter}"`);
    return [...this.entries.values()].filter((e) => FILTERS[filter](e.torrent));
  }

  async addMagnet(uri: string, o: AddOptions): Promise<Torrent> {
    let m;
    try { m = parseMagnet(uri.trim()); } catch (e) { throw new UserError((e as Error).message); }
    const t = await this.insert({ infoHash: m.infoHash, name: m.name ?? m.infoHash.toString('hex'), trackers: m.trackers, ...o });
    for (const p of m.peers) t.addCandidate(p.host, p.port, 'magnet');
    return t;
  }

  async addTorrentFile(data: Buffer, o: AddOptions): Promise<Torrent> {
    let meta;
    try { meta = parseTorrent(data); } catch (e) { throw new UserError(`Cannot read this torrent: ${(e as Error).message}`); }
    const t = await this.insert({ infoHash: meta.infoHash, name: meta.name, trackers: meta.trackers, meta, ...o });
    await t.open();
    await this.findExtracted(t);
    return t;
  }

  private async addCreated(meta: Metainfo, savePath: string): Promise<void> {
    const t = await this.insert({ infoHash: meta.infoHash, name: meta.name, trackers: meta.trackers, meta, savePath, hold: false, sequential: false, created: true });
    await t.open(true);
  }

  private async insert(o: AddOptions & { infoHash: Buffer; name: string; trackers: string[]; meta?: Metainfo; created?: boolean }): Promise<Torrent> {
    const hash = o.infoHash.toString('hex');
    if (this.entries.has(hash)) throw new UserError('This torrent is already in the list', 409, { info_hash: hash });
    if (o.savePath && !isAbsolute(o.savePath)) throw new UserError('The save path must be absolute');
    const savePath = resolve(o.savePath || this.settings.download_dir);
    const torrent = new Torrent(this.context, this, {
      infoHash: o.infoHash, name: o.name, trackers: o.trackers, savePath, meta: o.meta, mode: 'running', hold: o.hold, sequential: o.sequential,
    });
    const row: TorrentRow = {
      info_hash: hash, name: o.name.slice(0, 512), save_path: savePath, mode: 'running', awaiting_selection: o.hold, sequential: o.sequential,
      created_here: o.created ?? false, label: '', uploaded: 0, downloaded: 0, ul_limit_bps: 0, dl_limit_bps: 0,
      added_at: new Date(), completed_at: o.created ? new Date() : null,
    };
    // Reserved before the first await, so two simultaneous requests cannot both add it.
    this.entries.set(hash, { torrent, row, extractions: new Map() });
    try {
      await this.db.insertTorrent(row, o.trackers);
      if (o.meta) await this.saveMeta(torrent);
    } catch (e) {
      this.entries.delete(hash);
      throw e;
    }
    this.log(torrent, 'info', 'Added');
    return torrent;
  }

  private async saveMeta(t: Torrent): Promise<void> {
    await this.events.saveMetainfo(t.hash, t.meta!);
    await this.db.saveMetainfo(t.hash, t.meta!, t.filePriority);
  }

  async action(hash: string, action: string): Promise<void> {
    const { torrent: t, row } = this.find(hash);
    switch (action) {
      case 'start':
      case 'resume':
        t.start();
        if (t.hold && t.meta) { t.release(); row.awaiting_selection = false; }
        break;
      case 'pause': t.pause(); break;
      case 'stop': await t.stop(); break;
      case 'recheck':
        void t.recheck().then(() => { if (t.mode === 'running') t.start(); }, (e: Error) => this.log(t, 'error', e.message));
        return;
      case 'announce': t.forceAnnounce(); return;
      case 'extract': this.extractAll(t); return;
      default: throw new UserError(`Unknown action "${action}"`);
    }
    row.mode = t.mode;
    await this.db.updateTorrent(t.hash, { mode: t.mode, awaiting_selection: row.awaiting_selection });
  }

  async update(hash: string, patch: { ul_limit_bps?: number; dl_limit_bps?: number; sequential?: boolean; label?: string }): Promise<void> {
    const { torrent: t, row } = this.find(hash);
    if (patch.ul_limit_bps !== undefined) t.upLimit.rate = patch.ul_limit_bps;
    if (patch.dl_limit_bps !== undefined) t.downLimit.rate = patch.dl_limit_bps;
    if (patch.sequential !== undefined) t.sequential = patch.sequential;
    const known = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    if (Object.keys(known).length === 0) return;
    Object.assign(row, known);
    await this.db.updateTorrent(t.hash, known);
  }

  async setSavePath(hash: string, path: string): Promise<void> {
    const { torrent: t, row } = this.find(hash);
    if (!isAbsolute(path)) throw new UserError('The save path must be absolute');
    await t.relocate(resolve(path)).catch((e: Error) => { throw new UserError(e.message, 409); });
    row.save_path = t.savePath;
    await this.db.updateTorrent(t.hash, { save_path: t.savePath });
  }

  async setPriority(hash: string, files: number[], priority: number): Promise<void> {
    const { torrent: t } = this.find(hash);
    if (!t.meta) throw new UserError('The file list is not known yet', 409);
    if (files.length === 0) return;
    if (files.some((f) => t.meta!.files[f] === undefined)) throw new UserError('No such file', 404);
    await t.setFilePriority(files, priority);
    await this.db.setPriority(t.hash, files, priority);
  }

  /** Deletes only the files this torrent lists and what was extracted from them, then folders left empty. */
  async remove(hash: string, deleteData: boolean): Promise<void> {
    const { torrent: t, row, extractions } = this.find(hash);
    this.entries.delete(t.hash);
    await t.close();
    await t.deleteState();
    await this.db.deleteTorrent(t.hash);
    await this.events.forget(t.hash);
    if (deleteData) await this.extractionQueue; // an extraction in progress would recreate its file
    if (deleteData && t.meta) {
      const folders = new Set<string>();
      for (let i = 0; i < t.meta.files.length; i++) {
        await rm(t.storage!.filePath(i), { force: true });
        const copy = !row.created_here && extractions.get(i)?.state === 'done' ? this.extractTarget(t, i) : undefined;
        // A file that was there before the torrent was added belongs to the user, whatever its name.
        if (copy && (await stat(copy).catch(() => undefined))?.mtime! >= row.added_at) await rm(copy, { force: true });
        for (let n = t.meta.files[i].path.length - 1; n > 0; n--) folders.add(join(t.savePath, ...t.meta.files[i].path.slice(0, n)));
      }
      for (const f of [...folders].sort((a, b) => b.length - a.length)) await rmdir(f).catch(() => undefined);
    }
    this.events.log({ level: 'info', torrent: t.name, message: deleteData ? 'Removed together with its data' : 'Removed' });
  }

  magnet(t: Torrent): string { return buildMagnet(t.infoHash, t.name, t.trackers.map((x) => x.url)); }

  torrentFile(t: Torrent): Buffer {
    if (!t.meta) throw new UserError('The metadata has not been received yet', 409);
    return encodeTorrent(t.meta);
  }

  createTorrent(r: CreateRequest): Promise<JobView> { return this.jobs.create(r); }

  get defaultTrackers(): string[] { return this.config.trackers; }

  // ---- TorrentListener -----------------------------------------------------

  metadata(t: Torrent): void {
    const entry = this.entries.get(t.hash);
    if (!entry) return;
    entry.row.name = t.name;
    this.saveMeta(t).catch((e: Error) => this.log(t, 'error', `Cannot save metadata: ${e.message}`));
  }

  piece(t: Torrent, r: PieceReport): void { this.events.piece(t.hash, r); }

  fileComplete(t: Torrent, file: number): void {
    this.log(t, 'info', `File complete: ${t.meta!.files[file].path.at(-1)}`);
    if (this.settings.auto_extract && !this.entries.get(t.hash)?.row.created_here) this.queueExtraction(t, file);
  }

  finished(t: Torrent): void {
    const entry = this.entries.get(t.hash);
    if (!entry) return;
    entry.row.completed_at = new Date();
    this.db.updateTorrent(t.hash, { completed_at: entry.row.completed_at }).catch((e: Error) => this.log(t, 'error', e.message));
  }

  log(t: Torrent, level: 'info' | 'warn' | 'error', message: string): void {
    this.events.log({ level, info_hash: t.hash, torrent: t.name, message });
  }

  // ---- extraction ----------------------------------------------------------

  private extractTarget(t: Torrent, file: number): string | undefined {
    const path = t.meta!.files[file].path;
    const name = path[path.length - 1];
    if (!name.toLowerCase().endsWith(SUFFIX) || name.length === SUFFIX.length) return undefined;
    return join(t.savePath, ...path.slice(0, -1), safeSegment(name.slice(0, -SUFFIX.length)));
  }

  private extractAll(t: Torrent): void {
    if (!t.meta) throw new UserError('The file list is not known yet', 409);
    const files = t.meta.files.map((_, i) => i).filter((i) => t.isFileComplete(i) && this.extractTarget(t, i));
    if (files.length === 0) throw new UserError('There are no finished compressed files to extract', 409);
    for (const f of files) this.queueExtraction(t, f);
  }

  /** One archive at a time; each one already uses every worker thread. */
  private queueExtraction(t: Torrent, file: number): void {
    const target = this.extractTarget(t, file);
    const entry = this.entries.get(t.hash);
    const current = entry?.extractions.get(file)?.state;
    if (!target || !entry || (current && current !== 'error')) return;
    const x: Extraction = { state: 'queued', done: 0, total: t.meta!.files[file].length };
    entry.extractions.set(file, x);
    this.extractionQueue = this.extractionQueue.then(async () => {
      if (this.shutdown.signal.aborted || !this.entries.has(t.hash)) return;
      try {
        const source = t.storage!.filePath(file);
        if (!(await isChunked(source))) { entry.extractions.delete(file); return; } // an ordinary .gz, shared as it is
        if (await stat(target).catch(() => undefined)) throw new Error(`${target} already exists`);
        x.state = 'running';
        await decompressFile(this.pool, source, target, { signal: this.shutdown.signal, onProgress: (i) => { x.done = i; } });
        x.state = 'done';
        this.log(t, 'info', `Extracted ${target}`);
      } catch (e) {
        Object.assign(x, { state: 'error', error: (e as Error).message });
        this.log(t, 'error', `Extraction failed: ${x.error}`);
      }
    });
  }

  private async findExtracted(t: Torrent): Promise<void> {
    const entry = this.entries.get(t.hash);
    if (!t.meta || !entry) return;
    for (let i = 0; i < t.meta.files.length; i++) {
      const { originalLength, length } = t.meta.files[i];
      const target = originalLength !== undefined && t.isFileComplete(i) ? this.extractTarget(t, i) : undefined;
      const found = target ? await stat(target).catch(() => undefined) : undefined;
      if (found && found.size === originalLength) entry.extractions.set(i, { state: 'done', done: length, total: length });
    }
  }

  // ---- settings and statistics ---------------------------------------------

  private applySettings(s: Settings): void {
    this.settings = s;
    this.up.rate = s.ul_limit_bps;
    this.down.rate = s.dl_limit_bps;
    this.context.maxPeers = s.max_peers;
    this.context.uploadSlots = s.upload_slots;
    for (const { torrent } of this.entries.values()) torrent.uploadSlots = s.upload_slots;
  }

  async saveSettings(patch: Record<string, unknown>): Promise<Settings> {
    const next = parseSettings(Object.fromEntries(Object.entries(patch).map(([k, v]) => [k, String(v)])), this.settings);
    await mkdir(next.download_dir, { recursive: true }).catch((e: Error) => { throw new UserError(`Cannot use this folder: ${e.message}`); });
    this.applySettings(next);
    await this.db.saveSettings(Object.fromEntries(Object.entries(next).map(([k, v]) => [k, String(v)])));
    return next;
  }

  async stats() {
    const all = [...this.entries.values()].map((e) => e.torrent);
    const sum = (f: (t: Torrent) => number): number => all.reduce((n, t) => n + f(t), 0);
    const disk = await statfs(this.settings.download_dir).catch(() => undefined);
    return {
      dl_speed_bps: sum((t) => t.down.speed), ul_speed_bps: sum((t) => t.up.speed),
      downloaded: sum((t) => t.downloaded), uploaded: sum((t) => t.uploaded),
      dht_nodes: this.dht.nodeCount, peers_connected: sum((t) => t.peers.size),
      disk_free: disk ? disk.bavail * disk.bsize : 0, listen_port: this.config.peerPort,
    };
  }

  private async sampleSpeed(): Promise<void> {
    const s = await this.stats();
    await this.events.speed(s.dl_speed_bps, s.ul_speed_bps).catch(() => undefined);
  }

  private async saveCounters(): Promise<void> {
    for (const { torrent: t, row } of this.entries.values()) {
      if (t.uploaded === row.uploaded && t.downloaded === row.downloaded) continue;
      row.uploaded = t.uploaded; row.downloaded = t.downloaded;
      await this.db.updateTorrent(t.hash, { uploaded: t.uploaded, downloaded: t.downloaded }).catch((e: Error) => this.log(t, 'error', e.message));
    }
  }
}

function parseSettings(raw: Record<string, string>, base: Settings): Settings {
  const whole = (k: keyof Settings, min: number, max: number): number => {
    if (raw[k] === undefined) return base[k] as number;
    const v = Number(raw[k]);
    if (!Number.isInteger(v) || v < min || v > max) throw new UserError(`${k} must be a whole number from ${min} to ${max}`);
    return v;
  };
  const dir = raw['download_dir'] ?? base.download_dir;
  if (!isAbsolute(dir)) throw new UserError('The download folder must be an absolute path');
  return {
    download_dir: resolve(dir),
    ul_limit_bps: whole('ul_limit_bps', 0, 1e11), dl_limit_bps: whole('dl_limit_bps', 0, 1e11),
    max_peers: whole('max_peers', 1, 500), upload_slots: whole('upload_slots', 2, 100),
    compression_level: whole('compression_level', 1, 9),
    auto_extract: raw['auto_extract'] === undefined ? base.auto_extract : raw['auto_extract'] === 'true',
  };
}
