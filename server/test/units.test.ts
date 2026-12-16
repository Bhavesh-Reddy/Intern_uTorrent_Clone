import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, test } from 'node:test';
import { gunzipSync } from 'node:zlib';
import express from 'express';
import { trustedPagesOnly } from '../src/api/server.js';
import { decode, encode, rawValue } from '../src/bencode/bencode.js';
import { compressFile, decompressFile } from '../src/compression/codec.js';
import { CHUNK } from '../src/compression/format.js';
import { WorkerPool } from '../src/compression/pool.js';
import { Bitfield } from '../src/engine/bitfield.js';
import { PieceManager } from '../src/engine/piece-manager.js';
import { TokenBucketLimiter } from '../src/engine/rate.js';
import { RarestFirstStrategy, SequentialStrategy } from '../src/engine/selection.js';
import { BLOCK, FrameReader, Msg, encodeHandshake, frame } from '../src/engine/wire.js';
import { buildMagnet, parseMagnet } from '../src/torrent/magnet.js';
import { buildInfo, encodeTorrent, parseInfo, parseTorrent, safeSegment } from '../src/torrent/metainfo.js';
import { parseBinaryQuery } from '../src/tracker/server.js';

const pool = new WorkerPool(4);
const dir = await mkdtemp(join(tmpdir(), 'kebs-unit-'));
after(async () => { await pool.close(); await rm(dir, { recursive: true, force: true }); });

test('bencode round trip, sorted keys, raw slices', () => {
  const b = encode({ z: 1, a: [-5, 'é', Buffer.from([0, 255])], info: { k: 'v' } });
  assert.equal(b.toString('latin1'), 'd1:ali-5e2:\xc3\xa92:\x00\xffe4:infod1:k1:ve1:zi1ee');
  assert.equal(rawValue(b, 'info')!.toString(), 'd1:k1:ve');
  for (const bad of ['', 'i12', '5:abc', 'd1:a', 'ie', 'l', '-1:a', 'l'.repeat(1000)]) assert.throws(() => decode(Buffer.from(bad)), bad);
});

test('foreign torrents keep their info-hash even with unknown or unsorted keys', () => {
  const info = Buffer.from(`d4:name1:f6:lengthi5e12:piece lengthi16384e6:pieces20:${'x'.repeat(20)}3:zzzi1ee`);
  const m = parseTorrent(Buffer.concat([Buffer.from('d8:announce8:udp://xy4:info'), info, Buffer.from('e')]));
  assert.deepEqual(m.infoHash, createHash('sha1').update(info).digest());
  assert.deepEqual(parseTorrent(encodeTorrent(m)).infoHash, m.infoHash);
});

test('hostile file names cannot leave the download folder', () => {
  assert.equal(safeSegment('a/../b'), 'a_.._b');
  assert.throws(() => safeSegment('..'));
  assert.equal(safeSegment('C:\\x'), 'C__x');
  assert.equal(safeSegment('NUL.txt'), '_NUL.txt');
  const info = buildInfo({ name: 'n', pieceLength: 16384, pieces: Buffer.alloc(20), multiFile: true, files: [{ path: ['..', 'x'], length: 5 }] });
  assert.throws(() => parseInfo(info));
});

test('magnet links: hex, base32, trackers', () => {
  const hash = randomBytes(20);
  const m = parseMagnet(buildMagnet(hash, 'My Show & more', ['udp://t:1/announce', 'http://u/a?b=c']));
  assert.deepEqual(m, { infoHash: hash, name: 'My Show & more', trackers: ['udp://t:1/announce', 'http://u/a?b=c'], peers: [] });
  assert.equal(parseMagnet(`magnet:?xt=urn:btih:${'A'.repeat(31)}B`).infoHash.toString('hex'), `${'0'.repeat(39)}1`);
  assert.throws(() => parseMagnet('http://x'));
  assert.throws(() => parseMagnet('magnet:?dn=x'));
});

test('tracker query keeps binary info-hashes intact', () => {
  assert.deepEqual(parseBinaryQuery('info_hash=%ff%00a%C3&port=1').get('info_hash')![0], Buffer.from([0xff, 0, 0x61, 0xc3]));
});

test('frame reader reassembles messages split at every position', () => {
  const stream = Buffer.concat([encodeHandshake(Buffer.alloc(20, 1), Buffer.alloc(20, 2), true), frame(Msg.HAVE, [7]), Buffer.alloc(4), frame(Msg.PIECE, [1, 0], Buffer.from('data'))]);
  for (let size = 1; size <= stream.length; size++) {
    const r = new FrameReader(1000);
    const got: string[] = [];
    let shaken = false;
    for (let i = 0; i < stream.length; i += size) {
      r.push(stream.subarray(i, i + size));
      if (!shaken) shaken = r.handshake() !== undefined;
      for (let m = r.next(); m; m = r.next()) got.push(m.toString('hex'));
    }
    assert.deepEqual(got, ['0400000007', '', '07000000010000000064617461'], `chunks of ${size}`);
  }
  const r = new FrameReader(1000);
  r.push(Buffer.concat([Buffer.alloc(68), Buffer.from([0x7f, 0, 0, 0])]));
  r.handshake();
  assert.throws(() => r.next(), /oversized/);
});

test('bitfield validates length and spare bits', () => {
  const b = new Bitfield(10);
  assert.ok(b.set(0) && b.set(9) && !b.set(9) && !b.set(10));
  assert.deepEqual([...b.bytes], [0x80, 0x40]);
  assert.throws(() => new Bitfield(10, Buffer.from([0, 0x20])));
  assert.throws(() => new Bitfield(10, Buffer.alloc(3)));
});

const full = (n: number): Bitfield => { const b = new Bitfield(n); for (let i = 0; i < n; i++) b.set(i); return b; };

test('selection strategies: rarity, priority, order', () => {
  const ctx = { have: new Bitfield(4), remote: full(4), availability: Uint16Array.from([3, 1, 2, 3]), priority: Uint8Array.from([2, 2, 2, 2]), inFlight: () => false };
  assert.equal(new RarestFirstStrategy(0).selectPiece(ctx), 1);
  assert.equal(new SequentialStrategy().selectPiece(ctx), 0);
  ctx.priority = Uint8Array.from([2, 0, 2, 3]);
  assert.equal(new RarestFirstStrategy(0).selectPiece(ctx), 3);
  assert.equal(new SequentialStrategy().selectPiece({ ...ctx, inFlight: (i) => i === 3 }), 0);
});

test('piece manager: pipelining, release, endgame and cancel', () => {
  const m = new PieceManager<{ bitfield: Bitfield; parole: boolean }>(new Bitfield(1), () => BLOCK * 2 + 10, new SequentialStrategy());
  const a = { bitfield: full(1), parole: false }, b = { bitfield: full(1), parole: false };
  const first = m.nextBlock(a)!;
  assert.deepEqual([first, m.nextBlock(a), m.nextBlock(a)], [
    { piece: 0, begin: 0, length: BLOCK }, { piece: 0, begin: BLOCK, length: BLOCK }, { piece: 0, begin: BLOCK * 2, length: 10 }]);
  assert.equal(m.nextBlock(a), undefined);
  assert.deepEqual(m.nextBlock(b), first, 'endgame duplicates a request held by another peer');
  assert.deepEqual(m.receive(b, first, Buffer.alloc(BLOCK)).cancel, [a]);
  assert.equal(m.receive(a, first, Buffer.alloc(BLOCK)).accepted, false);
  m.release(a, [{ piece: 0, begin: BLOCK, length: BLOCK }]);
  assert.equal(m.nextBlock(b)!.begin, BLOCK, 'a released block is handed out again');
  m.receive(b, { piece: 0, begin: BLOCK, length: BLOCK }, Buffer.alloc(BLOCK));
  assert.ok(m.receive(a, { piece: 0, begin: BLOCK * 2, length: 10 }, Buffer.alloc(10)).completed);
  m.verified(0);
  assert.ok(m.complete);
});

test('token bucket limits the average rate', async () => {
  const b = new TokenBucketLimiter(100_000);
  let sent = 0;
  const until = Date.now() + 1000;
  while (Date.now() < until) { while (TokenBucketLimiter.consume(5000, b)) sent += 5000; await new Promise((r) => setTimeout(r, 10)); }
  assert.ok(sent >= 180_000 && sent <= 215_000, `one second of burst plus one of rate, got ${sent}`);
});

test('chunked compression: round trip, readable by standard gzip, detects damage', async () => {
  const data = Buffer.concat([Buffer.alloc(CHUNK + 1234, 'repeat me '), randomBytes(CHUNK), Buffer.alloc(77, 1)]);
  const [src, gz, out] = ['a.bin', 'a.bin.gz', 'a.out'].map((n) => join(dir, n));
  await writeFile(src, data);
  const r = await compressFile(pool, src, gz);
  assert.equal(r.original, data.length);
  const packed = await readFile(gz);
  assert.ok(gunzipSync(packed).equals(data), 'an ordinary gunzip must accept the file');
  await decompressFile(pool, gz, out);
  assert.ok((await readFile(out)).equals(data));
  packed[packed.length - 100] ^= 1;
  await writeFile(gz, packed);
  await assert.rejects(decompressFile(pool, gz, join(dir, 'bad.out')));
  await assert.rejects(readFile(join(dir, 'bad.out')), 'no partial output may remain');
  await writeFile(src, '');
  assert.equal((await compressFile(pool, src, gz)).original, 0);
  await decompressFile(pool, gz, out);
  assert.equal((await readFile(out)).length, 0);
});

test('the API answers only local pages and the configured web address', async () => {
  const app = express().use(trustedPagesOnly(['https://ui.example'])).get('/', (_req, res) => { res.send('ok'); });
  const server = app.listen(0, '127.0.0.1');
  await new Promise((r) => server.once('listening', r));
  const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/`;
  const ask = (origin?: string, method = 'GET') => fetch(url, { method, headers: origin ? { Origin: origin } : {} });
  try {
    assert.equal((await ask()).status, 200);
    assert.equal((await ask('http://localhost:4200')).status, 200);
    const hosted = await ask('https://ui.example');
    assert.equal(hosted.status, 200);
    assert.equal(hosted.headers.get('access-control-allow-origin'), 'https://ui.example');
    assert.equal((await ask('https://ui.example', 'OPTIONS')).status, 204);
    for (const bad of ['https://other.example', 'https://ui.example.evil.test', 'http://ui.example', 'null']) {
      for (const method of ['GET', 'OPTIONS']) {
        const r = await ask(bad, method);
        assert.equal(r.status, 403, bad);
        assert.equal(r.headers.get('access-control-allow-origin'), null);
      }
    }
  } finally { server.close(); server.closeAllConnections(); }
});
