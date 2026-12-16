import { ChangeDetectionStrategy, Component, ElementRef, afterNextRender, inject, input, output, signal } from '@angular/core';
import { IconComponent } from '../icon.component';

/** Frame shared by all dialogs: title bar, dragging, Escape to close. */
@Component({
  selector: 'app-window',
  imports: [IconComponent],
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="back"></div>
    <div class="window" role="dialog" aria-modal="true" [attr.aria-label]="title()" [style.width.px]="width()" [style.translate]="offset().x + 'px ' + offset().y + 'px'">
      <header (pointerdown)="drag($event)">{{ title() }}<button aria-label="Close" (pointerdown)="$event.stopPropagation()" (click)="closed.emit()"><app-icon name="close"/></button></header>
      <div class="content"><ng-content/></div>
    </div>`,
  styles: `
    :host { position: fixed; inset: 0; z-index: 20; display: grid; place-items: center; }
    .back { position: absolute; inset: 0; background: rgb(0 0 0 / 12%); }
    .window { position: relative; max-width: calc(100vw - 16px); max-height: calc(100vh - 16px); display: flex; flex-direction: column; background: var(--window); border: 1px solid #7f7f7f; box-shadow: 0 4px 14px rgb(0 0 0 / 28%); }
    header { display: flex; flex: none; align-items: center; justify-content: space-between; height: 29px; padding-left: 10px; background: var(--surface); touch-action: none; }
    header button { display: grid; place-items: center; width: 40px; height: 29px; border: 0; background: none; }
    header button:hover { background: #d13438; color: #fff; }
    .content { padding: 12px; overflow: auto; }
  `,
  host: { '(document:keydown.escape)': 'closed.emit()' },
})
export class WindowComponent {
  readonly title = input.required<string>();
  readonly width = input(420);
  readonly closed = output<void>();
  readonly offset = signal({ x: 0, y: 0 });

  constructor() {
    const host = inject<ElementRef<HTMLElement>>(ElementRef).nativeElement;
    afterNextRender(() => host.querySelector<HTMLElement>('.content input[type=text], .content input[type=number], .content textarea, .content .default')?.focus());
  }

  drag(e: PointerEvent): void {
    const el = e.currentTarget as HTMLElement, from = this.offset();
    el.setPointerCapture(e.pointerId);
    const move = (m: PointerEvent): void => this.offset.set({ x: from.x + m.clientX - e.clientX, y: from.y + m.clientY - e.clientY });
    el.addEventListener('pointermove', move);
    el.addEventListener('lostpointercapture', () => el.removeEventListener('pointermove', move), { once: true });
  }
}
