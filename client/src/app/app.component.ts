import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { DetailsComponent } from './details.component';
import { AddDialogComponent } from './dialogs/add-dialog.component';
import { CreateDialogComponent } from './dialogs/create-dialog.component';
import { PreferencesDialogComponent } from './dialogs/preferences-dialog.component';
import { AboutDialogComponent, AddUrlDialogComponent, LabelDialogComponent, LimitsDialogComponent, MessageDialogComponent, RemoveDialogComponent } from './dialogs/small-dialogs.component';
import { readDroppedFiles } from './dropped-files';
import { BytesPipe, SpeedPipe } from './format';
import { IconComponent } from './icon.component';
import { FILTERS, Filter, Menu, StoreService } from './store.service';
import { TorrentListComponent } from './torrent-list.component';

@Component({
  selector: 'app-root',
  imports: [
    IconComponent, TorrentListComponent, DetailsComponent, BytesPipe, SpeedPipe, AddDialogComponent, AddUrlDialogComponent, CreateDialogComponent,
    PreferencesDialogComponent, AboutDialogComponent, LabelDialogComponent, LimitsDialogComponent, MessageDialogComponent, RemoveDialogComponent,
  ],
  changeDetection: ChangeDetectionStrategy.OnPush,
  templateUrl: './app.component.html',
  styleUrl: './app.component.css',
  host: {
    '(document:keydown.escape)': 'store.menu.set(undefined)',
    '(dragover)': '$event.preventDefault()', '(drop)': 'drop($event)',
  },
})
export class AppComponent {
  readonly store = inject(StoreService);
  readonly sidebarWidth = signal(168);
  readonly detailsHeight = signal(250);
  readonly initialMagnet: string;
  private readonly picker = viewChild.required<ElementRef<HTMLInputElement>>('picker');

  readonly filters: { id: Filter; title: string; icon: string; color?: string }[] = [
    { id: 'all', title: 'Torrents', icon: 'list' },
    { id: 'downloading', title: 'Downloading', icon: 'down', color: 'var(--blue)' },
    { id: 'seeding', title: 'Seeding', icon: 'up', color: 'var(--green)' },
    { id: 'completed', title: 'Completed', icon: 'check', color: 'var(--green)' },
    { id: 'active', title: 'Active', icon: 'active' },
    { id: 'inactive', title: 'Inactive', icon: 'inactive' },
  ];
  readonly counts = computed(() => {
    const all = this.store.torrents();
    return Object.fromEntries(Object.entries(FILTERS).map(([k, test]) => [k, all.filter(test).length]));
  });
  readonly runningJob = computed(() => this.store.jobs().find((j) => j.status === 'running'));

  constructor() {
    // The browser forwards magnet: links here once this page is registered as their handler.
    const url = new URL(location.href);
    this.initialMagnet = url.searchParams.get('magnet') ?? '';
    if (this.initialMagnet) {
      url.searchParams.delete('magnet');
      history.replaceState(null, '', url);
      this.store.dialog.set({ kind: 'add-url' });
    }
  }

  labelCount(l: string): number { return this.store.torrents().filter((t) => t.label === l).length; }

  openFile(): void { this.picker().nativeElement.click(); }
  picked(e: Event): void {
    const input = e.target as HTMLInputElement;
    if (input.files?.[0]) void this.store.addTorrentFile(input.files[0]);
    input.value = '';
  }

  /** A .torrent file opens the Add dialog; anything else is something to share. */
  async drop(e: DragEvent): Promise<void> {
    e.preventDefault();
    if (!e.dataTransfer || this.store.dialog()) return;
    const { name, files } = await readDroppedFiles(e.dataTransfer);
    if (files.length === 1 && files[0].path.toLowerCase().endsWith('.torrent')) return this.store.addTorrentFile(files[0].file);
    if (files.length > 0) this.store.dialog.set({ kind: 'create', files, name });
  }

  menuBar(e: MouseEvent, items: Menu): void {
    const box = (e.currentTarget as HTMLElement).getBoundingClientRect();
    this.store.menu.set({ items, x: box.left, y: box.bottom });
  }
  fileMenu(): Menu {
    const s = this.store;
    return [
      { label: 'Add Torrent...', action: () => this.openFile() },
      { label: 'Add Torrent from URL...', action: () => s.dialog.set({ kind: 'add-url' }) },
      null,
      { label: 'Create New Torrent...', action: () => s.dialog.set({ kind: 'create' }) },
    ];
  }
  optionsMenu(): Menu {
    const all = this.store.torrents().map((t) => t.info_hash);
    return [
      { label: 'Preferences...', action: () => this.store.dialog.set({ kind: 'preferences' }) },
      { label: 'Open Magnet Links with This Client', action: () => navigator.registerProtocolHandler('magnet', `${location.origin}/?magnet=%s`) },
      null,
      { label: 'Start All Torrents', disabled: !all.length, action: () => this.store.act('start', all) },
      { label: 'Pause All Torrents', disabled: !all.length, action: () => this.store.act('pause', all) },
      { label: 'Stop All Torrents', disabled: !all.length, action: () => this.store.act('stop', all) },
    ];
  }
  helpMenu(): Menu { return [{ label: 'About', action: () => this.store.dialog.set({ kind: 'about' }) }]; }

  remove(): void { this.store.dialog.set({ kind: 'remove', hashes: [...this.store.selection()] }); }

  drag(e: PointerEvent, what: 'sidebar' | 'details'): void {
    const el = e.currentTarget as HTMLElement;
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent): void => {
      if (what === 'sidebar') this.sidebarWidth.set(Math.min(400, Math.max(100, m.clientX)));
      else this.detailsHeight.set(Math.min(innerHeight - 200, Math.max(80, innerHeight - 23 - m.clientY)));
    };
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', () => el.removeEventListener('pointermove', move), { once: true });
  }

  /** Keeps the menu inside the window. */
  menuLeft(x: number): number { return Math.min(x, innerWidth - 250); }
  menuTop(y: number, items: Menu): number { return Math.max(0, Math.min(y, innerHeight - 8 - items.reduce((h, i) => h + (i ? 22 : 7), 4))); }
}
