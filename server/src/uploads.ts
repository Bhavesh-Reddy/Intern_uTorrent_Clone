import { randomUUID } from 'node:crypto';
import { mkdir, open, rm } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { Readable } from 'node:stream';
import { ensureSpace } from './compression/codec.js';
import { UserError } from './errors.js';
import { safeSegment } from './torrent/metainfo.js';

interface Upload { id: string; name: string; files: { path: string; size: number; received: number; busy: boolean }[] }

/** Receives browser uploads as consecutive slices, so a broken connection resumes instead of restarting. */
export class UploadStore {
  private readonly uploads = new Map<string, Upload>();
  constructor(private readonly dir: string) {}

  async begin(name: string, files: { path: string; size: number }[]): Promise<Upload> {
    if (files.length === 0 || files.length > 10_000) throw new UserError('Choose between 1 and 10000 files');
    const id = randomUUID();
    const root = safeSegment(name);
    const folder = files.length > 1 || files[0].path.includes('/');
    const base = join(this.dir, id, root);
    let total = 0;
    const entries = files.map((f) => {
      total += f.size;
      return { path: folder ? join(base, ...f.path.split('/').map(safeSegment)) : base, size: f.size, received: 0, busy: false };
    });
    if (new Set(entries.map((e) => e.path.toLowerCase())).size !== entries.length) throw new UserError('Two files have the same name');
    await ensureSpace(this.dir, total).catch((e: Error) => { throw new UserError(e.message, 507); });
    for (const e of entries) {
      await mkdir(dirname(e.path), { recursive: true });
      await (await open(e.path, 'w')).close();
    }
    const upload = { id, name: root, files: entries };
    this.uploads.set(id, upload);
    return upload;
  }

  get(id: string): Upload {
    const u = this.uploads.get(id);
    if (!u) throw new UserError('No such upload', 404);
    return u;
  }

  /** Writes one slice. The offset must match what has arrived, otherwise the client is told where to continue. */
  async write(id: string, index: number, offset: number, body: Readable): Promise<number> {
    const f = this.get(id).files[index];
    if (!f) throw new UserError('No such file in this upload', 404);
    if (f.busy || offset !== f.received) throw new UserError('Unexpected offset', 409, { received: f.received });
    f.busy = true;
    try {
      const fh = await open(f.path, 'r+');
      try {
        for await (const chunk of body as AsyncIterable<Buffer>) {
          if (f.received + chunk.length > f.size) throw new UserError('More data than announced');
          await fh.write(chunk, 0, chunk.length, f.received);
          f.received += chunk.length;
        }
      } finally { await fh.close(); }
    } finally { f.busy = false; }
    return f.received;
  }

  /** Hands a finished upload over to a job and returns its location. */
  finish(id: string): string {
    const u = this.get(id);
    if (u.files.some((f) => f.received !== f.size)) throw new UserError('The upload is not complete', 409);
    this.uploads.delete(id);
    return join(this.dir, id, u.name);
  }

  async abort(id: string): Promise<void> {
    this.get(id);
    this.uploads.delete(id);
    await rm(join(this.dir, id), { recursive: true, force: true, maxRetries: 5 });
  }
}
