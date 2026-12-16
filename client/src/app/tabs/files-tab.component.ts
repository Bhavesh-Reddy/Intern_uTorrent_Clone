import { ChangeDetectionStrategy, Component, computed, effect, inject, input, linkedSignal, signal } from '@angular/core';
import { ApiService } from '../api.service';
import { BytesPipe } from '../format';
import { TorrentFile } from '../models';
import { poll } from '../poll';
import { ResizableDirective } from '../resizable.directive';
import { StoreService } from '../store.service';

export const PRIORITIES = ["Don't download", 'Low', 'Normal', 'High'];

@Component({
  selector: 'app-files-tab',
  imports: [BytesPipe, ResizableDirective],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (files(); as list) {
      <table class="grid">
        <thead><tr>
          <th resizable style="width: 380px">Name</th><th resizable class="num" style="width: 76px">Size</th><th resizable class="num" style="width: 76px">Unpacked</th>
          <th resizable class="num" style="width: 76px">Done</th><th resizable style="width: 110px">%</th><th resizable class="num" style="width: 72px">First Piece</th>
          <th resizable class="num" style="width: 66px"># Pieces</th><th resizable style="width: 100px">Priority</th><th resizable style="width: 120px">Extracted</th><th></th>
        </tr></thead>
        <tbody>
          @for (f of list; track f.index; let i = $index) {
            <tr [class.selected]="selected().has(f.index)" [class.soft]="f.priority === 0" (mousedown)="select($event, f.index)" (contextmenu)="menu($event, f)">
              <td [title]="f.path">{{ shortPath(f.path) }}</td>
              <td class="num">{{ f.size | bytes }}</td>
              <td class="num">{{ f.original_size | bytes }}</td>
              <td class="num">{{ f.done | bytes }}</td>
              <td><div class="bar" [class.green]="f.done === f.size" [class.grey]="f.priority === 0"><i [style.width.%]="percent(f)"></i><span>{{ percent(f).toFixed(1) }}%</span></div></td>
              <td class="num">{{ f.first_piece }}</td>
              <td class="num">{{ f.pieces }}</td>
              <td>{{ priorities[f.priority] }}</td>
              <td [title]="f.extraction?.error ?? ''">{{ extraction(f) }}</td>
              <td></td>
            </tr>
          }
        </tbody>
      </table>
      @if (list.length === 0) { <div class="empty">The file list arrives with the metadata, as soon as a peer is connected.</div> }
    }`,
})
export class FilesTabComponent {
  readonly hash = input.required<string>();
  private readonly api = inject(ApiService);
  private readonly store = inject(StoreService);
  readonly priorities = PRIORITIES;
  private readonly polled = poll(() => this.hash(), (h) => this.api.files(h));
  readonly files = linkedSignal(() => this.polled());
  readonly selected = signal<ReadonlySet<number>>(new Set());
  private readonly multiple = computed(() => (this.files()?.length ?? 0) > 1);
  private anchor = 0;

  constructor() { effect(() => { this.hash(); this.selected.set(new Set()); }); }

  /** All files share the torrent's folder, so it is left out. */
  shortPath(p: string): string { return this.multiple() ? p.slice(p.indexOf('/') + 1) : p; }
  percent(f: TorrentFile): number { return f.size > 0 ? Math.floor((f.done / f.size) * 1000) / 10 : 100; }

  extraction(f: TorrentFile): string {
    switch (f.extraction?.state) {
      case 'queued': return 'Waiting';
      case 'running': return `${(f.extraction.progress * 100).toFixed(1)}%`;
      case 'done': return 'Yes';
      case 'error': return 'Failed';
      default: return '';
    }
  }

  select(e: MouseEvent, index: number): void {
    if (e.button === 2 && this.selected().has(index)) return;
    if (e.shiftKey) {
      const [a, b] = [this.anchor, index].sort((x, y) => x - y);
      this.selected.set(new Set(Array.from({ length: b - a + 1 }, (_, i) => a + i)));
      return;
    }
    this.anchor = index;
    const next = new Set(e.ctrlKey ? this.selected() : []);
    if (!next.delete(index)) next.add(index);
    this.selected.set(next);
  }

  menu(e: MouseEvent, f: TorrentFile): void {
    const set = (priority: number) => ({
      label: priority === 0 ? "Don't Download" : `${this.priorities[priority]} Priority`, checked: f.priority === priority,
      action: () => void this.store.attempt(async () => this.files.set(await this.api.prioritise(this.hash(), [...this.selected()], priority))),
    });
    this.store.openMenu(e, [
      set(3), set(2), set(1), set(0), null,
      { label: 'Save a Copy...', disabled: f.done !== f.size, action: () => { location.href = this.api.contentUrl(this.hash(), f.index); } },
    ]);
  }
}
