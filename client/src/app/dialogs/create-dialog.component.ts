import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { Picked, readInputFiles } from '../dropped-files';
import { formatBytes, formatDuration } from '../format';
import { Job } from '../models';
import { StoreService } from '../store.service';
import { FolderPickerComponent } from './folder-picker.component';
import { WindowComponent } from './window.component';

@Component({
  selector: 'app-create-dialog',
  imports: [WindowComponent, FormsModule, FolderPickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-window title="Create New Torrent" [width]="540" (closed)="close()">
      <fieldset [disabled]="working()">
        <legend>Select Source</legend>
        <input type="text" aria-label="Source" placeholder="Path of a file or folder on this computer" [readOnly]="!!picked()" [ngModel]="sourceText()" (ngModelChange)="path.set($event)">
        <div class="line">
          <button class="btn" (click)="picking.set(true)">Browse...</button>
          <button class="btn" (click)="one.click()">Upload Files...</button>
          <button class="btn" (click)="folder.click()">Upload Folder...</button>
          @if (picked()) { <button class="btn" (click)="picked.set(undefined)">Clear</button> }
        </div>
        <span class="soft">Browse reads the file where it is. Upload sends a copy through the browser first.</span>
        <input #one type="file" multiple hidden (change)="take($event)"><input #folder type="file" webkitdirectory hidden (change)="take($event)">
      </fieldset>
      <fieldset [disabled]="working()">
        <legend>Compression</legend>
        <div class="line">
          <label><input type="checkbox" [(ngModel)]="compress">Compress each file before sharing</label>
          <label class="right">Level: <select [(ngModel)]="level" [disabled]="!compress()">@for (l of levels; track l) { <option [ngValue]="l">{{ l }}{{ l === 1 ? ' (fastest)' : l === 6 ? ' (normal)' : l === 9 ? ' (smallest)' : '' }}</option> }</select></label>
        </div>
      </fieldset>
      <fieldset [disabled]="working()">
        <legend>Torrent Properties</legend>
        <div class="field"><label for="trackers">Trackers:</label><textarea id="trackers" rows="3" [(ngModel)]="trackers"></textarea></div>
        <div class="field"><label for="comment">Comment:</label><input id="comment" type="text" [(ngModel)]="comment"></div>
        <div class="field">
          <label for="piece">Piece Size:</label>
          <span class="line">
            <select id="piece" [(ngModel)]="pieceLength"><option [ngValue]="0">(auto detect)</option>@for (p of pieceSizes; track p.value) { <option [ngValue]="p.value">{{ p.text }}</option> }</select>
            <label><input type="checkbox" [(ngModel)]="private">Private torrent (no DHT or peer exchange)</label>
          </span>
        </div>
      </fieldset>
      @if (progress(); as p) {
        <div class="progress">
          <div class="bar" [class.green]="job()?.status === 'done'"><i [style.width.%]="p.value * 100"></i><span>{{ (p.value * 100).toFixed(1) }}%</span></div>
          <div>{{ p.text }}</div>
        </div>
      }
      @if (error()) { <p class="error">{{ error() }}</p> }
      <div class="buttons">
        @if (job()?.status === 'done') {
          <button class="btn" (click)="copyMagnet()">{{ copied() ? 'Copied' : 'Copy Magnet URI' }}</button>
          <button class="btn" (click)="reset()">Create Another</button>
          <button class="btn default" (click)="close()">Close</button>
        } @else if (working()) {
          <button class="btn" (click)="stop()">Stop</button>
          @if (!uploading()) { <button class="btn default" (click)="close()">Hide</button> }
        } @else {
          <button class="btn default" [disabled]="!path().trim() && !picked()" (click)="create()">Create</button>
          <button class="btn" (click)="close()">Close</button>
        }
      </div>
    </app-window>
    @if (picking()) { <app-folder-picker [files]="true" [start]="path()" (picked)="choose($event)" (closed)="picking.set(false)"/> }`,
  styles: `
    fieldset { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
    .line { display: flex; align-items: center; gap: 6px; } .right { margin-left: auto; }
    .field { display: grid; grid-template-columns: 72px minmax(0, 1fr); align-items: start; } .field > label { line-height: 23px; } .field .line { gap: 16px; }
    .progress { margin: 10px 0 0; line-height: 20px; font-variant-numeric: tabular-nums; } .progress .bar { height: 18px; } .progress .bar span { line-height: 16px; }
    p { margin: 8px 0 0; }
    .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `,
})
export class CreateDialogComponent {
  readonly store = inject(StoreService);
  private readonly api = inject(ApiService);
  readonly levels = [1, 2, 3, 4, 5, 6, 7, 8, 9];
  readonly pieceSizes = Array.from({ length: 11 }, (_, i) => ({ value: 16384 * 2 ** i, text: i < 6 ? `${16 * 2 ** i} kB` : `${2 ** (i - 6)} MB` }));

  readonly path = signal('');
  readonly picked = signal<Picked | undefined>(undefined);
  readonly compress = signal(true);
  readonly level = signal(6);
  readonly trackers = signal('');
  readonly comment = signal('');
  readonly pieceLength = signal(0);
  readonly private = signal(false);
  readonly picking = signal(false);
  readonly error = signal('');
  readonly copied = signal(false);
  private readonly sent = signal<{ bytes: number; total: number; since: number } | undefined>(undefined);
  private readonly last = signal<Job | undefined>(undefined);
  private upload?: AbortController;

  /** The live state while the server lists the job, its last known state afterwards. */
  readonly job = computed(() => this.store.jobs().find((j) => j.id === this.last()?.id) ?? this.last());
  readonly uploading = computed(() => this.sent() !== undefined);
  readonly working = computed(() => this.uploading() || this.job()?.status === 'running');
  readonly sourceText = computed(() => {
    const p = this.picked();
    if (!p) return this.path();
    return `${p.name} (${p.files.length === 1 ? '' : `${p.files.length} files, `}${formatBytes(p.files.reduce((n, f) => n + f.file.size, 0))})`;
  });

  readonly progress = computed(() => {
    const s = this.sent(), j = this.job();
    if (s) {
      const speed = s.bytes / Math.max(1, (Date.now() - s.since) / 1000);
      const left = speed > 0 ? `, ${formatDuration((s.total - s.bytes) / speed)} left` : '';
      return { value: s.total ? s.bytes / s.total : 0, text: `Uploading: ${formatBytes(s.bytes)} of ${formatBytes(s.total)}, ${formatBytes(speed)}/s${left}` };
    }
    if (!j || j.status === 'failed' || j.status === 'cancelled') return undefined;
    if (j.status === 'done') {
      const ratio = (j.original_bytes / Math.max(1, j.output_bytes)).toFixed(1);
      return { value: 1, text: j.compressed ? `Seeding. ${formatBytes(j.original_bytes)} compressed to ${formatBytes(j.output_bytes)} (${ratio}:1) in ${formatDuration(j.compress_ms / 1000)}.` : 'Seeding.' };
    }
    const value = j.total ? j.done / j.total : 0;
    if (j.stage === 'hashing') return { value, text: `Hashing pieces: ${formatBytes(j.done)} of ${formatBytes(j.total)}` };
    const ratio = j.output_bytes ? ` (${(j.done / j.output_bytes).toFixed(1)}:1)` : '';
    return { value, text: `Compressing ${j.current_file}: ${formatBytes(j.done)} to ${formatBytes(j.output_bytes)}${ratio}, ${formatBytes(j.done / Math.max(0.1, j.compress_ms / 1000))}/s` };
  });

  constructor() {
    const d = this.store.dialog();
    if (d?.kind === 'create' && d.files) this.picked.set({ name: d.name!, files: d.files });
    // Opened from the status bar while a job runs: show that job.
    const running = this.store.jobs().find((j) => j.status === 'running');
    if (running && !this.picked()) void this.follow(running);
    void this.store.attempt(async () => {
      const s = await this.api.settings();
      this.trackers.set(s.default_trackers.join('\n'));
      this.level.set(s.compression_level);
    });
  }

  choose(path: string): void { this.picked.set(undefined); this.path.set(path); this.picking.set(false); }
  take(e: Event): void {
    const input = e.target as HTMLInputElement;
    if (input.files?.length) this.picked.set(readInputFiles(input.files));
    input.value = '';
  }
  reset(): void { this.last.set(undefined); this.picked.set(undefined); this.path.set(''); this.copied.set(false); }

  async create(): Promise<void> {
    this.error.set('');
    this.last.set(undefined);
    const options = {
      compress: this.compress(), level: this.level(), comment: this.comment(), private: this.private(), piece_length: this.pieceLength(),
      trackers: this.trackers().split(/\s+/).filter(Boolean),
    };
    const p = this.picked(), upload = this.upload = new AbortController();
    try {
      let upload_id: string | undefined;
      if (p) {
        const total = p.files.reduce((n, f) => n + f.file.size, 0), since = Date.now();
        this.sent.set({ bytes: 0, total, since });
        upload_id = await this.api.upload(p.name, p.files, upload.signal, (bytes) => this.sent.set({ bytes, total, since }));
      }
      void this.follow(await this.api.createJob({ ...options, ...(upload_id ? { upload_id } : { source: this.path().trim() }) }));
    } catch (e) {
      if (!upload.signal.aborted) this.error.set((e as Error).message);
    } finally { this.sent.set(undefined); }
  }

  /** Copies the job's state from the live list until it ends, because the server drops finished jobs. */
  private async follow(job: Job): Promise<void> {
    this.last.set(job);
    while (this.last()?.id === job.id && this.last()!.status === 'running') {
      await new Promise((r) => setTimeout(r, 300));
      const now = this.store.jobs().find((j) => j.id === job.id);
      if (now && this.last()?.id === job.id) this.last.set(now);
    }
    if (this.last()?.status === 'failed') this.error.set(this.last()!.error ?? 'The torrent could not be created');
  }

  stop(): void {
    this.upload?.abort();
    const j = this.job();
    if (j?.status === 'running') void this.store.attempt(() => this.api.cancelJob(j.id));
  }

  async copyMagnet(): Promise<void> {
    await this.store.attempt(async () => {
      await this.store.copy((await this.api.details(this.job()!.info_hash!)).magnet);
      this.copied.set(true);
    });
  }

  close(): void {
    if (this.picking() || this.uploading()) return; // closing would abort the upload; Stop does that explicitly
    const hash = this.job()?.info_hash;
    if (hash) this.store.selection.set(new Set([hash]));
    this.last.set(undefined);
    this.store.dialog.set(undefined);
  }
}
