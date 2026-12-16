import { ChangeDetectionStrategy, Component, ElementRef, computed, effect, inject, input, viewChild } from '@angular/core';
import { ApiService } from '../api.service';
import { BytesPipe, DurationPipe, SpeedPipe, formatBytes } from '../format';
import { poll } from '../poll';
import { StoreService } from '../store.service';
import { decodePieces } from './piece-data';

@Component({
  selector: 'app-info-tab',
  imports: [BytesPipe, SpeedPipe, DurationPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    @if (torrent(); as t) {
      <div class="strips">
        <span>Downloaded:</span><canvas #have width="1000" height="1"></canvas><span class="num">{{ (t.progress * 100).toFixed(1) }} %</span>
        <span>Availability:</span><canvas #avail width="1000" height="1"></canvas><span class="num">{{ t.swarm_availability.toFixed(3) }}</span>
      </div>
      <h4>Transfer</h4>
      <dl>
        <dt>Downloaded:</dt><dd>{{ t.downloaded | bytes }}</dd>
        <dt>Uploaded:</dt><dd>{{ t.uploaded | bytes }}</dd>
        <dt>Remaining:</dt><dd>{{ t.size - t.completed | bytes }}</dd>
        <dt>Download Speed:</dt><dd>{{ t.dl_speed_bps | speed: false }}</dd>
        <dt>Upload Speed:</dt><dd>{{ t.ul_speed_bps | speed: false }}</dd>
        <dt>Time Remaining:</dt><dd>{{ t.eta === null ? '' : (t.eta | duration) }}</dd>
        <dt>Seeds:</dt><dd>{{ t.seeds_connected }} connected ({{ t.seeds_swarm }} in swarm)</dd>
        <dt>Peers:</dt><dd>{{ t.peers_connected }} connected ({{ t.peers_swarm }} in swarm)</dd>
        <dt>Share Ratio:</dt><dd>{{ t.ratio.toFixed(3) }}</dd>
        @if (details(); as d) {
          <dt>Wasted:</dt><dd>{{ d.wasted | bytes }} ({{ d.hash_failures }} hash failures)</dd>
          <dt>Piece Selection:</dt><dd>{{ d.selection_strategy }}{{ d.endgame ? ' (endgame)' : '' }}</dd>
        }
      </dl>
      @if (details(); as d) {
        <h4>General</h4>
        <dl class="wide">
          <dt>Save As:</dt><dd>{{ d.save_path }}</dd>
          <dt>Total Size:</dt><dd>{{ d.total_size | bytes }}{{ compression() }}</dd>
          <dt>Pieces:</dt><dd>{{ d.piece_count }} x {{ d.piece_length | bytes }} (have {{ d.pieces_have }})</dd>
          <dt>Created On:</dt><dd>{{ date(d.creation_date) }}{{ d.created_by ? ' by ' + d.created_by : '' }}</dd>
          <dt>Completed On:</dt><dd>{{ date(d.completed_at) }}</dd>
          <dt>Comment:</dt><dd>{{ d.comment }}</dd>
          <dt>Hash:</dt><dd>{{ d.info_hash.toUpperCase() }}</dd>
          <dt>Magnet URI:</dt><dd>{{ d.magnet }}</dd>
        </dl>
      }
    }`,
  styles: `
    :host { display: block; padding: 8px 10px; }
    .strips { display: grid; grid-template-columns: 76px 1fr 46px; gap: 4px 8px; align-items: center; }
    .strips .num { text-align: right; font-variant-numeric: tabular-nums; }
    canvas { width: 100%; height: 15px; border: 1px solid #b9b9b9; image-rendering: pixelated; }
    h4 { margin: 10px 0 4px; padding-bottom: 2px; border-bottom: 1px solid var(--line-soft); font-weight: 600; }
    dl { display: grid; grid-template-columns: repeat(3, 104px minmax(0, 1fr)); gap: 2px 8px; margin: 0; }
    dl.wide { grid-template-columns: 104px minmax(0, 1fr); }
    dt { color: var(--text-soft); }
    dd { margin: 0; user-select: text; overflow-wrap: anywhere; }
  `,
})
export class InfoTabComponent {
  readonly hash = input.required<string>();
  private readonly api = inject(ApiService);
  private readonly store = inject(StoreService);
  readonly details = poll(() => this.hash(), (h) => this.api.details(h));
  private readonly map = poll(() => this.hash(), (h) => this.api.pieces(h));
  readonly torrent = computed(() => this.store.torrents().find((t) => t.info_hash === this.hash()));
  readonly compression = computed(() => {
    const d = this.details();
    return d?.original_size ? `, unpacks to ${formatBytes(d.original_size)} (${(d.original_size / Math.max(1, d.size)).toFixed(1)}:1)` : '';
  });
  private readonly haveCanvas = viewChild<ElementRef<HTMLCanvasElement>>('have');
  private readonly availCanvas = viewChild<ElementRef<HTMLCanvasElement>>('avail');

  constructor() {
    effect(() => {
      const map = this.map(), a = this.haveCanvas()?.nativeElement, b = this.availCanvas()?.nativeElement;
      if (!a || !b) return;
      const pieces = map ? decodePieces(map) : [];
      const top = Math.max(1, ...pieces.map((p) => p.availability));
      paint(a, pieces.map((p) => (p.have ? 1 : 0)), [63, 143, 31]);
      paint(b, pieces.map((p) => p.availability / top), [31, 111, 196]);
    });
  }
  date(s: string | null): string { return s ? new Date(s).toLocaleString() : ''; }
}

/** Draws one value per piece, averaged where there are more pieces than pixels. */
function paint(canvas: HTMLCanvasElement, values: number[], [r, g, b]: number[]): void {
  const ctx = canvas.getContext('2d')!;
  const img = ctx.createImageData(canvas.width, 1);
  for (let x = 0; x < canvas.width; x++) {
    const from = Math.floor((x * values.length) / canvas.width), to = Math.max(from + 1, Math.floor(((x + 1) * values.length) / canvas.width));
    const part = values.slice(from, to);
    const v = part.length ? part.reduce((n, y) => n + y, 0) / part.length : 0;
    img.data.set([255 - (255 - r) * v, 255 - (255 - g) * v, 255 - (255 - b) * v, 255], x * 4);
  }
  ctx.putImageData(img, 0, 0);
}
