import { availableParallelism } from 'node:os';
import { Worker } from 'node:worker_threads';
import type { Task } from './worker.js';

interface Pending { task: Task; resolve: (b: Buffer) => void; reject: (e: Error) => void }

/** Fixed set of threads for work that would stall the event loop: deflate, inflate, hashing. */
export class WorkerPool {
  private readonly idle: Worker[] = [];
  private readonly workers: Worker[] = [];
  private readonly queue: Pending[] = [];
  private readonly running = new Map<number, Pending>();
  private nextId = 1;

  constructor(readonly size = Math.max(1, Math.floor(availableParallelism() / 2))) {}

  run(task: Task): Promise<Buffer> {
    return new Promise((resolve, reject) => {
      this.queue.push({ task, resolve, reject });
      this.dispatch();
    });
  }

  /**
   * Runs tasks concurrently while handing results over strictly in order. At most two
   * tasks per thread are outstanding, which bounds memory no matter how large the file is.
   */
  async ordered(count: number, make: (i: number) => Task, consume: (result: Buffer, i: number) => unknown, signal?: AbortSignal): Promise<void> {
    const window: Promise<Buffer>[] = [];
    let next = 0;
    try {
      for (let i = 0; i < count; i++) {
        while (next < count && window.length < this.size * 2) {
          const task = this.run(make(next++));
          task.catch(() => undefined); // may fail before its turn; the await below reports it
          window.push(task);
        }
        signal?.throwIfAborted();
        const result = await window[0];
        window.shift();
        await consume(result, i);
      }
    } finally {
      // After a failure the remaining tasks still hold files open; let them finish.
      await Promise.allSettled(window);
    }
  }

  async close(): Promise<void> { await Promise.all(this.workers.map((w) => w.terminate())); }

  private dispatch(): void {
    while (this.queue.length > 0) {
      const worker = this.idle.pop() ?? (this.workers.length < this.size ? this.spawn() : undefined);
      if (!worker) return;
      const job = this.queue.shift()!;
      const id = this.nextId++;
      this.running.set(id, job);
      worker.ref();
      worker.postMessage({ id, task: job.task });
    }
  }

  private spawn(): Worker {
    const w = new Worker(new URL('./worker.js', import.meta.url));
    this.workers.push(w);
    w.on('message', (m: { id: number; bytes?: Uint8Array; error?: string }) => {
      const job = this.running.get(m.id)!;
      this.running.delete(m.id);
      this.idle.push(w);
      w.unref();
      if (m.error !== undefined) job.reject(new Error(m.error));
      else job.resolve(m.bytes ? Buffer.from(m.bytes.buffer, m.bytes.byteOffset, m.bytes.byteLength) : Buffer.alloc(0));
      this.dispatch();
    });
    return w;
  }
}
