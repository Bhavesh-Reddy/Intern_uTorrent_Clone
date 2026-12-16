import { constants } from 'node:fs';
import { FileHandle, mkdir, open, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Segment } from '../compression/worker.js';
import type { Metainfo } from '../torrent/metainfo.js';

interface Slice { file: number; fileOffset: number; bufferOffset: number; length: number }

const CACHE_BYTES = 64 * 1024 * 1024;

/**
 * Maps pieces onto files. A piece may straddle two files, and one of them may be
 * deselected; such a piece is kept whole in the parts directory, so it can still be
 * hashed and seeded without creating a file the user did not ask for.
 */
export class Storage {
  private readonly readers = new Map<number, Promise<FileHandle>>();
  private readonly writers = new Map<number, Promise<FileHandle>>();
  private readonly cache = new Map<number, Promise<Buffer>>();
  private readonly parts = new Set<number>();

  constructor(readonly meta: Metainfo, readonly root: string, private readonly partsDir: string) {}

  async init(): Promise<void> {
    for (const n of await readdir(this.partsDir).catch(() => [] as string[])) if (/^\d+$/.test(n)) this.parts.add(Number(n));
  }

  filePath(i: number): string { return join(this.root, ...this.meta.files[i].path); }

  pieceSize(i: number): number { return Math.min(this.meta.pieceLength, this.meta.length - i * this.meta.pieceLength); }

  slices(piece: number): Slice[] {
    const start = piece * this.meta.pieceLength;
    const end = start + this.pieceSize(piece);
    const out: Slice[] = [];
    for (let f = this.firstFile(start); f < this.meta.files.length && this.meta.files[f].offset < end; f++) {
      const { offset, length } = this.meta.files[f];
      const from = Math.max(start, offset), to = Math.min(end, offset + length);
      if (to > from) out.push({ file: f, fileOffset: from - offset, bufferOffset: from - start, length: to - from });
    }
    return out;
  }

  private firstFile(at: number): number {
    let lo = 0, hi = this.meta.files.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (this.meta.files[mid].offset + this.meta.files[mid].length > at) hi = mid; else lo = mid + 1;
    }
    return lo;
  }

  piecesOf(file: number): [first: number, last: number] {
    const { offset, length } = this.meta.files[file];
    const last = Math.floor((offset + Math.max(1, length) - 1) / this.meta.pieceLength);
    return [Math.min(Math.floor(offset / this.meta.pieceLength), this.meta.pieceCount - 1), Math.min(last, this.meta.pieceCount - 1)];
  }

  async writePiece(piece: number, data: Buffer, wanted: (file: number) => boolean): Promise<void> {
    const slices = this.slices(piece);
    if (slices.some((s) => !wanted(s.file))) {
      await mkdir(this.partsDir, { recursive: true });
      await writeFile(join(this.partsDir, String(piece)), data);
      this.parts.add(piece);
    }
    for (const s of slices) if (wanted(s.file)) await this.writeSlice(s, data);
  }

  /** Copies already downloaded boundary pieces into a file that has just been selected. */
  async adopt(file: number, has: (piece: number) => boolean, wanted: (file: number) => boolean): Promise<void> {
    const [first, last] = this.piecesOf(file);
    for (const piece of [...this.parts]) {
      if (piece < first || piece > last || !has(piece)) continue;
      const data = await readFile(join(this.partsDir, String(piece)));
      const slices = this.slices(piece);
      for (const s of slices) if (s.file === file) await this.writeSlice(s, data);
      if (slices.every((s) => wanted(s.file))) {
        this.parts.delete(piece);
        await rm(join(this.partsDir, String(piece)), { force: true });
      }
    }
  }

  async createEmptyFiles(wanted: (file: number) => boolean): Promise<void> {
    for (let i = 0; i < this.meta.files.length; i++) if (this.meta.files[i].length === 0 && wanted(i)) await this.writer(i);
  }

  /** Whole pieces are cached: peers ask for consecutive 16 KB blocks of the same piece. */
  readPiece(piece: number): Promise<Buffer> {
    let hit = this.cache.get(piece);
    if (hit) this.cache.delete(piece);
    else {
      hit = this.load(piece);
      hit.catch(() => this.cache.delete(piece));
    }
    this.cache.set(piece, hit);
    const limit = Math.max(4, Math.floor(CACHE_BYTES / this.meta.pieceLength));
    for (const oldest of this.cache.keys()) { if (this.cache.size <= limit) break; this.cache.delete(oldest); }
    return hit;
  }

  /** Where a piece lives on disk, for the hashing threads. */
  segments(piece: number): Segment[] {
    if (this.parts.has(piece)) return [{ path: join(this.partsDir, String(piece)), offset: 0, length: this.pieceSize(piece) }];
    return this.slices(piece).map((s) => ({ path: this.filePath(s.file), offset: s.fileOffset, length: s.length }));
  }

  /** Size and mtime of every file; -1 marks a missing file. */
  async fingerprint(): Promise<{ sizes: number[]; mtimes: number[] }> {
    const stats = await Promise.all(this.meta.files.map((_, i) => stat(this.filePath(i)).catch(() => undefined)));
    return { sizes: stats.map((s) => s?.size ?? -1), mtimes: stats.map((s) => (s ? Math.floor(s.mtimeMs) : -1)) };
  }

  async close(): Promise<void> {
    const handles = [...this.readers.values(), ...this.writers.values()];
    this.readers.clear(); this.writers.clear(); this.cache.clear();
    for (const h of handles) await h.then((f) => f.close()).catch(() => undefined);
  }

  private async load(piece: number): Promise<Buffer> {
    if (this.parts.has(piece)) return readFile(join(this.partsDir, String(piece)));
    const out = Buffer.allocUnsafeSlow(this.pieceSize(piece));
    for (const s of this.slices(piece)) {
      const fh = await this.handle(this.readers, s.file, () => open(this.filePath(s.file), 'r'));
      for (let done = 0; done < s.length;) {
        const { bytesRead } = await fh.read(out, s.bufferOffset + done, s.length - done, s.fileOffset + done);
        if (bytesRead === 0) throw new Error(`${this.filePath(s.file)} is shorter than expected`);
        done += bytesRead;
      }
    }
    return out;
  }

  private async writeSlice(s: Slice, data: Buffer): Promise<void> {
    const fh = await this.writer(s.file);
    for (let done = 0; done < s.length;) {
      done += (await fh.write(data, s.bufferOffset + done, s.length - done, s.fileOffset + done)).bytesWritten;
    }
  }

  private writer(file: number): Promise<FileHandle> {
    return this.handle(this.writers, file, async () => {
      const path = this.filePath(file);
      await mkdir(dirname(path), { recursive: true });
      const fh = await open(path, constants.O_RDWR | constants.O_CREAT);
      if ((await fh.stat()).size !== this.meta.files[file].length) await fh.truncate(this.meta.files[file].length);
      return fh;
    });
  }

  private handle(map: Map<number, Promise<FileHandle>>, file: number, make: () => Promise<FileHandle>): Promise<FileHandle> {
    let h = map.get(file);
    if (!h) {
      h = make();
      map.set(file, h);
      h.catch(() => map.delete(file)); // a failed open must not be remembered
    }
    return h;
  }
}
