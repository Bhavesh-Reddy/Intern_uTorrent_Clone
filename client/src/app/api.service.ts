import { HttpClient, HttpErrorResponse } from '@angular/common/http';
import { Injectable, inject } from '@angular/core';
import { firstValueFrom } from 'rxjs';
import { FolderListing, Job, JobRequest, LogLine, Peer, PieceMap, Settings, SpeedSample, TorrentDetails, TorrentFile, Trackers } from './models';

/**
 * The page served by a client (or by ng serve) uses that client. The copy on Vercel has no client
 * behind it, so it connects to the one on the visitor's own computer. ?client=3002 selects another port.
 */
export const HOSTED = !['localhost', '127.0.0.1'].includes(location.hostname);
export const CLIENT_URL = `http://localhost:${/^\d{1,5}$/.exec(new URLSearchParams(location.search).get('client') ?? '')?.[0] ?? '3001'}`;
export const BASE = `${HOSTED ? CLIENT_URL : ''}/api/v1`;
const SLICE = 16 * 1024 * 1024;

export interface AddRequest { uri?: string; torrent?: string; save_path?: string; hold: boolean; sequential: boolean }

@Injectable({ providedIn: 'root' })
export class ApiService {
  private readonly http = inject(HttpClient);

  private async call<T>(method: string, path: string, body?: unknown): Promise<T> {
    try {
      return await firstValueFrom(this.http.request<T>(method, BASE + path, { body }));
    } catch (e) {
      const r = e as HttpErrorResponse;
      throw Object.assign(new Error(r.error?.error ?? 'The client is not responding'), { status: r.status, body: r.error });
    }
  }

  add(r: AddRequest) { return this.call<{ info_hash: string }>('POST', '/torrents', r); }
  details(hash: string) { return this.call<TorrentDetails>('GET', `/torrents/${hash}`); }
  files(hash: string) { return this.call<TorrentFile[]>('GET', `/torrents/${hash}/files`); }
  peers(hash: string) { return this.call<Peer[]>('GET', `/torrents/${hash}/peers`); }
  trackers(hash: string) { return this.call<Trackers>('GET', `/torrents/${hash}/trackers`); }
  pieces(hash: string) { return this.call<PieceMap>('GET', `/torrents/${hash}/pieces`); }
  update(hash: string, patch: Record<string, unknown>) { return this.call<unknown>('PATCH', `/torrents/${hash}`, patch); }
  prioritise(hash: string, files: number[], priority: number) { return this.call<TorrentFile[]>('PATCH', `/torrents/${hash}/files`, { files, priority }); }
  remove(hash: string, data: boolean) { return this.call<void>('DELETE', `/torrents/${hash}?data=${data}`); }
  torrentFileUrl(hash: string): string { return `${BASE}/torrents/${hash}/metainfo`; }
  contentUrl(hash: string, index: number): string { return `${BASE}/torrents/${hash}/files/${index}/content`; }

  createJob(r: JobRequest) { return this.call<Job>('POST', '/jobs', r); }
  cancelJob(id: string) { return this.call<void>('DELETE', `/jobs/${id}`); }
  settings() { return this.call<Settings>('GET', '/settings'); }
  saveSettings(s: Partial<Settings>) { return this.call<Settings>('PUT', '/settings', s); }
  logs() { return this.call<LogLine[]>('GET', '/logs'); }
  speed() { return this.call<SpeedSample[]>('GET', '/speed'); }
  folder(path: string) { return this.call<FolderListing>('GET', `/fs?path=${encodeURIComponent(path)}`); }

  /**
   * Sends files in 16 MB slices. A slice that fails is retried from the offset the server
   * reports, so a 20 GB upload survives a short interruption.
   */
  async upload(name: string, files: { path: string; file: File }[], signal: AbortSignal, onProgress: (sent: number) => void): Promise<string> {
    const { id } = await this.call<{ id: string }>('POST', '/uploads', { name, files: files.map((f) => ({ path: f.path, size: f.file.size })) });
    let before = 0;
    try {
      for (const [index, { file }] of files.entries()) {
        let offset = 0, failures = 0;
        while (offset < file.size) {
          signal.throwIfAborted();
          try {
            const res = await fetch(`${BASE}/uploads/${id}/files/${index}?offset=${offset}`, { method: 'PUT', body: file.slice(offset, offset + SLICE), signal });
            const body = await res.json();
            if (!res.ok && res.status !== 409) throw new Error(body.error);
            offset = body.received ?? offset;
            failures = res.ok ? 0 : failures + 1;
            if (failures > 5) throw new Error(body.error);
          } catch (e) {
            if (signal.aborted || ++failures > 5) throw e;
            await new Promise((r) => setTimeout(r, 1000 * failures));
            offset = (await this.call<{ files: { received: number }[] }>('GET', `/uploads/${id}`).catch(() => undefined))?.files[index].received ?? offset;
          }
          onProgress(before + offset);
        }
        before += file.size;
      }
    } catch (e) {
      await this.call('DELETE', `/uploads/${id}`).catch(() => undefined);
      throw e;
    }
    return id;
  }
}
