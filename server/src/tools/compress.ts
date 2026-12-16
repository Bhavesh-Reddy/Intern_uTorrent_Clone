/**
 *   npm run compress   -- samples/dataset.bin [--level 6] [--passes 1]
 *   npm run decompress -- samples/dataset.bin.gz --out restored.bin
 *
 * --passes N feeds the output through the compressor again, to show that
 * compressing twice does not help: the first pass already removed the redundancy.
 */
import { access, rm, stat } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { compressFile, decompressFile } from '../compression/codec.js';
import { SUFFIX } from '../compression/format.js';
import { WorkerPool } from '../compression/pool.js';
import { formatSize, progressLine } from './args.js';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    level: { type: 'string', default: '6' },
    passes: { type: 'string', default: '1' },
    out: { type: 'string' },
    decompress: { type: 'boolean', default: false },
  },
});
const source = positionals[0];
if (!source) throw new Error('give the path of the file to process');

async function refuseOverwrite(path: string): Promise<void> {
  if (await access(path).then(() => true, () => false)) throw new Error(`${path} already exists; choose another --out`);
}

const pool = new WorkerPool();
const started = Date.now();
const seconds = () => ((Date.now() - started) / 1000).toFixed(1);

if (values.decompress) {
  const target = values.out ?? (source.endsWith(SUFFIX) ? source.slice(0, -SUFFIX.length) : `${source}.out`);
  await refuseOverwrite(target);
  const { size } = await stat(source);
  const report = progressLine('Decompressing');
  const r = await decompressFile(pool, source, target, { onProgress: (i, o) => report(i, size, `-> ${formatSize(o)}`) });
  console.log(`${formatSize(r.compressed)} -> ${formatSize(r.original)} in ${seconds()} s using ${pool.size} threads: ${target}`);
} else {
  const passes = Number(values.passes);
  const final = values.out ?? `${source}${SUFFIX}`;
  await refuseOverwrite(final);
  const first = (await stat(source)).size;
  let input = source;
  for (let p = 1; p <= passes; p++) {
    const target = p === passes ? final : `${final}.pass${p}`;
    const { size } = await stat(input);
    const report = progressLine(passes > 1 ? `Pass ${p}` : 'Compressing');
    const r = await compressFile(pool, input, target, { level: Number(values.level), onProgress: (i, o) => report(i, size, `-> ${formatSize(o)}`) });
    if (input !== source) await rm(input);
    console.log(`  ${formatSize(r.original)} -> ${formatSize(r.compressed)}  this pass ${(r.original / r.compressed).toFixed(2)}:1, overall ${(first / r.compressed).toFixed(2)}:1`);
    input = target;
  }
  console.log(`Done in ${seconds()} s using ${pool.size} threads: ${final}`);
}
await pool.close();
