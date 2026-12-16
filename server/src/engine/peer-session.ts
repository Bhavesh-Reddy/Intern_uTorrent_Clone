import type { Duplex } from 'node:stream';
import { BDict, BInput, decodePrefix, encode, isDict } from '../bencode/bencode.js';
import { Bitfield } from './bitfield.js';
import type { BlockRequest } from './piece-manager.js';
import { SpeedMeter } from './rate.js';
import { BLOCK, FrameReader, Handshake, KEEP_ALIVE, MAX_REQUEST, Msg, decodeHandshake, encodeHandshake, frame } from './wire.js';

/** Extension message ids we announce to others (BEP-10). */
export const EXT_METADATA = 1;
export const EXT_PEX = 2;

export interface PeerOwner {
  readonly infoHash: Buffer;
  readonly peerId: Buffer;
  readonly listenPort: number;
  readonly dhtPort: number | undefined;
  readonly pieceCount: number | undefined;
  readonly metadataSize: number | undefined;
  /** Returns false to refuse the connection. */
  onReady(p: PeerSession): boolean;
  onHaveChanged(p: PeerSession, piece?: number): void;
  onChoke(p: PeerSession, dropped: BlockRequest[]): void;
  onUnchoke(p: PeerSession): void;
  onInterest(p: PeerSession): void;
  onBlock(p: PeerSession, r: BlockRequest, data: Buffer): void;
  onMetadataMessage(p: PeerSession, msg: BDict, tail: Buffer): void;
  onMetadataOffered(p: PeerSession, size: number): void;
  onPex(p: PeerSession, msg: BDict): void;
  onDhtPort(p: PeerSession, port: number): void;
  onClosed(p: PeerSession, reason: string): void;
  canServe(r: BlockRequest): boolean;
  readBlock(r: BlockRequest): Promise<Buffer>;
  /** Asks the upload limiters for permission to send. */
  acquireUpload(bytes: number): boolean;
}

type Lookup = (infoHash: Buffer) => PeerOwner | undefined;

const MAX_MESSAGE = 4 * 1024 * 1024;
const SEND_BUFFER = 1024 * 1024;

const key = (piece: number, begin: number): string => `${piece}:${begin}`;

/** One connection: wire framing plus choke and interest state. Knows nothing about disks or swarms. */
export class PeerSession {
  amChoking = true;
  amInterested = false;
  peerChoking = true;
  peerInterested = false;
  snubbed = false;
  parole = false;
  bitfield?: Bitfield;
  peerId?: Buffer;
  client = '';
  remoteListenPort?: number;
  remoteMetadataId?: number;
  remotePexId?: number;
  pexKnown = new Set<string>();
  readonly connectedAt = Date.now();
  readonly down = new SpeedMeter();
  readonly up = new SpeedMeter();
  readonly inflight = new Map<string, BlockRequest & { sentAt: number }>();
  lastBlockAt = Date.now();
  closed = false;

  private owner?: PeerOwner;
  private readonly reader = new FrameReader(MAX_MESSAGE);
  private readonly uploads: BlockRequest[] = [];
  private uploading = false;
  private lastReceived = Date.now();
  private lastSent = Date.now();
  private rtt = 1000;
  private earlyBitfield?: Buffer;
  private earlyHaves: number[] = [];

  constructor(
    private readonly socket: Duplex,
    readonly host: string,
    readonly port: number,
    readonly outgoing: boolean,
    target: PeerOwner | Lookup,
  ) {
    const lookup = typeof target === 'function' ? target : undefined;
    if (typeof target !== 'function') { this.owner = target; this.sendHandshake(); }
    socket.on('data', (chunk: Buffer) => {
      if (this.closed) return;
      this.lastReceived = Date.now();
      this.reader.push(chunk);
      try { this.drain(lookup); } catch (e) { this.close((e as Error).message); }
    });
    socket.on('drain', () => this.pumpUploads());
    socket.on('error', (e: Error) => this.close(e.message));
    socket.on('close', () => this.close('connection closed'));
  }

  get address(): string { return `${this.host}:${this.remoteListenPort ?? this.port}`; }
  get ready(): boolean { return this.peerId !== undefined && !this.closed; }
  get downSpeed(): number { return this.down.speed; }
  get upSpeed(): number { return this.up.speed; }
  get progress(): number { return this.bitfield ? this.bitfield.count / this.bitfield.size : 0; }
  get isSeed(): boolean { return this.bitfield?.complete ?? false; }

  /** Enough requests in flight to fill the bandwidth-delay product of the link. */
  get pipelineDepth(): number {
    return Math.min(256, Math.max(16, Math.ceil((this.downSpeed * Math.max(0.25, this.rtt / 1000)) / BLOCK)));
  }

  private sendHandshake(): void {
    this.write(encodeHandshake(this.owner!.infoHash, this.owner!.peerId, this.owner!.dhtPort !== undefined));
  }

  private drain(lookup?: Lookup): void {
    if (!this.peerId) {
      const raw = this.reader.handshake();
      if (!raw) return;
      this.onHandshake(decodeHandshake(raw), lookup);
    }
    while (!this.closed) {
      const body = this.reader.next();
      if (!body) return;
      if (body.length > 0) this.onMessage(body);
    }
  }

  private onHandshake(h: Handshake, lookup?: Lookup): void {
    if (lookup) {
      this.owner = lookup(h.infoHash);
      if (!this.owner) return this.close('unknown torrent');
      this.sendHandshake();
    } else if (!h.infoHash.equals(this.owner!.infoHash)) return this.close('peer answered for another torrent');

    const owner = this.owner!;
    this.peerId = h.peerId;
    const id = h.peerId.toString('latin1', 0, 8);
    this.client = /^-[\x21-\x7e]{6}-$/.test(id) ? id.slice(1, 7) : 'Unknown';
    if (!owner.onReady(this)) return this.close('connection refused');
    if (h.extended) {
      this.extended(0, encode({
        m: { ut_metadata: EXT_METADATA, ut_pex: EXT_PEX },
        metadata_size: owner.metadataSize,
        p: owner.listenPort,
        reqq: 512,
        v: 'KEBS Torrent 1.0',
      }));
    }
    if (h.dht && owner.dhtPort !== undefined) this.write(Buffer.from([0, 0, 0, 3, Msg.PORT, owner.dhtPort >> 8, owner.dhtPort & 0xff]));
  }

  private onMessage(body: Buffer): void {
    const owner = this.owner!;
    const id = body[0];
    const p = body.subarray(1);
    switch (id) {
      case Msg.CHOKE: {
        this.peerChoking = true;
        const dropped = [...this.inflight.values()];
        this.inflight.clear();
        return owner.onChoke(this, dropped);
      }
      case Msg.UNCHOKE:
        this.peerChoking = false;
        this.lastBlockAt = Date.now();
        return owner.onUnchoke(this);
      case Msg.INTERESTED:
      case Msg.NOT_INTERESTED:
        this.peerInterested = id === Msg.INTERESTED;
        return owner.onInterest(this);
      case Msg.HAVE: {
        const piece = p.readUInt32BE(0);
        if (owner.pieceCount === undefined) { if (this.earlyHaves.length < 100_000) this.earlyHaves.push(piece); return; }
        if (piece >= owner.pieceCount) throw new Error('HAVE for a piece that does not exist');
        this.bitfield ??= new Bitfield(owner.pieceCount);
        if (this.bitfield.set(piece)) owner.onHaveChanged(this, piece);
        return;
      }
      case Msg.BITFIELD:
        // With a magnet link the piece count is still unknown; keep the bytes for later.
        if (owner.pieceCount === undefined) { this.earlyBitfield = Buffer.from(p); return; }
        if (this.bitfield) throw new Error('unexpected second bitfield');
        this.bitfield = new Bitfield(owner.pieceCount, p);
        return owner.onHaveChanged(this);
      case Msg.REQUEST: {
        const r = { piece: p.readUInt32BE(0), begin: p.readUInt32BE(4), length: p.readUInt32BE(8) };
        if (r.length === 0 || r.length > MAX_REQUEST) throw new Error('invalid request length');
        if (this.amChoking || !owner.canServe(r)) return;
        if (this.uploads.length >= 1024) throw new Error('too many queued requests');
        this.uploads.push(r);
        this.pumpUploads();
        return;
      }
      case Msg.PIECE: {
        const piece = p.readUInt32BE(0), begin = p.readUInt32BE(4), data = p.subarray(8);
        this.down.add(data.length);
        const r = this.inflight.get(key(piece, begin));
        if (!r || r.length !== data.length) return; // late answer to a cancelled or released request
        this.inflight.delete(key(piece, begin));
        const now = Date.now();
        this.rtt = this.rtt * 0.9 + (now - Math.max(r.sentAt, this.lastBlockAt)) * 0.1;
        this.lastBlockAt = now;
        this.snubbed = false;
        return owner.onBlock(this, r, data);
      }
      case Msg.CANCEL: {
        const i = this.uploads.findIndex((r) => r.piece === p.readUInt32BE(0) && r.begin === p.readUInt32BE(4));
        if (i >= 0) this.uploads.splice(i, 1);
        return;
      }
      case Msg.PORT:
        return owner.onDhtPort(this, p.readUInt16BE(0));
      case Msg.EXTENDED:
        return this.onExtended(p[0], p.subarray(1));
    }
  }

  private onExtended(id: number, payload: Buffer): void {
    const { value, length } = decodePrefix(payload);
    if (!isDict(value)) throw new Error('malformed extension message');
    const owner = this.owner!;
    if (id === EXT_METADATA) return owner.onMetadataMessage(this, value, payload.subarray(length));
    if (id === EXT_PEX) return owner.onPex(this, value);
    if (id !== 0) return;
    if (isDict(value['m'])) {
      const { ut_metadata, ut_pex } = value['m'];
      if (typeof ut_metadata === 'number' && ut_metadata > 0) this.remoteMetadataId = ut_metadata;
      if (typeof ut_pex === 'number' && ut_pex > 0) this.remotePexId = ut_pex;
    }
    if (Buffer.isBuffer(value['v'])) this.client = value['v'].toString('utf8').replace(/[\x00-\x1f]/g, '').slice(0, 40);
    if (typeof value['p'] === 'number' && value['p'] > 0 && value['p'] < 65536) this.remoteListenPort = value['p'];
    if (this.remoteMetadataId && typeof value['metadata_size'] === 'number') owner.onMetadataOffered(this, value['metadata_size']);
  }

  /** Applies a bitfield received before the metadata was known. */
  applyMetadata(pieceCount: number): void {
    this.bitfield = new Bitfield(pieceCount, this.earlyBitfield);
    for (const h of this.earlyHaves) this.bitfield.set(h);
    this.earlyBitfield = undefined;
    this.earlyHaves = [];
  }

  sendBitfield(b: Bitfield): void { if (b.count > 0) this.write(frame(Msg.BITFIELD, [], b.bytes)); }
  sendHave(piece: number): void { this.write(frame(Msg.HAVE, [piece])); }
  sendExtension(id: number, msg: { [k: string]: BInput }, tail = Buffer.alloc(0)): void { this.extended(id, Buffer.concat([encode(msg), tail])); }
  private extended(id: number, payload: Buffer): void { this.write(frame(Msg.EXTENDED, [], Buffer.concat([Buffer.from([id]), payload]))); }

  setInterested(v: boolean): void {
    if (v === this.amInterested) return;
    this.amInterested = v;
    this.write(frame(v ? Msg.INTERESTED : Msg.NOT_INTERESTED));
  }

  setChoking(v: boolean): void {
    if (v === this.amChoking) return;
    this.amChoking = v;
    if (v) this.uploads.length = 0;
    this.write(frame(v ? Msg.CHOKE : Msg.UNCHOKE));
  }

  request(r: BlockRequest): void {
    this.inflight.set(key(r.piece, r.begin), { ...r, sentAt: Date.now() });
    this.write(frame(Msg.REQUEST, [r.piece, r.begin, r.length]));
  }

  cancel(r: BlockRequest): void {
    if (this.inflight.delete(key(r.piece, r.begin))) this.write(frame(Msg.CANCEL, [r.piece, r.begin, r.length]));
  }

  /** Groups many small writes into one packet. */
  batch(fn: () => void): void {
    this.socket.cork();
    try { fn(); } finally { this.socket.uncork(); }
  }

  /** Sends queued blocks until the queue, the rate limit or the socket buffer stops it. */
  pumpUploads(): void {
    if (this.uploading) return;
    this.uploading = true;
    const loop = async (): Promise<void> => {
      while (!this.closed && !this.amChoking && this.uploads.length > 0 && this.socket.writableLength < SEND_BUFFER) {
        if (!this.owner!.acquireUpload(this.uploads[0].length)) return; // the owner's timer calls again
        const r = this.uploads.shift()!;
        const data = await this.owner!.readBlock(r);
        if (this.closed) return;
        const head = Buffer.allocUnsafe(13);
        head.writeUInt32BE(9 + data.length, 0);
        head[4] = Msg.PIECE;
        head.writeUInt32BE(r.piece, 5);
        head.writeUInt32BE(r.begin, 9);
        this.batch(() => { this.write(head); this.write(data); });
        this.up.add(data.length);
      }
    };
    loop().catch((e: Error) => this.close(`read failed: ${e.message}`)).finally(() => { this.uploading = false; });
  }

  /** Called once a second. */
  housekeeping(now: number): void {
    if (now - this.lastReceived > 150_000) return this.close('timed out');
    if (!this.peerId && now - this.connectedAt > 15_000) return this.close('handshake timed out');
    if (this.ready && now - this.lastSent > 90_000) this.write(KEEP_ALIVE);
  }

  close(reason: string): void {
    if (this.closed) return;
    this.closed = true;
    this.socket.destroy();
    this.owner?.onClosed(this, reason);
  }

  private write(b: Buffer): void {
    if (this.closed) return;
    this.lastSent = Date.now();
    this.socket.write(b);
  }
}
