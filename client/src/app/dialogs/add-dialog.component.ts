import { ChangeDetectionStrategy, Component, computed, effect, inject, signal, untracked } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { BytesPipe } from '../format';
import { TorrentDetails, TorrentFile } from '../models';
import { StoreService } from '../store.service';
import { FolderPickerComponent } from './folder-picker.component';
import { WindowComponent } from './window.component';

/** Shown for a held torrent. For a magnet link the file list appears once a peer has sent the metadata. */
@Component({
  selector: 'app-add-dialog',
  imports: [WindowComponent, FormsModule, BytesPipe, FolderPickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-window title="Add New Torrent" [width]="760" (closed)="cancel()">
      <div class="cols">
        <div class="side">
          <fieldset>
            <legend>Save In</legend>
            <div class="path"><input type="text" aria-label="Save In" [(ngModel)]="path"><button class="btn small" aria-label="Choose folder" (click)="picking.set(true)">...</button></div>
          </fieldset>
          <fieldset>
            <legend>Torrent Options</legend>
            <label><input type="checkbox" [(ngModel)]="start">Start torrent</label>
            <label><input type="checkbox" [(ngModel)]="sequential">Download in sequential order</label>
          </fieldset>
          <fieldset>
            <legend>Information</legend>
            <dl>
              <dt>Name:</dt><dd>{{ torrent()?.name }}</dd>
              @if (details()?.comment) { <dt>Comment:</dt><dd>{{ details()?.comment }}</dd> }
              <dt>Size:</dt><dd>@if (details()) { {{ chosenSize() | bytes }} (disk space: {{ store.stats()?.disk_free | bytes }}) }</dd>
              @if (chosenUnpacked()) { <dt>Unpacked:</dt><dd>{{ chosenUnpacked() | bytes }}</dd> }
              @if (date()) { <dt>Date:</dt><dd>{{ date() }}</dd> }
            </dl>
          </fieldset>
        </div>
        <fieldset class="contents">
          <legend>Torrent Contents</legend>
          <div class="pick">
            <button class="btn" [disabled]="!files()" (click)="all(true)">Select All</button>
            <button class="btn" [disabled]="!files()" (click)="all(false)">Select None</button>
            <span class="soft">@if (files(); as f) { {{ chosen().size }} of {{ f.length }} files }</span>
          </div>
          <div class="list">
            @if (files(); as list) {
              <table class="grid">
                <thead><tr><th>Name</th><th class="num" style="width: 76px">Size</th><th class="num" style="width: 80px">Unpacked</th></tr></thead>
                <tbody>
                  @for (f of list; track f.index) {
                    <tr>
                      <td [title]="f.path"><label><input type="checkbox" [checked]="chosen().has(f.index)" (change)="toggle(f.index)">{{ shortPath(f.path) }}</label></td>
                      <td class="num">{{ f.size | bytes }}</td><td class="num">{{ f.original_size | bytes }}</td>
                    </tr>
                  }
                </tbody>
              </table>
            } @else {
              <div class="empty">{{ torrent()?.error ?? 'Downloading metadata from peers...' }}<br>{{ peersText() }}</div>
            }
          </div>
        </fieldset>
      </div>
      @if (error()) { <p class="error">{{ error() }}</p> }
      <div class="buttons">
        <button class="btn default" [disabled]="!files() || chosen().size === 0 || busy()" (click)="ok()">OK</button>
        <button class="btn" [disabled]="busy()" (click)="cancel()">Cancel</button>
      </div>
    </app-window>
    @if (picking()) { <app-folder-picker [start]="path()" (picked)="path.set($event); picking.set(false)" (closed)="picking.set(false)"/> }`,
  styles: `
    .cols { display: grid; grid-template-columns: 290px minmax(0, 1fr); gap: 10px; }
    .side { display: flex; flex-direction: column; gap: 8px; }
    .side label { display: block; margin-top: 4px; }
    .path { display: flex; gap: 4px; } .path input { flex: 1; min-width: 0; }
    .btn.small { min-width: 28px; padding: 0; }
    dl { display: grid; grid-template-columns: 62px minmax(0, 1fr); gap: 3px 4px; margin: 0; } dd { margin: 0; overflow-wrap: anywhere; }
    .contents { display: flex; flex-direction: column; }
    .pick { display: flex; align-items: center; gap: 6px; margin-bottom: 6px; }
    .list { height: 290px; background: var(--surface); border: 1px solid #9a9a9a; overflow: auto; }
    p { margin: 8px 0 0; }
    .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `,
})
export class AddDialogComponent {
  readonly store = inject(StoreService);
  private readonly api = inject(ApiService);
  private readonly hash = (this.store.dialog() as { hash: string }).hash;
  readonly torrent = computed(() => this.store.torrents().find((t) => t.info_hash === this.hash));
  readonly details = signal<TorrentDetails | undefined>(undefined);
  readonly files = signal<TorrentFile[] | undefined>(undefined);
  readonly chosen = signal<ReadonlySet<number>>(new Set());
  readonly path = signal('');
  readonly start = signal(true);
  readonly sequential = signal(false);
  readonly picking = signal(false);
  readonly busy = signal(false);
  readonly error = signal('');

  readonly chosenSize = computed(() => this.sum((f) => f.size));
  readonly chosenUnpacked = computed(() => (this.files()?.some((f) => f.original_size !== null) ? this.sum((f) => f.original_size ?? f.size) : 0));
  private readonly ready = computed(() => this.torrent()?.state === 'AWAITING_SELECTION');

  constructor() {
    void this.store.attempt(async () => { this.path.set((await this.api.details(this.hash)).save_path); });
    effect(() => { if (this.ready()) untracked(() => void this.load()); });
  }

  private async load(): Promise<void> {
    if (this.files()) return;
    await this.store.attempt(async () => {
      const [details, files] = await Promise.all([this.api.details(this.hash), this.api.files(this.hash)]);
      this.details.set(details);
      this.files.set(files);
      this.chosen.set(new Set(files.filter((f) => f.priority > 0).map((f) => f.index)));
    });
  }

  private sum(f: (x: TorrentFile) => number): number {
    return (this.files() ?? []).filter((x) => this.chosen().has(x.index)).reduce((n, x) => n + f(x), 0);
  }
  shortPath(p: string): string { return (this.files()?.length ?? 0) > 1 ? p.slice(p.indexOf('/') + 1) : p; }
  date(): string { const d = this.details()?.creation_date; return d ? new Date(d).toLocaleString() : ''; }
  peersText(): string {
    const t = this.torrent();
    return t ? `${t.seeds_connected + t.peers_connected} connected, ${t.seeds_swarm + t.peers_swarm} known to the tracker` : '';
  }
  all(on: boolean): void { this.chosen.set(new Set(on ? this.files()!.map((f) => f.index) : [])); }
  toggle(i: number): void {
    const n = new Set(this.chosen());
    if (!n.delete(i)) n.add(i);
    this.chosen.set(n);
  }

  async ok(): Promise<void> {
    this.busy.set(true);
    try {
      const skipped = this.files()!.filter((f) => !this.chosen().has(f.index)).map((f) => f.index);
      await this.api.update(this.hash, { save_path: this.path(), sequential: this.sequential() });
      await this.api.prioritise(this.hash, [...this.chosen()], 2);
      await this.api.prioritise(this.hash, skipped, 0);
      await this.api.update(this.hash, { action: 'start' });
      if (!this.start()) await this.api.update(this.hash, { action: 'stop' });
      this.store.selection.set(new Set([this.hash]));
      this.store.dialog.set(undefined);
    } catch (e) { this.error.set((e as Error).message); this.busy.set(false); }
  }

  /** Cancelling withdraws the torrent; nothing has been downloaded yet. */
  cancel(): void {
    if (this.picking() || this.busy()) return;
    this.store.dialog.set(undefined);
    void this.store.attempt(() => this.api.remove(this.hash, false));
  }
}
