import { createHmac, randomBytes } from 'node:crypto';
import { createSocket, Socket } from 'node:dgram';
import { lookup } from 'node:dns/promises';
import { BDict, BInput, decode, encode, isDict } from '../bencode/bencode.js';
import { decodeCompactPeers, encodeCompactPeers } from '../engine/wire.js';

type Address = { host: string; port: number };
interface DhtNode extends Address { id: Buffer; lastSeen: number; failures: number }

export interface IDhtNode {
  readonly port: number;
  readonly nodeCount: number;
  addNode(host: string, port: number): void;
  /** Iterative get_peers, then announce_peer to the closest nodes. */
  findPeers(infoHash: Buffer, announcePort: number, onPeers: (peers: Address[]) => void): Promise<void>;
}

const K = 8;
const ALPHA = 4;
const QUERY_TIMEOUT = 2500;
const PEER_TTL = 30 * 60_000;
const NODE_STALE = 15 * 60_000;
const MAX_HASHES = 5000;
const MAX_PEERS_PER_HASH = 500;

export const distance = (a: Buffer, b: Buffer): Buffer => {
  const out = Buffer.allocUnsafe(20);
  for (let i = 0; i < 20; i++) out[i] = a[i] ^ b[i];
  return out;
};

/** Kademlia table: bucket n holds nodes whose ids share exactly n leading bits with ours. */
export class RoutingTable {
  private readonly buckets: DhtNode[][] = Array.from({ length: 160 }, () => []);
  constructor(private readonly self: Buffer) {}

  private bucket(id: Buffer): DhtNode[] | undefined {
    const d = distance(this.self, id);
    const byte = d.findIndex((b) => b !== 0);
    return byte < 0 ? undefined : this.buckets[byte * 8 + Math.clz32(d[byte]) - 24];
  }

  seen(id: Buffer, host: string, port: number): void {
    const bucket = this.bucket(id);
    if (!bucket) return;
    const known = bucket.find((n) => n.id.equals(id));
    if (known) { Object.assign(known, { host, port, lastSeen: Date.now(), failures: 0 }); return; }
    const node: DhtNode = { id: Buffer.from(id), host, port, lastSeen: Date.now(), failures: 0 };
    if (bucket.length < K) { bucket.push(node); return; }
    // Long-lived nodes are the most reliable, so only a bad or silent one is replaced.
    const stale = bucket.findIndex((n) => n.failures >= 2 || Date.now() - n.lastSeen > NODE_STALE);
    if (stale >= 0) bucket[stale] = node;
  }

  failed(id: Buffer): void {
    const bucket = this.bucket(id);
    const i = bucket?.findIndex((n) => n.id.equals(id)) ?? -1;
    if (i >= 0 && ++bucket![i].failures >= 3) bucket!.splice(i, 1);
  }

  closest(target: Buffer, count = K): DhtNode[] {
    return this.buckets.flat().map((n) => ({ n, d: distance(n.id, target) })).sort((a, b) => Buffer.compare(a.d, b.d)).slice(0, count).map((x) => x.n);
  }

  get size(): number { return this.buckets.reduce((n, b) => n + b.length, 0); }
}

const encodeNodes = (nodes: DhtNode[]): Buffer =>
  Buffer.concat(nodes.flatMap((n) => { const c = encodeCompactPeers([n]); return c.length ? [n.id, c] : []; }));

function decodeNodes(b: Buffer): { id: Buffer; host: string; port: number }[] {
  const out = [];
  for (let i = 0; i + 26 <= b.length; i += 26) {
    const [addr] = decodeCompactPeers(b.subarray(i + 20, i + 26));
    if (addr) out.push({ id: Buffer.from(b.subarray(i, i + 20)), ...addr });
  }
  return out;
}

/** Kademlia DHT node speaking KRPC over UDP (BEP-5). */
export class Dht implements IDhtNode {
  readonly id = randomBytes(20);
  readonly table = new RoutingTable(this.id);
  port = 0;
  private socket?: Socket;
  private timer?: NodeJS.Timeout;
  private secrets = [randomBytes(16), randomBytes(16)];
  private readonly pending = new Map<string, { address: string; done: (r: BDict | undefined) => void }>();
  private readonly store = new Map<string, Map<string, Address & { at: number }>>();
  private transaction = 0;

  constructor(private readonly bootstrap: Address[]) {}

  get nodeCount(): number { return this.table.size; }

  async listen(port: number, host: string): Promise<void> {
    const socket = this.socket = createSocket('udp4');
    await new Promise<void>((resolve, reject) => {
      socket.once('error', reject);
      socket.bind(port, host, () => { socket.off('error', reject); resolve(); });
    });
    this.port = socket.address().port;
    socket.on('message', (m, from) => this.onMessage(m, from.address, from.port));
    socket.on('error', () => undefined); // ICMP "port unreachable" from dead nodes; queries time out on their own
    let minutes = 0;
    this.timer = setInterval(() => {
      if (this.nodeCount === 0 || ++minutes % 15 === 0) void this.join();
      if (minutes % 5 === 0) this.secrets = [randomBytes(16), this.secrets[0]];
      this.expire();
    }, 60_000);
    this.timer.unref();
    void this.join();
  }

  close(): void { clearInterval(this.timer); this.socket?.close(); this.socket = undefined; }

  private async join(): Promise<void> {
    for (const b of this.bootstrap) {
      const address = await lookup(b.host, 4).then((r) => r.address, () => undefined);
      if (address) await this.query({ host: address, port: b.port }, 'find_node', { target: this.id });
    }
    await this.search(this.id, 'find_node', { target: this.id }, () => undefined);
  }

  addNode(host: string, port: number): void { void this.query({ host, port }, 'ping', {}); }

  async findPeers(infoHash: Buffer, announcePort: number, onPeers: (peers: Address[]) => void): Promise<void> {
    const own = this.peersFor(infoHash);
    if (own.length) onPeers(own);
    const closest = await this.search(infoHash, 'get_peers', { info_hash: infoHash }, (r) => {
      if (Array.isArray(r['values'])) onPeers(r['values'].flatMap((v) => (Buffer.isBuffer(v) ? decodeCompactPeers(v) : [])));
    });
    await Promise.all(closest.filter((c) => c.token).map((c) =>
      this.query(c, 'announce_peer', { info_hash: infoHash, port: announcePort, token: c.token! })));
  }

  /** Keeps asking the nodes closest to the target for closer ones, until none turn up. */
  private async search(target: Buffer, method: string, args: { [k: string]: BInput }, onReply: (r: BDict) => void) {
    type Contact = Address & { id: Buffer; d: Buffer; asked: boolean; replied: boolean; token?: Buffer };
    const contacts = new Map<string, Contact>();
    const add = (n: Address & { id: Buffer }): void => {
      const k = `${n.host}:${n.port}`;
      if (!contacts.has(k) && !n.id.equals(this.id) && contacts.size < 1000) contacts.set(k, { host: n.host, port: n.port, id: n.id, d: distance(n.id, target), asked: false, replied: false });
    };
    const nearest = (filter: (c: Contact) => boolean): Contact[] => [...contacts.values()].filter(filter).sort((a, b) => Buffer.compare(a.d, b.d)).slice(0, K);
    this.table.closest(target).forEach(add);

    for (let round = 0; round < 20; round++) {
      const batch = nearest((c) => !c.asked || c.replied).filter((c) => !c.asked).slice(0, ALPHA);
      if (batch.length === 0) break;
      await Promise.all(batch.map(async (c) => {
        c.asked = true;
        const r = await this.query(c, method, args);
        if (!r) { this.table.failed(c.id); return; }
        c.replied = true;
        if (Buffer.isBuffer(r['token'])) c.token = r['token'];
        if (Buffer.isBuffer(r['nodes'])) decodeNodes(r['nodes']).forEach(add);
        onReply(r);
      }));
    }
    return nearest((c) => c.replied);
  }

  private query(to: Address, q: string, args: { [k: string]: BInput }): Promise<BDict | undefined> {
    if (!this.socket) return Promise.resolve(undefined);
    const t = Buffer.allocUnsafe(4);
    t.writeUInt32BE(this.transaction = (this.transaction + 1) >>> 0);
    return new Promise((resolve) => {
      const k = t.toString('hex');
      const done = (r: BDict | undefined): void => { clearTimeout(timer); this.pending.delete(k); resolve(r); };
      const timer = setTimeout(() => done(undefined), QUERY_TIMEOUT);
      this.pending.set(k, { address: `${to.host}:${to.port}`, done });
      this.send(to, { t, y: 'q', q, a: { id: this.id, ...args } });
    });
  }

  private send(to: Address, msg: { [k: string]: BInput }): void { this.socket?.send(encode(msg), to.port, to.host, () => undefined); }

  private onMessage(raw: Buffer, host: string, port: number): void {
    let m;
    try { m = decode(raw); } catch { return; }
    if (!isDict(m) || !Buffer.isBuffer(m['t']) || !Buffer.isBuffer(m['y'])) return;
    const from = { host, port };
    const kind = m['y'].toString();
    if (kind === 'r' || kind === 'e') {
      const waiting = this.pending.get(m['t'].toString('hex'));
      if (!waiting || waiting.address !== `${host}:${port}`) return; // unsolicited: could be table poisoning
      const r = isDict(m['r']) ? m['r'] : undefined;
      if (r && Buffer.isBuffer(r['id']) && r['id'].length === 20) this.table.seen(r['id'], host, port);
      waiting.done(r);
    } else if (kind === 'q' && isDict(m['a']) && Buffer.isBuffer(m['q'])) this.answer(from, m['t'], m['q'].toString(), m['a']);
  }

  private answer(from: Address, t: Buffer, q: string, a: BDict): void {
    const id = a['id'];
    if (!Buffer.isBuffer(id) || id.length !== 20) return;
    const reply = (r: { [k: string]: BInput }): void => this.send(from, { t, y: 'r', r: { id: this.id, ...r } });
    const error = (code: number, text: string): void => this.send(from, { t, y: 'e', e: [code, text] });
    this.table.seen(id, from.host, from.port);

    if (q === 'ping') return reply({});
    const target = a[q === 'find_node' ? 'target' : 'info_hash'];
    if (!Buffer.isBuffer(target) || target.length !== 20) return error(203, 'invalid target');
    const nodes = encodeNodes(this.table.closest(target));
    if (q === 'find_node') return reply({ nodes });
    if (q === 'get_peers') {
      const peers = this.peersFor(target);
      return reply({ token: this.token(from.host, 0), nodes, ...(peers.length ? { values: peers.slice(0, 50).map((p) => encodeCompactPeers([p])) } : {}) });
    }
    if (q !== 'announce_peer') return error(204, 'method unknown');
    // The token proves the sender really receives mail at this address, so nobody can announce others.
    const token = a['token'];
    if (!Buffer.isBuffer(token) || ![0, 1].some((i) => this.token(from.host, i).equals(token))) return error(203, 'bad token');
    const port = a['implied_port'] === 1 ? from.port : a['port'];
    if (typeof port !== 'number' || port < 1 || port > 65535) return error(203, 'invalid port');
    this.remember(target, { host: from.host, port });
    reply({});
  }

  private token(host: string, age: number): Buffer { return createHmac('sha1', this.secrets[age]).update(host).digest().subarray(0, 8); }

  private remember(hash: Buffer, p: Address): void {
    const k = hash.toString('hex');
    let peers = this.store.get(k);
    if (!peers) {
      if (this.store.size >= MAX_HASHES) return;
      this.store.set(k, peers = new Map());
    }
    if (peers.size < MAX_PEERS_PER_HASH) peers.set(`${p.host}:${p.port}`, { ...p, at: Date.now() });
  }

  private peersFor(hash: Buffer): Address[] { return [...(this.store.get(hash.toString('hex'))?.values() ?? [])].map(({ host, port }) => ({ host, port })); }

  private expire(): void {
    for (const [k, peers] of this.store) {
      for (const [a, p] of peers) if (Date.now() - p.at > PEER_TTL) peers.delete(a);
      if (peers.size === 0) this.store.delete(k);
    }
  }
}
