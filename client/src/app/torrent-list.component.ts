import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { ApiService, CLIENT_URL, HOSTED } from './api.service';
import { BytesPipe, DurationPipe, SpeedPipe, statusText } from './format';
import { IconComponent } from './icon.component';
import { Torrent } from './models';
import { ResizableDirective } from './resizable.directive';
import { Menu, StoreService } from './store.service';

interface Column { id: string; title: string; width: number; align?: 'num' | 'mid'; value: (t: Torrent) => string | number }

const COLUMNS: Column[] = [
  { id: 'number', title: '#', width: 38, align: 'num', value: (t) => t.added_at },
  { id: 'name', title: 'Name', width: 250, value: (t) => t.name.toLowerCase() },
  { id: 'size', title: 'Size', width: 72, align: 'num', value: (t) => t.size },
  { id: 'original', title: 'Unpacked', width: 72, align: 'num', value: (t) => t.original_size ?? 0 },
  { id: 'status', title: 'Status', width: 168, value: (t) => t.progress },
  { id: 'down', title: 'Down Speed', width: 86, align: 'num', value: (t) => t.dl_speed_bps },
  { id: 'up', title: 'Up Speed', width: 80, align: 'num', value: (t) => t.ul_speed_bps },
  { id: 'eta', title: 'ETA', width: 64, align: 'num', value: (t) => t.eta ?? Infinity },
  { id: 'seeds', title: 'Seeds', width: 54, align: 'mid', value: (t) => t.seeds_connected },
  { id: 'peers', title: 'Peers', width: 54, align: 'mid', value: (t) => t.peers_connected },
  { id: 'ratio', title: 'Ratio', width: 48, align: 'num', value: (t) => t.ratio },
  { id: 'avail', title: 'Avail.', width: 48, align: 'num', value: (t) => t.swarm_availability },
  { id: 'label', title: 'Label', width: 76, value: (t) => t.label },
  { id: 'added', title: 'Added', width: 126, value: (t) => t.added_at },
];

@Component({
  selector: 'app-torrent-list',
  imports: [IconComponent, BytesPipe, SpeedPipe, DurationPipe, ResizableDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="scroll" tabindex="0" (keydown)="onKey($event)" (click)="store.selection.set(empty)" (contextmenu)="$event.preventDefault()">
      <table class="grid" (click)="$event.stopPropagation()">
        <thead><tr>
          @for (c of columns; track c.id) {
            <th resizable class="sortable" [class]="c.align ?? ''" [style.width.px]="c.width" (click)="sortBy(c.id)"
                [attr.aria-sort]="sort().id === c.id ? (sort().down ? 'descending' : 'ascending') : null">{{ c.title }}@if (sort().id === c.id) {<span class="arrow">{{ sort().down ? '▾' : '▴' }}</span>}</th>
          }
          <th></th>
        </tr></thead>
        <tbody>
          @for (t of rows(); track t.info_hash; let i = $index) {
            <tr [class.selected]="store.selection().has(t.info_hash)" (mousedown)="select($event, t, i)" (dblclick)="open(t)" (contextmenu)="contextMenu($event, t)">
              <td class="num">{{ order().get(t.info_hash) }}</td>
              <td [title]="t.name"><span class="name"><app-icon [name]="icon(t).name" [solid]="icon(t).solid" [style.color]="icon(t).color"/>{{ t.name }}</span></td>
              <td class="num">{{ t.size | bytes: true }}</td>
              <td class="num">{{ t.original_size | bytes }}</td>
              <td><div class="bar" [class]="tone(t)" [title]="t.error ?? ''"><i [style.width.%]="fill(t) * 100"></i><span>{{ status(t) }}</span></div></td>
              <td class="num">{{ t.dl_speed_bps | speed }}</td>
              <td class="num">{{ t.ul_speed_bps | speed }}</td>
              <td class="num">{{ t.eta === null ? (t.state === 'DOWNLOADING' ? '∞' : '') : (t.eta | duration) }}</td>
              <td class="mid">{{ t.seeds_connected }} ({{ t.seeds_swarm }})</td>
              <td class="mid">{{ t.peers_connected }} ({{ t.peers_swarm }})</td>
              <td class="num">{{ t.ratio.toFixed(2) }}</td>
              <td class="num">{{ t.swarm_availability.toFixed(2) }}</td>
              <td>{{ t.label }}</td>
              <td>{{ date(t.added_at) }}</td>
              <td></td>
            </tr>
          }
        </tbody>
      </table>
      @if (rows().length === 0) {
        <div class="empty">{{ emptyText() }}</div>
      }
    </div>`,
  styles: `
    :host { display: block; min-height: 0; background: var(--surface); }
    .scroll { height: 100%; overflow: auto; outline: none; }
    .name { display: flex; align-items: center; gap: 5px; }
    .arrow { margin-left: 4px; font-size: 10px; color: var(--text-soft); }
  `,
})
export class TorrentListComponent {
  readonly store = inject(StoreService);
  private readonly api = inject(ApiService);
  readonly columns = COLUMNS;
  readonly empty: ReadonlySet<string> = new Set();
  readonly sort = signal({ id: 'number', down: false });
  readonly status = statusText;
  private anchor = 0;

  readonly emptyText = computed(() => {
    if (!this.store.stats()) return HOSTED ? `No client found at ${CLIENT_URL}. Start it on this computer, and allow this page to access the local network if the browser asks.` : 'Connecting...';
    return this.store.torrents().length ? 'No torrents match this view.' : 'No torrents. Use File > Create New Torrent to share a file, or File > Add Torrent from URL to download one.';
  });
  readonly order = computed(() => new Map(this.store.torrents().map((t, i) => [t.info_hash, i + 1])));
  readonly rows = computed(() => {
    const { id, down } = this.sort();
    const { value } = COLUMNS.find((c) => c.id === id)!;
    return [...this.store.visible()].sort((a, b) => {
      const x = value(a), y = value(b);
      return (x < y ? -1 : x > y ? 1 : 0) * (down ? -1 : 1);
    });
  });

  sortBy(id: string): void { this.sort.update((s) => ({ id, down: s.id === id && !s.down })); }

  fill(t: Torrent): number { return t.extract_progress ?? t.check_progress ?? t.progress; }

  tone(t: Torrent): string {
    if (t.state === 'ERROR') return 'red';
    if (t.state === 'PAUSED' || t.state === 'STOPPED' || t.state === 'CHECKING') return 'grey';
    return t.state === 'SEEDING' || t.state === 'FINISHED' ? 'green' : '';
  }

  icon(t: Torrent): { name: string; solid: boolean; color: string } {
    switch (t.state) {
      case 'SEEDING': return { name: 'up', solid: false, color: 'var(--green)' };
      case 'FINISHED': return { name: 'check', solid: false, color: 'var(--green)' };
      case 'PAUSED': return { name: 'pause', solid: false, color: '#7a7a7a' };
      case 'STOPPED': return { name: 'stop', solid: true, color: '#8c8c8c' };
      case 'CHECKING': return { name: 'refresh', solid: false, color: '#7a7a7a' };
      case 'ERROR': return { name: 'error', solid: false, color: 'var(--red)' };
      default: return { name: 'down', solid: false, color: 'var(--blue)' };
    }
  }

  date(s: string): string { return new Date(s).toLocaleString([], { dateStyle: 'short', timeStyle: 'short' }); }

  select(e: MouseEvent, t: Torrent, index: number): void {
    const current = this.store.selection();
    if (e.button === 2 && current.has(t.info_hash)) return; // a right click keeps a multiple selection
    if (e.shiftKey) {
      const [a, b] = [this.anchor, index].sort((x, y) => x - y);
      this.store.selection.set(new Set(this.rows().slice(a, b + 1).map((r) => r.info_hash)));
      return;
    }
    this.anchor = index;
    if (!e.ctrlKey) { this.store.selection.set(new Set([t.info_hash])); return; }
    const next = new Set(current);
    if (!next.delete(t.info_hash)) next.add(t.info_hash);
    this.store.selection.set(next);
  }

  onKey(e: KeyboardEvent): void {
    const rows = this.rows();
    const current = this.store.current();
    if (e.key === 'a' && e.ctrlKey) this.store.selection.set(new Set(rows.map((r) => r.info_hash)));
    else if (e.key === 'Delete' && current) this.store.dialog.set({ kind: 'remove', hashes: [...this.store.selection()] });
    else if (e.key === 'Enter' && current) this.open(current);
    else if ((e.key === 'ArrowDown' || e.key === 'ArrowUp') && rows.length) {
      const at = rows.findIndex((r) => r.info_hash === current?.info_hash);
      this.anchor = Math.min(rows.length - 1, Math.max(0, at + (e.key === 'ArrowDown' ? 1 : -1)));
      this.store.selection.set(new Set([rows[this.anchor].info_hash]));
    } else return;
    e.preventDefault();
  }

  /** Double click: finish adding it, or toggle between started and stopped. */
  open(t: Torrent): void {
    if (t.state === 'AWAITING_SELECTION' || t.state === 'RESOLVING_METADATA') this.store.dialog.set({ kind: 'add', hash: t.info_hash });
    else this.store.act(['STOPPED', 'PAUSED', 'FINISHED', 'ERROR'].includes(t.state) ? 'start' : 'stop', [t.info_hash]);
  }

  contextMenu(e: MouseEvent, t: Torrent): void {
    const s = this.store, hashes = [...s.selection()], one = hashes.length === 1;
    const waiting = t.state === 'AWAITING_SELECTION' || t.state === 'RESOLVING_METADATA';
    const items: Menu = [
      ...(waiting && one ? [{ label: 'Select Files...', bold: true, action: () => s.dialog.set({ kind: 'add', hash: t.info_hash }) }, null] : []),
      { label: 'Start', action: () => s.act('start') },
      { label: 'Pause', action: () => s.act('pause') },
      { label: 'Stop', action: () => s.act('stop') },
      null,
      { label: 'Copy Magnet URI', disabled: !one, action: () => void s.attempt(async () => s.copy((await this.api.details(t.info_hash)).magnet)) },
      { label: 'Save .torrent File', disabled: !one || t.total_size === 0, action: () => { location.href = this.api.torrentFileUrl(t.info_hash); } },
      null,
      { label: 'Extract Compressed Files', disabled: t.original_size === null, action: () => s.act('extract') },
      { label: 'Download in Sequential Order', checked: t.sequential, action: () => void s.attempt(() => Promise.all(hashes.map((h) => this.api.update(h, { sequential: !t.sequential })))) },
      { label: 'Speed Limits...', action: () => s.dialog.set({ kind: 'limits', hashes }) },
      { label: 'Label...', action: () => s.dialog.set({ kind: 'label', hashes }) },
      null,
      { label: 'Force Re-Check', disabled: t.total_size === 0, action: () => s.act('recheck') },
      { label: 'Update Tracker', action: () => s.act('announce') },
      null,
      { label: 'Remove...', action: () => s.dialog.set({ kind: 'remove', hashes }) },
    ];
    s.openMenu(e, items);
  }
}
