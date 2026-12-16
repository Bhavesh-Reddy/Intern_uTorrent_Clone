import { mkdir, open, rename, rm, stat, statfs } from 'node:fs/promises';
import { dirname } from 'node:path';
import { CHUNK, readMembers } from './format.js';
import type { WorkerPool } from './pool.js';

export interface Progress { (bytesIn: number, bytesOut: number): void }
export interface CodecOptions { level?: number; signal?: AbortSignal; onProgress?: Progress }

export async function ensureSpace(path: string, needed: number): Promise<void> {
  const fs = await statfs(path);
  const free = fs.bavail * fs.bsize;
  if (free < needed) throw new Error(`not enough disk space: ${(needed / 1e9).toFixed(1)} GB needed, ${(free / 1e9).toFixed(1)} GB free`);
}

/** Splits a file into chunks, deflates them in parallel and writes them back in order. */
export async function compressFile(pool: WorkerPool, source: string, target: string, o: CodecOptions = {}): Promise<{ original: number; compressed: number }> {
  const { size } = await stat(source);
  await mkdir(dirname(target), { recursive: true });
  const partial = `${target}.part`;
  const out = await open(partial, 'w');
  let read = 0, written = 0;
  try {
    const chunks = Math.max(1, Math.ceil(size / CHUNK));
    await pool.ordered(chunks, (i) => ({
      kind: 'deflate', level: o.level ?? 6,
      source: { path: source, offset: i * CHUNK, length: Math.min(CHUNK, size - i * CHUNK) },
    }), async (member, i) => {
      await out.writeFile(member);
      read = Math.min(size, (i + 1) * CHUNK);
      written += member.length;
      o.onProgress?.(read, written);
    }, o.signal);
    await out.close();
    await rename(partial, target);
  } catch (e) {
    await out.close().catch(() => undefined);
    await rm(partial, { force: true });
    throw e;
  }
  return { original: size, compressed: written };
}

/** Inflates every chunk in parallel, each straight to its final position. CRC-checked. */
export async function decompressFile(pool: WorkerPool, source: string, target: string, o: CodecOptions = {}): Promise<{ original: number; compressed: number }> {
  const input = await open(source, 'r');
  const members = await readMembers(input).finally(() => input.close());
  if (!members) throw new Error(`${source} is not a chunked archive created by this program`);
  const last = members[members.length - 1];
  const original = last.outOffset + last.original;
  await mkdir(dirname(target), { recursive: true });
  await ensureSpace(dirname(target), original);
  const partial = `${target}.part`;
  try {
    const out = await open(partial, 'w');
    await out.truncate(original).finally(() => out.close());
    await pool.ordered(members.length, (i) => ({
      kind: 'inflate', original: members[i].original, target: partial, targetOffset: members[i].outOffset,
      source: { path: source, offset: members[i].offset, length: members[i].compressed },
    }), (_r, i) => o.onProgress?.(members[i].offset + members[i].compressed, members[i].outOffset + members[i].original), o.signal);
    await rename(partial, target);
  } catch (e) {
    await rm(partial, { force: true });
    throw e;
  }
  return { original, compressed: last.offset + last.compressed };
}

export async function isChunked(path: string): Promise<boolean> {
  const fh = await open(path, 'r');
  try { return (await readMembers(fh)) !== undefined; } finally { await fh.close(); }
}
