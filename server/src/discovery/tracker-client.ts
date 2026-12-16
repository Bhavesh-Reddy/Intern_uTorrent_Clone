import { randomBytes } from 'node:crypto';
import { createSocket } from 'node:dgram';
import { decode, isDict } from '../bencode/bencode.js';
import { decodeCompactPeers } from '../engine/wire.js';

export type AnnounceEvent = 'started' | 'stopped' | 'completed';

export interface AnnounceParams {
  infoHash: Buffer;
  peerId: Buffer;
  port: number;
  uploaded: number;
  downloaded: number;
  left: number;
  event?: AnnounceEvent;
  numWant: number;
}

export interface AnnounceResult {
  interval: number;
  seeders: number;
  leechers: number;
  peers: { host: string; port: number }[];
}

export const PROTOCOL_ID = 0x41727101980n;
export const Action = { CONNECT: 0, ANNOUNCE: 1, SCRAPE: 2, ERROR: 3 } as const;
export const EVENT_CODE: Record<AnnounceEvent, number> = { completed: 1, started: 2, stopped: 3 };

export function announce(url: string, p: AnnounceParams): Promise<AnnounceResult> {
  const u = new URL(url);
  if (u.protocol === 'udp:') return announceUdp(u, p);
  if (u.protocol === 'http:' || u.protocol === 'https:') return announceHttp(u, p);
  return Promise.reject(new Error(`unsupported tracker protocol ${u.protocol}`));
}

/** Raw bytes, percent-encoded one by one: info_hash is binary, not text. */
const binary = (b: Buffer): string => [...b].map((x) => `%${x.toString(16).padStart(2, '0')}`).join('');

async function announceHttp(u: URL, p: AnnounceParams): Promise<AnnounceResult> {
  const query = `info_hash=${binary(p.infoHash)}&peer_id=${binary(p.peerId)}&port=${p.port}&uploaded=${p.uploaded}` +
    `&downloaded=${p.downloaded}&left=${p.left}&compact=1&numwant=${p.numWant}${p.event ? `&event=${p.event}` : ''}`;
  const res = await fetch(`${u.href}${u.search ? '&' : '?'}${query}`, { signal: AbortSignal.timeout(15_000) });
  if (!res.ok) throw new Error(`HTTP ${res.status}`);
  const body = decode(Buffer.from(await res.arrayBuffer()));
  if (!isDict(body)) throw new Error('invalid tracker response');
  if (Buffer.isBuffer(body['failure reason'])) throw new Error(body['failure reason'].toString('utf8'));
  const num = (k: string, fallback: number): number => (typeof body[k] === 'number' ? body[k] : fallback);
  const raw = body['peers'];
  const peers = Buffer.isBuffer(raw) ? decodeCompactPeers(raw)
    : Array.isArray(raw) ? raw.flatMap((e) => (isDict(e) && Buffer.isBuffer(e['ip']) && typeof e['port'] === 'number' ? [{ host: e['ip'].toString(), port: e['port'] }] : []))
      : [];
  return { interval: num('interval', 1800), seeders: num('complete', 0), leechers: num('incomplete', 0), peers };
}

/** BEP-15: connect to obtain a connection id, then announce with it. */
async function announceUdp(u: URL, p: AnnounceParams): Promise<AnnounceResult> {
  const socket = createSocket('udp4');
  try {
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.connect(Number(u.port) || 80, u.hostname, resolve);
    });

    const connect = Buffer.alloc(16);
    connect.writeBigUInt64BE(PROTOCOL_ID, 0);
    connect.writeUInt32BE(Action.CONNECT, 8);
    const hello = await exchange(socket, connect, Action.CONNECT, 16);

    const req = Buffer.alloc(98);
    hello.copy(req, 0, 8, 16);
    req.writeUInt32BE(Action.ANNOUNCE, 8);
    p.infoHash.copy(req, 16);
    p.peerId.copy(req, 36);
    req.writeBigUInt64BE(BigInt(p.downloaded), 56);
    req.writeBigUInt64BE(BigInt(p.left), 64);
    req.writeBigUInt64BE(BigInt(p.uploaded), 72);
    req.writeUInt32BE(p.event ? EVENT_CODE[p.event] : 0, 80);
    p.peerId.copy(req, 88, 16, 20); // key: lets the tracker recognise us if our address changes
    req.writeInt32BE(p.numWant, 92);
    req.writeUInt16BE(p.port, 96);
    const res = await exchange(socket, req, Action.ANNOUNCE, 20);
    return {
      interval: res.readUInt32BE(8), leechers: res.readUInt32BE(12), seeders: res.readUInt32BE(16),
      peers: decodeCompactPeers(res.subarray(20)),
    };
  } finally { socket.close(); }
}

/** Sends a request and waits for the reply with the same transaction id, retrying twice. */
async function exchange(socket: ReturnType<typeof createSocket>, req: Buffer, action: number, minLength: number): Promise<Buffer> {
  const tx = randomBytes(4);
  tx.copy(req, 12);
  for (const timeout of [3000, 6000, 12000]) {
    const reply = await new Promise<Buffer | Error | undefined>((resolve) => {
      const finish = (v: Buffer | Error | undefined): void => {
        clearTimeout(timer);
        socket.off('message', onMessage);
        socket.off('error', finish);
        resolve(v);
      };
      const onMessage = (m: Buffer): void => { if (m.length >= 8 && m.subarray(4, 8).equals(tx)) finish(m); };
      const timer = setTimeout(() => finish(undefined), timeout);
      socket.on('message', onMessage);
      socket.on('error', finish);
      socket.send(req);
    });
    if (reply === undefined) continue;
    if (reply instanceof Error) throw new Error('tracker is not reachable');
    if (reply.readUInt32BE(0) === Action.ERROR) throw new Error(reply.toString('utf8', 8));
    if (reply.readUInt32BE(0) !== action || reply.length < minLength) throw new Error('invalid tracker response');
    return reply;
  }
  throw new Error('tracker timed out');
}
