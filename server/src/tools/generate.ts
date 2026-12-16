/**
 * Writes test data of any size whose compressibility is controlled.
 *
 *   npm run generate -- --size 20GB --ratio 20 --out samples/dataset.bin
 *   npm run generate -- --size 4GB --episodes 8 --out "samples/Sample Series"
 *
 * Data is made of 4 KB records: a sequence number, some random bytes (which no
 * compressor can shrink) and a repeated filler (which shrinks to almost nothing).
 * The share of random bytes decides the ratio, and is found by trial compression.
 */
import { randomFillSync } from 'node:crypto';
import { access, mkdir, open } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { deflateRawSync } from 'node:zlib';
import { ensureSpace } from '../compression/codec.js';
import { CHUNK } from '../compression/format.js';
import { formatSize, parseSize, progressLine } from './args.js';

const RECORD = 4096;
const FILLER = 'channel=0 status=ok reserved=00000000 ';

class RecordWriter {
  private readonly chunk = Buffer.alloc(CHUNK, FILLER);
  private readonly noise: Buffer;
  private sequence = 0;
  constructor(readonly randomBytes: number) { this.noise = Buffer.alloc((CHUNK / RECORD) * randomBytes); }

  next(): Buffer {
    randomFillSync(this.noise);
    for (let r = 0; r < CHUNK / RECORD; r++) {
      const at = r * RECORD;
      this.chunk.write(`record=${String(this.sequence++).padStart(12, '0')} `, at, 'latin1');
      this.noise.copy(this.chunk, at + 20, r * this.randomBytes, (r + 1) * this.randomBytes);
    }
    return this.chunk;
  }
}

function calibrate(ratio: number): number {
  let lo = 0, hi = RECORD - 20;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (CHUNK / deflateRawSync(new RecordWriter(mid).next(), { level: 6 }).length > ratio) lo = mid + 1;
    else hi = mid;
  }
  // One byte under the crossover lands just above the requested ratio.
  return Math.max(0, lo - 1);
}

const { values } = parseArgs({
  options: {
    size: { type: 'string', default: '20GB' },
    ratio: { type: 'string', default: '20' },
    out: { type: 'string', default: 'samples/dataset.bin' },
    episodes: { type: 'string' },
  },
});

const total = parseSize(values.size);
const ratio = Number(values.ratio);
if (!(ratio >= 1 && ratio <= 100)) throw new Error('--ratio must be between 1 and 100');
const episodes = values.episodes ? Number(values.episodes) : 0;
if (!Number.isInteger(episodes) || episodes < 0 || episodes > 999) throw new Error('--episodes must be a whole number');
const out = resolve(values.out);

const series = basename(out).replace(/\s+/g, '.');
const targets = episodes
  ? Array.from({ length: episodes }, (_, i) => join(out, `${series}.S01E${String(i + 1).padStart(2, '0')}.bin`))
  : [out];
for (const t of targets) {
  if (await access(t).then(() => true, () => false)) throw new Error(`${t} already exists; delete it or choose another --out`);
}

await mkdir(dirname(targets[0]), { recursive: true });
await ensureSpace(dirname(targets[0]), total);

const randomBytes = calibrate(ratio);
console.log(`Target ratio ${ratio}:1 -> ${randomBytes} random bytes per ${RECORD}-byte record`);
const each = Math.floor(total / targets.length);
for (const target of targets) {
  const writer = new RecordWriter(randomBytes);
  const report = progressLine(basename(target));
  const fh = await open(target, 'wx');
  try {
    for (let done = 0; done < each;) {
      const n = Math.min(CHUNK, each - done);
      await fh.writeFile(writer.next().subarray(0, n));
      done += n;
      report(done, each);
    }
  } finally { await fh.close(); }
}
console.log(`Wrote ${formatSize(each * targets.length)} to ${out}`);
