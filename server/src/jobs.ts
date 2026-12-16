import { randomUUID } from 'node:crypto';
import { access, mkdir, readdir, rename, rm, stat } from 'node:fs/promises';
import { basename, dirname, join, resolve } from 'node:path';
import { compressFile } from './compression/codec.js';
import { SUFFIX } from './compression/format.js';
import type { WorkerPool } from './compression/pool.js';
import type { Segment } from './compression/worker.js';
import type { JobRow, Repository } from './db/mysql.js';
import { UserError } from './errors.js';
import { Metainfo, buildInfo, choosePieceLength, encodeTorrent, parseTorrent, safeSegment } from './torrent/metainfo.js';

export interface CreateRequest {
  /** A file or folder on this computer. */
  source: string;
  /** The source is a finished browser upload that this job may move or delete. */
  staged: boolean;
  compress: boolean;
  level: number;
  trackers: string[];
  comment: string;
  private: boolean;
  /** 0 = choose automatically. */
  pieceLength: number;
}

export interface JobView extends JobRow { stage: string; current_file: string; done: number; total: number }

interface SourceFile { path: string; relative: string[]; size: number }

const IGNORED = new Set(['thumbs.db', 'desktop.ini', '.ds_store']);

async function collect(root: string): Promise<{ files: SourceFile[]; folder: boolean }> {
  const info = await stat(root).catch(() => undefined);
  if (!info) throw new UserError(`${root} does not exist`);
  if (info.isFile()) return { files: [{ path: root, relative: [basename(root)], size: info.size }], folder: false };
  const files: SourceFile[] = [];
  const walk = async (dir: string, relative: string[]): Promise<void> => {
    const entries = await readdir(dir, { withFileTypes: true });
    // Natural order keeps E2 before E10 in the file list.
    entries.sort((a, b) => a.name.localeCompare(b.name, 'en', { numeric: true }));
    for (const e of entries) {
      const path = join(dir, e.name);
      if (e.isDirectory()) await walk(path, [...relative, e.name]);
      else if (e.isFile() && !IGNORED.has(e.name.toLowerCase())) files.push({ path, relative: [...relative, e.name], size: (await stat(path)).size });
    }
  };
  await walk(root, []);
  if (files.length === 0) throw new UserError('The folder contains no files');
  return { files, folder: true };
}

/** Adds " (2)", " (3)"... until the name is free. */
async function freeName(dir: string, name: string): Promise<string> {
  const dot = name.indexOf('.', 1);
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  for (let n = 1; ; n++) {
    const candidate = n === 1 ? name : `${stem} (${n})${ext}`;
    if (!(await access(join(dir, candidate)).then(() => true, () => false))) return candidate;
  }
}

/** Builds torrents in the background: compress each file, hash the pieces, start seeding. */
export class JobRunner {
  private readonly active = new Map<string, { view: JobView; abort: AbortController; finished: Promise<void> }>();

  constructor(
    private readonly pool: WorkerPool,
    private readonly db: Repository,
    private readonly outputDir: string,
    private readonly onCreated: (m: Metainfo, savePath: string) => Promise<void>,
    private readonly log: (level: 'info' | 'error', message: string) => void,
  ) {}

  get views(): JobView[] { return [...this.active.values()].map((j) => j.view); }

  async create(r: CreateRequest): Promise<JobView> {
    const source = resolve(r.source);
    const { files, folder } = await collect(source);
    const total = files.reduce((n, f) => n + f.size, 0);
    if (total === 0) throw new UserError('There is no data to share');
    const view: JobView = {
      id: randomUUID(), name: basename(source), status: 'running', compressed: r.compress, file_count: files.length,
      original_bytes: total, output_bytes: 0, compress_ms: 0, hash_ms: 0, info_hash: null, error: null,
      created_at: new Date(), finished_at: null, stage: 'starting', current_file: '', done: 0, total,
    };
    await this.save(view);
    const abort = new AbortController();
    this.active.set(view.id, { view, abort, finished: this.run(view, { ...r, source }, files, folder, abort.signal) });
    return view;
  }

  cancel(id: string): void {
    const job = this.active.get(id);
    if (!job || job.view.status !== 'running') throw new UserError('No such running job', 404);
    job.abort.abort(new Error('cancelled'));
  }

  async close(): Promise<void> {
    for (const j of this.active.values()) j.abort.abort(new Error('cancelled'));
    await Promise.all([...this.active.values()].map((j) => j.finished));
  }

  private save(v: JobView): Promise<void> {
    const { stage: _s, current_file: _c, done: _d, total: _t, ...row } = v;
    return this.db.saveJob(row);
  }

  private async run(view: JobView, r: CreateRequest, files: SourceFile[], folder: boolean, signal: AbortSignal): Promise<void> {
    let output: string | undefined; // removed again if anything goes wrong
    try {
      let savePath = dirname(r.source);
      let name = basename(r.source);
      let result: { path: string; relative: string[]; length: number; originalLength?: number }[];

      if (r.compress) {
        view.stage = 'compressing';
        const started = Date.now();
        savePath = this.outputDir;
        await mkdir(savePath, { recursive: true });
        name = await freeName(savePath, safeSegment(folder ? name : name + SUFFIX));
        output = join(savePath, name);
        result = [];
        let before = 0;
        for (const f of files) {
          view.current_file = f.relative.join('/');
          const relative = folder ? [...f.relative.slice(0, -1), f.relative.at(-1)! + SUFFIX] : [name];
          const target = folder ? join(output, ...relative) : output;
          const written = view.output_bytes;
          const c = await compressFile(this.pool, f.path, target, {
            level: r.level, signal,
            onProgress: (i, o) => { view.done = before + i; view.output_bytes = written + o; view.compress_ms = Date.now() - started; },
          });
          before += f.size;
          result.push({ path: target, relative, length: c.compressed, originalLength: f.size });
        }
        view.compress_ms = Date.now() - started;
      } else {
        if (r.staged) {
          savePath = this.outputDir;
          await mkdir(savePath, { recursive: true });
          name = await freeName(savePath, safeSegment(name));
          output = join(savePath, name);
          await rename(r.source, output);
          files = files.map((f) => ({ ...f, path: folder ? join(output!, ...f.relative) : output!, relative: folder ? f.relative : [name] }));
        }
        result = files.map((f) => ({ path: f.path, relative: f.relative, length: f.size }));
      }

      const length = result.reduce((n, f) => n + f.length, 0);
      Object.assign(view, { output_bytes: length, stage: 'hashing', current_file: '', done: 0, total: length });
      const started = Date.now();
      const pieceLength = r.pieceLength || choosePieceLength(length);
      const pieces: Buffer[] = [];
      await this.pool.ordered(Math.ceil(length / pieceLength), (i) => ({
        kind: 'sha1', segments: segmentsBetween(result, i * pieceLength, Math.min(length, (i + 1) * pieceLength)),
      }), (digest, i) => {
        pieces.push(digest);
        view.done = Math.min(length, (i + 1) * pieceLength);
        view.hash_ms = Date.now() - started;
      }, signal);

      const infoRaw = buildInfo({
        name, pieceLength, pieces: Buffer.concat(pieces), multiFile: folder, private: r.private,
        files: result.map((f) => ({ path: f.relative, length: f.length, originalLength: f.originalLength })),
      });
      const meta = parseTorrent(encodeTorrent({
        infoRaw, trackers: r.trackers, comment: r.comment, createdBy: 'KEBS Torrent 1.0', creationDate: Math.floor(Date.now() / 1000),
      }));
      await this.onCreated(meta, savePath);
      Object.assign(view, { status: 'done', stage: 'done', info_hash: meta.infoHash.toString('hex') });
      this.log('info', `Created torrent ${name}: ${files.length} file(s), ${view.original_bytes} -> ${length} bytes`);
    } catch (e) {
      const cancelled = signal.aborted;
      Object.assign(view, { status: cancelled ? 'cancelled' : 'failed', stage: 'failed', error: cancelled ? null : (e as Error).message.slice(0, 1000) });
      if (!cancelled) this.log('error', `Creating ${view.name} failed: ${(e as Error).message}`);
      if (output) await rm(output, { recursive: true, force: true }).catch(() => undefined);
    } finally {
      if (r.staged) await rm(dirname(r.source), { recursive: true, force: true }).catch(() => undefined);
      view.finished_at = new Date();
      await this.save(view).catch((e: Error) => this.log('error', e.message));
      // Stays visible for a minute so the interface can show the outcome.
      setTimeout(() => this.active.delete(view.id), 60_000).unref();
    }
  }
}

/** Maps a byte range of the concatenated payload to ranges inside the individual files. */
function segmentsBetween(files: { path: string; length: number }[], start: number, end: number): Segment[] {
  const out: Segment[] = [];
  let offset = 0;
  for (const f of files) {
    const from = Math.max(start, offset), to = Math.min(end, offset + f.length);
    if (to > from) out.push({ path: f.path, offset: from - offset, length: to - from });
    offset += f.length;
  }
  return out;
}
