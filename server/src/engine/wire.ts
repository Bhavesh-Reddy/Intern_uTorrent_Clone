/** Peer wire protocol framing (BEP-3) with the extension handshake bits (BEP-5, BEP-10). */
export const BLOCK = 16 * 1024;
export const HANDSHAKE_LENGTH = 68;
export const MAX_REQUEST = 128 * 1024;
const PROTOCOL = Buffer.from('\x13BitTorrent protocol', 'latin1');

export const Msg = {
  CHOKE: 0, UNCHOKE: 1, INTERESTED: 2, NOT_INTERESTED: 3, HAVE: 4,
  BITFIELD: 5, REQUEST: 6, PIECE: 7, CANCEL: 8, PORT: 9, EXTENDED: 20,
} as const;

export interface Handshake { infoHash: Buffer; peerId: Buffer; extended: boolean; dht: boolean }

export function encodeHandshake(infoHash: Buffer, peerId: Buffer, dht: boolean): Buffer {
  const reserved = Buffer.alloc(8);
  reserved[5] |= 0x10;
  if (dht) reserved[7] |= 0x01;
  return Buffer.concat([PROTOCOL, reserved, infoHash, peerId]);
}

export function decodeHandshake(b: Buffer): Handshake {
  if (!b.subarray(0, 20).equals(PROTOCOL)) throw new Error('not a BitTorrent handshake');
  return {
    extended: (b[25] & 0x10) !== 0,
    dht: (b[27] & 0x01) !== 0,
    infoHash: Buffer.from(b.subarray(28, 48)),
    peerId: Buffer.from(b.subarray(48, 68)),
  };
}

/** [length: u32][id: u8][u32...][tail] */
export function frame(id: number, ints: number[] = [], tail?: Buffer): Buffer {
  const head = Buffer.allocUnsafe(5 + ints.length * 4);
  head.writeUInt32BE(1 + ints.length * 4 + (tail?.length ?? 0), 0);
  head[4] = id;
  ints.forEach((n, i) => head.writeUInt32BE(n, 5 + i * 4));
  return tail ? Buffer.concat([head, tail]) : head;
}

export const KEEP_ALIVE = Buffer.alloc(4);

/**
 * Reassembles length-prefixed messages from a TCP stream. Chunks stay in a list and
 * are joined once per message, so a message split over many packets stays linear.
 */
export class FrameReader {
  private chunks: Buffer[] = [];
  private buffered = 0;
  private handshaken = false;

  constructor(private readonly maxLength: number) {}

  push(chunk: Buffer): void { this.chunks.push(chunk); this.buffered += chunk.length; }

  handshake(): Buffer | undefined {
    if (this.handshaken || this.buffered < HANDSHAKE_LENGTH) return undefined;
    this.handshaken = true;
    return this.take(HANDSHAKE_LENGTH);
  }

  /** Next complete message body (id + payload). An empty buffer is a keep-alive. */
  next(): Buffer | undefined {
    if (!this.handshaken || this.buffered < 4) return undefined;
    if (this.chunks[0].length < 4) this.chunks = [Buffer.concat(this.chunks)];
    const length = this.chunks[0].readUInt32BE(0);
    if (length > this.maxLength) throw new Error(`peer sent an oversized message (${length} bytes)`);
    if (this.buffered < 4 + length) return undefined;
    this.take(4);
    return this.take(length);
  }

  private take(n: number): Buffer {
    this.buffered -= n;
    const first = this.chunks[0];
    if (n === 0) return Buffer.alloc(0);
    if (first.length > n) { this.chunks[0] = first.subarray(n); return first.subarray(0, n); }
    const parts: Buffer[] = [];
    let need = n;
    let used = 0;
    while (need > 0) {
      const c = this.chunks[used];
      if (c.length <= need) { parts.push(c); need -= c.length; used++; }
      else { parts.push(c.subarray(0, need)); this.chunks[used] = c.subarray(need); need = 0; }
    }
    this.chunks.splice(0, used);
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, n);
  }
}

export function encodeCompactPeers(peers: { host: string; port: number }[]): Buffer {
  const out: Buffer[] = [];
  for (const p of peers) {
    const octets = p.host.split('.').map(Number);
    if (octets.length !== 4 || octets.some((o) => !(o >= 0 && o <= 255))) continue;
    out.push(Buffer.from([...octets, p.port >> 8, p.port & 0xff]));
  }
  return Buffer.concat(out);
}

export function decodeCompactPeers(b: Buffer): { host: string; port: number }[] {
  const out: { host: string; port: number }[] = [];
  for (let i = 0; i + 6 <= b.length; i += 6) {
    const port = b.readUInt16BE(i + 4);
    if (port > 0) out.push({ host: `${b[i]}.${b[i + 1]}.${b[i + 2]}.${b[i + 3]}`, port });
  }
  return out;
}
