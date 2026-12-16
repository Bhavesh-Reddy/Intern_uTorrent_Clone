import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { access, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { AddressInfo, createServer, Server } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { WorkerPool } from '../src/compression/pool.js';
import { Dht } from '../src/discovery/dht.js';
import { announce } from '../src/discovery/tracker-client.js';
import { PeerSession } from '../src/engine/peer-session.js';
import { TokenBucketLimiter } from '../src/engine/rate.js';
import { EngineContext, PieceReport, Torrent, TorrentInit } from '../src/engine/torrent.js';
import { buildInfo, Metainfo, parseInfo } from '../src/torrent/metainfo.js';
import { TrackerServer } from '../src/tracker/server.js';
import type { SwarmStore } from '../src/tracker/swarm-store.js';

const pool = new WorkerPool(4);
const root = await mkdtemp(join(tmpdir(), 'kebs-swarm-'));
const nodes: Node[] = [];
after(async () => {
  for (const n of nodes) await n.close();
  await pool.close();
  await rm(root, { recursive: true, force: true });
});

/** A client without databases or web interface. */
class Node {
  readonly up = new TokenBucketLimiter();
  readonly down = new TokenBucketLimiter();
  readonly torrents = new Map<string, Torrent>();
  readonly logs: string[] = [];
  readonly pieces: PieceReport[] = [];
  readonly finishedFiles: number[] = [];
  readonly banned = new Set<string>();
  port = 0;
  ctx!: EngineContext;
  private server!: Server;
  private timers: NodeJS.Timeout[] = [];
  constructor(readonly name: string, private readonly dht?: Dht) { nodes.push(this); }

  async start(): Promise<this> {
    this.server = createServer((s) => {
      const p: PeerSession = new PeerSession(s, '127.0.0.1', s.remotePort!, false, (h) => { const t = this.torrents.get(h.toString('hex')); return t?.accept(p) ? t : undefined; });
    });
    await new Promise<void>((r) => this.server.listen(0, '127.0.0.1', r));
    this.port = (this.server.address() as AddressInfo).port;
    this.ctx = {
      peerId: Buffer.concat([Buffer.from('-KB1000-'), randomBytes(12)]), listenPort: this.port, dht: this.dht, pool, up: this.up, down: this.down,
      maxPeers: 50, uploadSlots: 4, stateDir: join(root, this.name, 'state'),
      isBanned: (h, p) => this.banned.has(`${h}:${p}`), ban: (h, p) => { this.banned.add(`${h}:${p}`); },
    };
    this.timers = [setInterval(() => this.torrents.forEach((t) => t.tick()), 100), setInterval(() => this.torrents.forEach((t) => t.pump()), 50)];
    return this;
  }

  async add(init: Partial<TorrentInit> & { infoHash: Buffer }, seedComplete = false): Promise<Torrent> {
    const t = new Torrent(this.ctx, {
      metadata: () => undefined, finished: () => undefined,
      piece: (_t, r) => this.pieces.push(r), fileComplete: (_t, f) => this.finishedFiles.push(f), log: (_t, _l, m) => this.logs.push(m),
    }, { name: '?', trackers: [], savePath: join(root, this.name), mode: 'running', ...init });
    await t.open(seedComplete);
    this.torrents.set(t.hash, t);
    return t;
  }

  async close(): Promise<void> {
    this.timers.forEach(clearInterval);
    for (const t of this.torrents.values()) await t.close();
    this.server?.close();
  }
}

async function until(what: string, ok: () => boolean, ms = 15_000): Promise<void> {
  const end = Date.now() + ms;
  while (!ok()) { if (Date.now() > end) throw new Error(`timed out waiting for: ${what}`); await new Promise((r) => setTimeout(r, 20)); }
}

/** Three "episodes" whose boundaries fall in the middle of pieces. */
async function makeShow(seeder: string, name: string): Promise<{ meta: Metainfo; episodes: Buffer[] }> {
  const pieceLength = 64 * 1024;
  const episodes = [randomBytes(700_001), randomBytes(650_123), randomBytes(800_777)];
  await mkdir(join(root, seeder, name), { recursive: true });
  for (const [i, e] of episodes.entries()) await writeFile(join(root, seeder, name, `e${i + 1}.bin`), e);
  const all = Buffer.concat(episodes);
  const pieces: Buffer[] = [];
  for (let i = 0; i < all.length; i += pieceLength) pieces.push(createHash('sha1').update(all.subarray(i, i + pieceLength)).digest());
  const raw = buildInfo({ name, pieceLength, pieces: Buffer.concat(pieces), multiFile: true, files: episodes.map((e, i) => ({ path: [`e${i + 1}.bin`], length: e.length })) });
  return { meta: parseInfo(raw), episodes };
}

const exists = (p: string): Promise<boolean> => access(p).then(() => true, () => false);

test('magnet link, one chosen episode, then the rest; resume without re-hashing', async () => {
  const seeder = await new Node('seed1').start(), leecher = await new Node('leech1').start();
  const { meta, episodes } = await makeShow('seed1', 'show');
  const s = await seeder.add({ infoHash: meta.infoHash, meta }, true);

  // Only the info-hash is known, exactly as with a magnet link.
  const t = await leecher.add({ infoHash: meta.infoHash, hold: true });
  assert.equal(t.state, 'RESOLVING_METADATA');
  t.addCandidate('127.0.0.1', seeder.port, 'magnet');
  await until('metadata', () => t.state === 'AWAITING_SELECTION');
  assert.deepEqual(t.meta!.files.map((f) => f.path.join('/')), ['show/e1.bin', 'show/e2.bin', 'show/e3.bin']);
  await new Promise((r) => setTimeout(r, 300));
  assert.equal(t.downloaded, 0, 'nothing may be transferred before the files are chosen');

  await t.setFilePriority([0, 2], 0);
  t.release();
  await until('episode 2', () => t.state === 'SEEDING');
  const [first, last] = t.storage!.piecesOf(1);
  assert.equal(t.pieces!.have.count, last - first + 1, 'only the pieces of episode 2 were fetched');
  assert.ok((await readFile(join(root, 'leech1/show/e2.bin'))).equals(episodes[1]));
  assert.ok(!(await exists(join(root, 'leech1/show/e1.bin'))), 'skipped episodes must not appear on disk');
  assert.deepEqual(leecher.finishedFiles, [1]);

  // A fresh start trusts the resume file, including boundary pieces kept in the parts folder.
  await t.close();
  leecher.torrents.clear();
  const logged = leecher.logs.length;
  const again = await leecher.add({ infoHash: meta.infoHash, meta, filePriorities: [0, 2, 0] });
  assert.equal(again.pieces!.have.count, last - first + 1);
  assert.ok(!leecher.logs.slice(logged).some((l) => l.startsWith('Check finished')));

  // A full check finds the same pieces, so the boundary pieces on disk really are intact.
  await again.recheck();
  assert.equal(again.pieces!.have.count, last - first + 1);

  again.addCandidate('127.0.0.1', seeder.port, 'test');
  await again.setFilePriority([0, 2], 2);
  await until('remaining episodes', () => again.haveBytes === meta.length);
  for (const [i, e] of episodes.entries()) assert.ok((await readFile(join(root, `leech1/show/e${i + 1}.bin`))).equals(e), `episode ${i + 1}`);
  assert.equal(s.uploaded, meta.length, 'no byte was sent twice');
});

test('leechers trade pieces with each other', async () => {
  const seeder = await new Node('seed2').start(), a = await new Node('a2').start(), b = await new Node('b2').start();
  const { meta, episodes } = await makeShow('seed2', 'show');
  await seeder.add({ infoHash: meta.infoHash, meta }, true);
  seeder.up.rate = 600_000; // slow enough that trading pays off
  const ta = await a.add({ infoHash: meta.infoHash, meta }), tb = await b.add({ infoHash: meta.infoHash, meta });
  for (const t of [ta, tb]) t.addCandidate('127.0.0.1', seeder.port, 'test');
  ta.addCandidate('127.0.0.1', b.port, 'test');
  await until('both complete', () => ta.complete && tb.complete, 30_000);
  assert.ok(ta.uploaded + tb.uploaded > 100_000, `leechers exchanged ${ta.uploaded + tb.uploaded} bytes`);
  assert.ok((await readFile(join(root, 'b2/show/e3.bin'))).equals(episodes[2]));
});

test('a peer sending corrupt data is banned and the download still completes', async () => {
  const good = await new Node('good3').start(), evil = await new Node('evil3').start(), leecher = await new Node('leech3').start();
  const { meta, episodes } = await makeShow('good3', 'show');
  await makeShow('evil3', 'show'); // same sizes, different bytes
  const honest = await good.add({ infoHash: meta.infoHash, meta }, true);
  await evil.add({ infoHash: meta.infoHash, meta }, true);
  good.up.rate = 1_500_000; // both peers must get to contribute
  const t = await leecher.add({ infoHash: meta.infoHash, meta });
  t.addCandidate('127.0.0.1', evil.port, 'test');
  t.addCandidate('127.0.0.1', good.port, 'test');
  await until('completion', () => t.complete, 30_000);
  assert.ok(t.hashFailures > 0);
  assert.deepEqual([...leecher.banned], [`127.0.0.1:${evil.port}`]);
  assert.ok((await readFile(join(root, 'leech3/show/e1.bin'))).equals(episodes[0]));
  assert.ok(honest.uploaded >= meta.length);
});

test('download limit, pause and stop', async () => {
  const seeder = await new Node('seed4').start(), leecher = await new Node('leech4').start();
  const { meta } = await makeShow('seed4', 'show');
  await seeder.add({ infoHash: meta.infoHash, meta }, true);
  leecher.down.rate = 300_000;
  const t = await leecher.add({ infoHash: meta.infoHash, meta });
  t.addCandidate('127.0.0.1', seeder.port, 'test');
  const started = Date.now();
  await until('some data', () => t.downloaded > 700_000);
  assert.ok(Date.now() - started > 1000, 'the limit was ignored');
  t.pause();
  await new Promise((r) => setTimeout(r, 300));
  const at = t.downloaded;
  await new Promise((r) => setTimeout(r, 500));
  assert.equal(t.downloaded, at, 'paused torrents must not transfer');
  assert.equal(t.peers.size, 1, 'pausing keeps the connection');
  await t.stop();
  assert.equal(t.peers.size, 0);
  leecher.down.rate = 0;
  t.start();
  await until('completion after restart', () => t.complete);
});

/** Same interface as the MongoDB store, kept in memory. */
function memoryStore(): SwarmStore {
  const peers = new Map<string, { hash: string; host: string; port: number; left: number; peerId: Buffer }>();
  const of = (h: Buffer) => [...peers.values()].filter((p) => p.hash === h.toString('hex'));
  return {
    announce: async (h: Buffer, id: Buffer, host: string, port: number, left: number) => { peers.set(h.toString('hex') + id.toString('hex'), { hash: h.toString('hex'), host, port, left, peerId: id }); },
    leave: async (h: Buffer, id: Buffer) => { peers.delete(h.toString('hex') + id.toString('hex')); },
    stats: async (h: Buffer) => ({ seeders: of(h).filter((p) => p.left === 0).length, leechers: of(h).filter((p) => p.left > 0).length }),
    sample: async (h: Buffer, except: Buffer, n: number) => of(h).filter((p) => !p.peerId.equals(except)).slice(0, n),
  } as unknown as SwarmStore;
}

test('tracker: the UDP and HTTP protocols share one swarm', async () => {
  const tracker = new TrackerServer(memoryStore(), 60);
  await tracker.listen(16969, '127.0.0.1');
  try {
    const infoHash = randomBytes(20), base = { infoHash, uploaded: 0, downloaded: 0, numWant: 50 };
    const a = { ...base, peerId: randomBytes(20), port: 1111, left: 0 }, b = { ...base, peerId: randomBytes(20), port: 2222, left: 9 };
    await announce('udp://127.0.0.1:16969/announce', { ...a, event: 'started' });
    const r = await announce('http://127.0.0.1:16969/announce', b);
    assert.deepEqual(r, { interval: 60, seeders: 1, leechers: 1, peers: [{ host: '127.0.0.1', port: 1111 }] });
    assert.deepEqual((await announce('udp://127.0.0.1:16969', a)).peers, [{ host: '127.0.0.1', port: 2222 }]);
    await announce('udp://127.0.0.1:16969', { ...a, event: 'stopped' });
    assert.equal((await announce('http://127.0.0.1:16969/announce', b)).seeders, 0);
    await assert.rejects(announce('http://127.0.0.1:16969/announce', { ...b, port: 0 }), /invalid port/);
  } finally { tracker.close(); }
});

test('DHT: peers find each other without any tracker', async () => {
  const bootstrap = new Dht([]);
  await bootstrap.listen(0, '127.0.0.1');
  const mesh: Dht[] = [];
  for (let i = 0; i < 12; i++) { const d = new Dht([{ host: '127.0.0.1', port: bootstrap.port }]); await d.listen(0, '127.0.0.1'); mesh.push(d); }
  try {
    await until('routing tables', () => mesh.every((d) => d.nodeCount >= 3));
    const seeder = await new Node('seed5', mesh[0]).start(), leecher = await new Node('leech5', mesh[11]).start();
    const { meta } = await makeShow('seed5', 'show');
    await seeder.add({ infoHash: meta.infoHash, meta }, true);
    await until('announcement', () => seeder.torrents.get(meta.infoHash.toString('hex'))!.dhtStatus.message === 'working');
    const t = await leecher.add({ infoHash: meta.infoHash });
    await until('trackerless download', () => t.complete);
  } finally { mesh.forEach((d) => d.close()); bootstrap.close(); }
});
