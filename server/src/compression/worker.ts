import { createHash } from 'node:crypto';
import { closeSync, openSync, readSync, writeSync } from 'node:fs';
import { parentPort } from 'node:worker_threads';
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib';
import { encodeHeader, HEADER, TRAILER } from './format.js';

export interface Segment { path: string; offset: number; length: number }
export type Task =
  | { kind: 'deflate'; source: Segment; level: number }
  | { kind: 'inflate'; source: Segment; original: number; target: string; targetOffset: number }
  | { kind: 'sha1'; segments: Segment[] };

function readExact(segments: Segment[]): Buffer {
  const out = Buffer.allocUnsafeSlow(segments.reduce((n, s) => n + s.length, 0));
  let at = 0;
  for (const s of segments) {
    if (s.length === 0) continue;
    const fd = openSync(s.path, 'r');
    try {
      let done = 0;
      while (done < s.length) {
        const n = readSync(fd, out, at + done, s.length - done, s.offset + done);
        if (n === 0) throw new Error(`${s.path} is shorter than expected`);
        done += n;
      }
    } finally { closeSync(fd); }
    at += s.length;
  }
  return out;
}

function run(task: Task): Buffer | undefined {
  switch (task.kind) {
    case 'deflate': {
      const input = readExact([task.source]);
      const body = deflateRawSync(input, { level: task.level });
      const trailer = Buffer.alloc(TRAILER);
      trailer.writeUInt32LE(crc32(input), 0);
      trailer.writeUInt32LE(input.length, 4);
      const total = HEADER + body.length + TRAILER;
      const out = Buffer.allocUnsafeSlow(total);
      encodeHeader(total, input.length).copy(out, 0);
      body.copy(out, HEADER);
      trailer.copy(out, HEADER + body.length);
      return out;
    }
    case 'inflate': {
      const member = readExact([task.source]);
      const body = member.subarray(HEADER, member.length - TRAILER);
      const out = inflateRawSync(body, { maxOutputLength: Math.max(1, task.original) });
      if (out.length !== task.original || crc32(out) !== member.readUInt32LE(member.length - TRAILER)) {
        throw new Error('compressed chunk failed its CRC check');
      }
      const fd = openSync(task.target, 'r+');
      try {
        let done = 0;
        while (done < out.length) done += writeSync(fd, out, done, out.length - done, task.targetOffset + done);
      } finally { closeSync(fd); }
      return undefined;
    }
    case 'sha1':
      return createHash('sha1').update(readExact(task.segments)).digest();
  }
}

parentPort!.on('message', ({ id, task }: { id: number; task: Task }) => {
  try {
    const result = run(task);
    // Copy small digests out of the shared Buffer pool; large results are moved, not copied.
    const bytes = result && (result.byteLength === result.buffer.byteLength ? new Uint8Array(result.buffer as ArrayBuffer) : Uint8Array.from(result));
    parentPort!.postMessage({ id, bytes }, bytes ? [bytes.buffer as ArrayBuffer] : []);
  } catch (e) {
    parentPort!.postMessage({ id, error: (e as Error).message });
  }
});
