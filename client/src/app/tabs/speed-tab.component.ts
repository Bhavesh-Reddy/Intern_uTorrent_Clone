import { ChangeDetectionStrategy, Component, ElementRef, computed, inject, signal, viewChild } from '@angular/core';
import { ApiService } from '../api.service';
import { SpeedPipe, formatBytes } from '../format';
import { SpeedSample } from '../models';
import { poll } from '../poll';

const W = 1000, H = 200, WINDOW = 10 * 60_000;

@Component({
  selector: 'app-speed-tab',
  imports: [SpeedPipe],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="legend"><span><i class="down"></i>Download</span><span><i class="up"></i>Upload</span><span class="soft">Last 10 minutes</span></div>
    <div class="plot">
      <div class="axis">@for (t of ticks(); track $index) { <span [style.bottom.%]="t.at * 100">{{ t.label }}</span> }</div>
      <div #area class="area" (pointermove)="hover($event)" (pointerleave)="cursor.set(undefined)">
        <svg [attr.viewBox]="'0 0 ${W} ${H}'" preserveAspectRatio="none">
          @for (t of ticks(); track $index) { <line x1="0" x2="${W}" [attr.y1]="${H} * (1 - t.at)" [attr.y2]="${H} * (1 - t.at)" class="rule"/> }
          <polyline class="up" [attr.points]="line('up')"/>
          <polyline class="down" [attr.points]="line('down')"/>
        </svg>
        @if (cursor(); as c) {
          <div class="cross" [style.left.%]="c.x * 100"></div>
          <div class="tip" [style.left.%]="c.x * 100" [class.left]="c.x > 0.75">
            {{ time(c.sample.at) }}<br><i class="down"></i>{{ c.sample.down | speed: false }}<br><i class="up"></i>{{ c.sample.up | speed: false }}
          </div>
        }
      </div>
      <div class="times"><span>-10 min</span><span>-5 min</span><span>now</span></div>
    </div>`,
  styles: `
    :host { display: flex; flex-direction: column; height: 100%; padding: 8px 12px; }
    .legend { display: flex; gap: 16px; margin-bottom: 8px; }
    .legend span { display: flex; align-items: center; }
    i { display: inline-block; width: 14px; height: 2px; margin-right: 6px; vertical-align: 4px; }
    i.down { background: var(--green); } i.up { background: var(--blue); }
    .plot { position: relative; flex: 1; min-height: 60px; display: grid; grid-template: minmax(0, 1fr) 18px / 72px 1fr; }
    .axis { position: relative; }
    .axis span { position: absolute; right: 8px; transform: translateY(50%); color: var(--text-soft); font-size: 11px; }
    .area { position: relative; border: solid var(--line); border-width: 0 0 1px 1px; }
    svg { position: absolute; width: 100%; height: 100%; overflow: visible; }
    .rule { stroke: var(--line-soft); vector-effect: non-scaling-stroke; }
    polyline { fill: none; stroke-width: 2; vector-effect: non-scaling-stroke; stroke-linejoin: round; }
    polyline.down { stroke: var(--green); } polyline.up { stroke: var(--blue); }
    .times { grid-column: 2; display: flex; justify-content: space-between; color: var(--text-soft); font-size: 11px; line-height: 18px; }
    .cross { position: absolute; top: 0; bottom: 0; width: 1px; background: #8a8a8a; }
    .tip { position: absolute; top: 4px; margin-left: 8px; padding: 3px 8px; background: #fffff0; border: 1px solid #8a8a8a; white-space: nowrap; pointer-events: none; font-variant-numeric: tabular-nums; }
    .tip.left { transform: translateX(-100%); margin-left: -8px; }
  `,
})
export class SpeedTabComponent {
  private readonly api = inject(ApiService);
  private readonly area = viewChild.required<ElementRef<HTMLElement>>('area');
  readonly samples = poll(() => 'all', () => this.api.speed(), 5000);
  readonly cursor = signal<{ x: number; sample: SpeedSample } | undefined>(undefined);
  /** Time at the right edge; moves only when new samples arrive. */
  private readonly end = computed(() => { this.samples(); return Date.now(); });

  private readonly top = computed(() => {
    const max = Math.max(100 * 1024, ...(this.samples() ?? []).filter((s) => this.x(s) >= 0).flatMap((s) => [s.down, s.up]));
    const unit = 1024 ** Math.floor(Math.log(max) / Math.log(1024));
    const step = [1, 2, 4, 8, 20, 40, 80, 200, 400, 800, 1024].find((s) => s * unit * 4 >= max * 1.02) ?? 1024;
    return step * unit * 4;
  });
  readonly ticks = computed(() => [0, 0.25, 0.5, 0.75, 1].map((at) => ({ at, label: at === 0 ? '0' : `${formatBytes(this.top() * at)}/s` })));

  private x(s: SpeedSample): number { return 1 - (this.end() - Date.parse(s.at)) / WINDOW; }
  line(k: 'down' | 'up'): string {
    return (this.samples() ?? []).filter((s) => this.x(s) >= 0).map((s) => `${(this.x(s) * W).toFixed(1)},${(H * (1 - s[k] / this.top())).toFixed(1)}`).join(' ');
  }
  hover(e: PointerEvent): void {
    const box = this.area().nativeElement.getBoundingClientRect();
    const at = (e.clientX - box.left) / box.width;
    const near = (this.samples() ?? []).filter((s) => this.x(s) >= 0).sort((a, b) => Math.abs(this.x(a) - at) - Math.abs(this.x(b) - at))[0];
    this.cursor.set(near && { x: this.x(near), sample: near });
  }
  time(s: string): string { return new Date(s).toLocaleTimeString(); }
}
