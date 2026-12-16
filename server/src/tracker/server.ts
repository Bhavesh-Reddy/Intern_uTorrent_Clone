import { createHmac, randomBytes } from 'node:crypto';
import { createSocket, RemoteInfo, Socket } from 'node:dgram';
import { createServer, IncomingMessage, Server, ServerResponse } from 'node:http';
import { BInput, encode } from '../bencode/bencode.js';
import { Action, AnnounceEvent, EVENT_CODE, PROTOCOL_ID } from '../discovery/tracker-client.js';
import { encodeCompactPeers } from '../engine/wire.js';
import type { SwarmStore } from './swarm-store.js';

interface Announce { infoHash: Buffer; peerId: Buffer; ip: string; port: number; left: number; event?: AnnounceEvent; numWant: number }

/** Announces and scrapes over HTTP (BEP-3) and UDP (BEP-15), on the same port number. */
export class TrackerServer {
  private http?: Server;
  private udp?: Socket;
  private readonly secret = randomBytes(16);

  constructor(private readonly store: SwarmStore, private readonly interval: number, private readonly log: (line: string) => void = () => undefined) {}

  async listen(port: number, host: string): Promise<void> {
    const http = this.http = createServer((req, res) => { void this.onHttp(req, res); });
    await new Promise<void>((resolve, reject) => { http.once('error', reject); http.listen(port, host, resolve); });
    const udp = this.udp = createSocket('udp4');
    await new Promise<void>((resolve, reject) => { udp.once('error', reject); udp.bind(port, host, () => resolve()); });
    udp.on('message', (m, from) => { this.onUdp(m, from).catch((e: Error) => this.log(`udp: ${e.message}`)); });
    udp.on('error', () => undefined);
  }

  close(): void { this.http?.close(); this.udp?.close(); }

  private async announce(a: Announce) {
    if (a.event === 'stopped') await this.store.leave(a.infoHash, a.peerId);
    else await this.store.announce(a.infoHash, a.peerId, a.ip, a.port, a.left);
    this.log(`${a.infoHash.toString('hex')} ${a.ip}:${a.port} ${a.event ?? 'update'} left=${a.left}`);
    const count = a.event === 'stopped' ? 0 : Math.min(200, a.numWant < 0 ? 50 : a.numWant);
    return { ...(await this.store.stats(a.infoHash)), peers: count > 0 ? await this.store.sample(a.infoHash, a.peerId, count) : [] };
  }

  // ---- HTTP ----------------------------------------------------------------

  private async onHttp(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const reply = (body: { [k: string]: BInput }): void => { res.writeHead(200, { 'Content-Type': 'text/plain' }); res.end(encode(body)); };
    try {
      const [path, query = ''] = (req.url ?? '').split('?');
      const q = parseBinaryQuery(query);
      const text = (k: string): string | undefined => q.get(k)?.[0]?.toString('latin1');
      if (path === '/scrape') {
        const files: { [k: string]: BInput } = {};
        for (const h of (q.get('info_hash') ?? []).slice(0, 70)) {
          if (h.length !== 20) continue;
          const s = await this.store.stats(h);
          files[h.toString('latin1')] = { complete: s.seeders, incomplete: s.leechers, downloaded: 0 };
        }
        return reply({ files });
      }
      if (path !== '/announce') { res.writeHead(404); res.end(); return; }
      const infoHash = q.get('info_hash')?.[0], peerId = q.get('peer_id')?.[0];
      const port = Number(text('port')), left = Number(text('left') ?? 0);
      if (infoHash?.length !== 20 || peerId?.length !== 20) return reply({ 'failure reason': 'info_hash and peer_id must be 20 bytes' });
      if (!(Number.isInteger(port) && port > 0 && port < 65536)) return reply({ 'failure reason': 'invalid port' });
      if (!Number.isSafeInteger(left) || left < 0) return reply({ 'failure reason': 'invalid left' });
      const event = text('event');
      const ip = (req.socket.remoteAddress ?? '').replace(/^::ffff:/, '');
      const r = await this.announce({
        infoHash, peerId, ip, port, left, numWant: Number(text('numwant') ?? 50) || 50,
        event: event && event in EVENT_CODE ? (event as AnnounceEvent) : undefined,
      });
      reply({
        interval: this.interval, complete: r.seeders, incomplete: r.leechers,
        peers: text('compact') === '0' ? r.peers.map((p) => ({ 'peer id': p.peerId, ip: p.host, port: p.port })) : encodeCompactPeers(r.peers),
      });
    } catch (e) {
      this.log(`http: ${(e as Error).message}`);
      if (!res.headersSent) reply({ 'failure reason': 'internal error' });
    }
  }

  // ---- UDP -----------------------------------------------------------------

  /** Derived from the address instead of stored, so spoofed packets cost no memory. Valid 2-4 minutes. */
  private connectionId(from: RemoteInfo, age: number): Buffer {
    const slot = Math.floor(Date.now() / 120_000) - age;
    return createHmac('sha1', this.secret).update(`${from.address}:${from.port}:${slot}`).digest().subarray(0, 8);
  }

  private async onUdp(m: Buffer, from: RemoteInfo): Promise<void> {
    if (m.length < 16) return;
    const action = m.readUInt32BE(8);
    const tx = m.subarray(12, 16);
    const send = (a: number, body: Buffer): void => {
      const head = Buffer.alloc(4);
      head.writeUInt32BE(a);
      this.udp?.send(Buffer.concat([head, tx, body]), from.port, from.address);
    };
    if (action === Action.CONNECT) {
      if (m.readBigUInt64BE(0) === PROTOCOL_ID) send(Action.CONNECT, this.connectionId(from, 0));
      return;
    }
    if (![0, 1].some((age) => this.connectionId(from, age).equals(m.subarray(0, 8)))) return send(Action.ERROR, Buffer.from('connection id expired'));

    if (action === Action.SCRAPE) {
      const out: Buffer[] = [];
      for (let at = 16; at + 20 <= m.length && out.length < 74; at += 20) {
        const s = await this.store.stats(m.subarray(at, at + 20));
        out.push(u32(s.seeders, 0, s.leechers));
      }
      return send(Action.SCRAPE, Buffer.concat(out));
    }
    if (action !== Action.ANNOUNCE || m.length < 98) return send(Action.ERROR, Buffer.from('invalid request'));
    const port = m.readUInt16BE(96);
    if (port === 0) return send(Action.ERROR, Buffer.from('invalid port'));
    const code = m.readUInt32BE(80);
    const r = await this.announce({
      infoHash: Buffer.from(m.subarray(16, 36)), peerId: Buffer.from(m.subarray(36, 56)), ip: from.address, port,
      left: Number(m.readBigUInt64BE(64)), numWant: m.readInt32BE(92),
      event: (Object.keys(EVENT_CODE) as AnnounceEvent[]).find((e) => EVENT_CODE[e] === code),
    });
    send(Action.ANNOUNCE, Buffer.concat([u32(this.interval, r.leechers, r.seeders), encodeCompactPeers(r.peers)]));
  }
}

function u32(...values: number[]): Buffer {
  const b = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => b.writeUInt32BE(v, i * 4));
  return b;
}

/** URLSearchParams would decode info_hash as UTF-8 and destroy it, so bytes are decoded by hand. */
export function parseBinaryQuery(query: string): Map<string, Buffer[]> {
  const out = new Map<string, Buffer[]>();
  for (const pair of query.split('&')) {
    if (!pair) continue;
    const i = pair.indexOf('=');
    const key = i < 0 ? pair : pair.slice(0, i);
    const raw = (i < 0 ? '' : pair.slice(i + 1)).replace(/\+/g, ' ');
    const value = Buffer.from(raw.replace(/%([0-9a-f]{2})/gi, (_, h: string) => String.fromCharCode(parseInt(h, 16))), 'latin1');
    out.set(key, [...(out.get(key) ?? []), value]);
  }
  return out;
}
