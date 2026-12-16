import { ChangeDetectionStrategy, Component, OnInit, inject, input, output, signal } from '@angular/core';
import { ApiService } from '../api.service';
import { BytesPipe } from '../format';
import { IconComponent } from '../icon.component';
import { FolderListing } from '../models';
import { WindowComponent } from './window.component';

/** Browses the disks of the computer the client runs on. */
@Component({
  selector: 'app-folder-picker',
  imports: [WindowComponent, IconComponent, BytesPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <app-window [title]="files() ? 'Select File or Folder' : 'Select Folder'" [width]="520" (closed)="closed.emit()">
      <div class="where"><button class="btn" [disabled]="!listing() || listing()!.parent === null" (click)="open(listing()!.parent!)">Up</button><input type="text" aria-label="Folder" [value]="listing()?.path ?? ''" (keydown.enter)="open($any($event.target).value)"></div>
      <div class="list">
        @for (e of listing()?.entries; track e.path) {
          @if (e.folder || files()) {
            <button [class.selected]="selected() === e.path" (click)="selected.set(e.path)" (dblclick)="e.folder ? open(e.path) : picked.emit(e.path)">
              <app-icon [name]="e.folder ? 'folder' : 'file'"/><span>{{ e.name }}</span><small>{{ e.folder ? '' : (e.size | bytes) }}</small>
            </button>
          }
        }
      </div>
      @if (error()) { <p class="error">{{ error() }}</p> }
      <div class="buttons"><button class="btn default" [disabled]="!selected() && !listing()?.path" (click)="picked.emit(selected() || listing()!.path)">Select</button><button class="btn" (click)="closed.emit()">Cancel</button></div>
    </app-window>`,
  styles: `
    .where { display: flex; gap: 6px; margin-bottom: 6px; } .where input { flex: 1; } .where .btn { min-width: 44px; }
    .list { height: 300px; background: var(--surface); border: 1px solid #9a9a9a; overflow: auto; }
    .list button { display: flex; align-items: center; gap: 6px; width: 100%; height: 21px; padding: 0 6px; border: 0; background: none; text-align: left; }
    .list button:hover { background: var(--hover); } .list button.selected { background: var(--select); }
    .list span { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; } small { font-size: inherit; }
    p { margin: 6px 0 0; }
    .buttons { display: flex; justify-content: flex-end; gap: 8px; margin-top: 12px; }
  `,
})
export class FolderPickerComponent implements OnInit {
  readonly start = input('');
  /** Also list files, and allow one to be chosen. */
  readonly files = input(false);
  readonly picked = output<string>();
  readonly closed = output<void>();
  private readonly api = inject(ApiService);
  readonly listing = signal<FolderListing | undefined>(undefined);
  readonly selected = signal('');
  readonly error = signal('');

  async ngOnInit(): Promise<void> {
    await this.open(this.start());
    if (!this.listing()) await this.open('');
  }
  async open(path: string): Promise<void> {
    try {
      this.listing.set(await this.api.folder(path));
      this.selected.set('');
      this.error.set('');
    } catch (e) { this.error.set((e as Error).message); }
  }
}
