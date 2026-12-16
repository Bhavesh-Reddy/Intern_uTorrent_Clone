import { ChangeDetectionStrategy, Component, inject, signal } from '@angular/core';
import { FormsModule } from '@angular/forms';
import { ApiService } from '../api.service';
import { StoreService } from '../store.service';
import { FolderPickerComponent } from './folder-picker.component';
import { WindowComponent } from './window.component';

@Component({
  selector: 'app-preferences-dialog',
  imports: [WindowComponent, FormsModule, FolderPickerComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-window title="Preferences" [width]="500" (closed)="close()">
      @if (form(); as f) {
        <form (ngSubmit)="save()">
          <fieldset>
            <legend>Location of Downloaded Files</legend>
            <div class="row"><input type="text" name="dir" aria-label="Download folder" [(ngModel)]="f.dir"><button class="btn small" type="button" aria-label="Choose folder" (click)="picking.set(true)">...</button></div>
            <label><input type="checkbox" name="extract" [(ngModel)]="f.extract">Extract compressed files when they finish downloading</label>
          </fieldset>
          <fieldset>
            <legend>Bandwidth</legend>
            <div class="row"><label for="dl">Maximum download rate (kB/s, 0: unlimited)</label><input id="dl" name="dl" type="number" min="0" [(ngModel)]="f.down"></div>
            <div class="row"><label for="ul">Maximum upload rate (kB/s, 0: unlimited)</label><input id="ul" name="ul" type="number" min="0" [(ngModel)]="f.up"></div>
            <div class="row"><label for="peers">Maximum number of connected peers per torrent</label><input id="peers" name="peers" type="number" min="1" max="500" [(ngModel)]="f.peers"></div>
            <div class="row"><label for="slots">Number of upload slots per torrent</label><input id="slots" name="slots" type="number" min="2" max="100" [(ngModel)]="f.slots"></div>
          </fieldset>
          <fieldset>
            <legend>Compression</legend>
            <div class="row"><label for="level">Default level (1: fastest, 9: smallest)</label><input id="level" name="level" type="number" min="1" max="9" [(ngModel)]="f.level"></div>
          </fieldset>
          <p class="soft">Listening port: {{ store.stats()?.listen_port }} (set with PEER_PORT)</p>
          @if (error()) { <p class="error">{{ error() }}</p> }
          <div class="buttons"><button class="btn default">OK</button><button class="btn" type="button" (click)="close()">Cancel</button></div>
        </form>
      }
    </app-window>
    @if (picking()) { <app-folder-picker [start]="form()!.dir" (picked)="pick($event)" (closed)="picking.set(false)"/> }`,
  styles: `
    fieldset { margin-bottom: 8px; }
    .row { display: flex; align-items: center; gap: 4px; margin: 4px 0; } .row label { flex: 1; } .row input[type=text] { flex: 1; } .row input[type=number] { width: 84px; }
    .btn.small { min-width: 28px; padding: 0; }
    p { margin: 6px 2px; }
    .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `,
})
export class PreferencesDialogComponent {
  readonly store = inject(StoreService);
  private readonly api = inject(ApiService);
  readonly form = signal<{ dir: string; extract: boolean; down: number; up: number; peers: number; slots: number; level: number } | undefined>(undefined);
  readonly picking = signal(false);
  readonly error = signal('');

  constructor() {
    void this.store.attempt(async () => {
      const s = await this.api.settings();
      this.form.set({
        dir: s.download_dir, extract: s.auto_extract, down: Math.round(s.dl_limit_bps / 1024), up: Math.round(s.ul_limit_bps / 1024),
        peers: s.max_peers, slots: s.upload_slots, level: s.compression_level,
      });
    });
  }
  pick(dir: string): void { this.form.update((f) => ({ ...f!, dir })); this.picking.set(false); }
  /** Escape first closes the folder picker on top. */
  close(): void { if (!this.picking()) this.store.dialog.set(undefined); }

  async save(): Promise<void> {
    const f = this.form()!;
    try {
      await this.api.saveSettings({
        download_dir: f.dir, auto_extract: f.extract, dl_limit_bps: Math.round((f.down || 0) * 1024), ul_limit_bps: Math.round((f.up || 0) * 1024),
        max_peers: f.peers, upload_slots: f.slots, compression_level: f.level,
      });
      this.store.dialog.set(undefined);
    } catch (e) { this.error.set((e as Error).message); }
  }
}
