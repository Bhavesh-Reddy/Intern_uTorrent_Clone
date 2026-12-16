import { Directive, ElementRef, inject } from '@angular/core';

/** Lets a table column be resized by dragging the right edge of its header. */
@Directive({
  selector: 'th[resizable]',
  host: { '(pointerdown)': 'down($event)', '(pointermove)': 'move($event)', '(pointerup)': 'up($event)', '(click)': 'click($event)' },
})
export class ResizableDirective {
  private readonly th = inject<ElementRef<HTMLTableCellElement>>(ElementRef).nativeElement;
  private start?: { x: number; width: number };
  private dragged = false;

  private onEdge(e: PointerEvent): boolean { return this.th.getBoundingClientRect().right - e.clientX < 6; }

  down(e: PointerEvent): void {
    this.dragged = false;
    if (!this.onEdge(e)) return;
    this.start = { x: e.clientX, width: this.th.offsetWidth };
    this.th.setPointerCapture(e.pointerId);
  }
  move(e: PointerEvent): void {
    this.th.style.cursor = this.start || this.onEdge(e) ? 'col-resize' : '';
    if (!this.start) return;
    this.dragged = true;
    this.th.style.width = `${Math.max(28, this.start.width + e.clientX - this.start.x)}px`;
  }
  up(e: PointerEvent): void { if (this.start) this.th.releasePointerCapture(e.pointerId); this.start = undefined; }
  /** The click that ends a resize must not sort the column. */
  click(e: Event): void { if (this.dragged) { e.stopImmediatePropagation(); this.dragged = false; } }
}
