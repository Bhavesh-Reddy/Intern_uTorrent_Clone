import { ChangeDetectionStrategy, Component, computed, inject, input } from '@angular/core';
import { ApiService } from '../api.service';
import { poll } from '../poll';
import { Piece, decodePieces } from './piece-data';

@Component({
  selector: 'app-pieces-tab',
  changeDetection: ChangeDetectionStrategy.OnPush,
  template: `
    <div class="legend">
      <span><i class="have"></i>Verified ({{ counts().have }})</span>
      <span><i class="active"></i>In progress ({{ counts().active }})</span>
      <span><i></i>Available from peers ({{ counts().available }})</span>
      <span><i class="none"></i>Not available ({{ counts().none }})</span>
    </div>
    <div class="map">
      @for (p of pieces(); track p.index) { <i [class]="kind(p)" [title]="hint(p)"></i> }
    </div>`,
  styles: `
    :host { display: block; padding: 8px 10px; }
    .legend { display: flex; gap: 16px; margin-bottom: 8px; }
    .legend span { display: flex; align-items: center; gap: 5px; }
    .map { display: flex; flex-wrap: wrap; gap: 1px; }
    i { width: 10px; height: 10px; border: 1px solid #9dbfe0; background: #e4effa; }
    i.have { background: #6aad45; border-color: #4d8a2c; }
    i.active { background: #f0b429; border-color: #b9820c; }
    i.none { background: #fff; border-color: #cfcfcf; }
  `,
})
export class PiecesTabComponent {
  readonly hash = input.required<string>();
  private readonly api = inject(ApiService);
  private readonly map = poll(() => this.hash(), (h) => this.api.pieces(h));
  readonly pieces = computed(() => { const m = this.map(); return m ? decodePieces(m) : []; });
  readonly counts = computed(() => {
    const c = { have: 0, active: 0, available: 0, none: 0 };
    for (const p of this.pieces()) c[(this.kind(p) || 'available') as keyof typeof c]++;
    return c;
  });
  kind(p: Piece): string { return p.have ? 'have' : p.blocks > 0 ? 'active' : p.availability > 0 ? '' : 'none'; }
  hint(p: Piece): string {
    return `Piece ${p.index}: ${p.have ? 'verified' : p.blocks > 0 ? `${p.received} of ${p.blocks} blocks` : 'missing'}, held by ${p.availability} peer${p.availability === 1 ? '' : 's'}`;
  }
}
