import { Injectable, computed, inject, signal } from '@angular/core';
import { ApiService, BASE } from './api.service';
import { Job, Snapshot, Stats, Torrent } from './models';

export type Filter = 'all' | 'downloading' | 'seeding' | 'completed' | 'active' | 'inactive' | `label:${string}`;

export type Dialog =
  | { kind: 'add-url' }
  | { kind: 'add'; hash: string }
  | { kind: 'create'; files?: { path: string; file: File }[]; name?: string }
  | { kind: 'remove'; hashes: string[] }
  | { kind: 'limits'; hashes: string[] }
  | { kind: 'label'; hashes: string[] }
  | { kind: 'preferences' }
  | { kind: 'about' };

export interface MenuItem { label: string; action?: () => void; disabled?: boolean; checked?: boolean; bold?: boolean }
/** null draws a separator. */
export type Menu = (MenuItem | null)[];

const isActive = (t: Torrent): boolean => t.dl_speed_bps + t.ul_speed_bps > 0;
const isComplete = (t: Torrent): boolean => t.size > 0 && t.completed >= t.size;

export const FILTERS: Record<string, (t: Torrent) => boolean> = {
  all: () => true,
  downloading: (t) => !isComplete(t),
  seeding: (t) => t.state === 'SEEDING',
  completed: isComplete,
  active: isActive,
  inactive: (t) => !isActive(t),
};

/** Shared state: the live snapshot from the server plus selection, filter and open dialog. */
@Injectable({ providedIn: 'root' })
export class StoreService {
  private readonly api = inject(ApiService);

  readonly connected = signal(false);
  readonly node = signal('');
  readonly torrents = signal<Torrent[]>([]);
  readonly jobs = signal<Job[]>([]);
  readonly stats = signal<Stats | undefined>(undefined);
  readonly filter = signal<Filter>('all');
  readonly search = signal('');
  readonly selection = signal<ReadonlySet<string>>(new Set());
  readonly dialog = signal<Dialog | undefined>(undefined);
  readonly menu = signal<{ items: Menu; x: number; y: number } | undefined>(undefined);
  readonly notice = signal<string | undefined>(undefined);

  readonly visible = computed(() => {
    const f = this.filter(), words = this.search().toLowerCase().split(/\s+/).filter(Boolean);
    const test = f.startsWith('label:') ? (t: Torrent): boolean => t.label === f.slice(6) : FILTERS[f];
    return this.torrents().filter((t) => test(t) && words.every((w) => t.name.toLowerCase().includes(w)));
  });
  readonly labels = computed(() => [...new Set(this.torrents().map((t) => t.label).filter(Boolean))].sort());
  readonly selected = computed(() => this.torrents().filter((t) => this.selection().has(t.info_hash)));
  /** The torrent shown in the lower pane. */
  readonly current = computed(() => this.selected()[0]);

  constructor() { this.connect(); }

  private connect(): void {
    const stream = new EventSource(`${BASE}/stream`);
    stream.onmessage = (m: MessageEvent<string>) => {
      const s = JSON.parse(m.data) as Snapshot;
      this.connected.set(true);
      this.node.set(s.node);
      this.torrents.set(s.torrents);
      this.jobs.set(s.jobs);
      this.stats.set(s.stats);
    };
    stream.onerror = () => {
      this.connected.set(false);
      // EventSource reconnects by itself after a lost connection, but gives up after an error response.
      if (stream.readyState === EventSource.CLOSED) setTimeout(() => this.connect(), 5000);
    };
  }

  /** Runs an API call and shows its error, if any, in a message box. */
  async attempt(work: () => Promise<unknown>): Promise<void> {
    try { await work(); } catch (e) { this.notice.set((e as Error).message); }
  }

  act(action: string, hashes = [...this.selection()]): void {
    void this.attempt(() => Promise.all(hashes.map((h) => this.api.update(h, { action }))));
  }

  async addTorrentFile(file: File): Promise<void> {
    const bytes = new Uint8Array(await file.arrayBuffer());
    let text = '';
    for (let i = 0; i < bytes.length; i += 0x8000) text += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
    await this.attempt(async () => {
      const { info_hash } = await this.api.add({ torrent: btoa(text), hold: true, sequential: false });
      this.dialog.set({ kind: 'add', hash: info_hash });
    });
  }

  openMenu(e: MouseEvent, items: Menu): void {
    e.preventDefault();
    e.stopPropagation();
    this.menu.set({ items, x: e.clientX, y: e.clientY });
  }

  async copy(text: string): Promise<void> {
    await navigator.clipboard.writeText(text).catch(() => this.notice.set('The browser did not allow access to the clipboard'));
  }
}
