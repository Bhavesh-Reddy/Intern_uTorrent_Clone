import type { Bitfield } from './bitfield.js';

export interface SelectionContext {
  have: Bitfield;
  remote: Bitfield;
  /** How many connected peers hold each piece. */
  availability: Uint16Array;
  /** 0 = skip, 1 = low, 2 = normal, 3 = high. */
  priority: Uint8Array;
  inFlight(piece: number): boolean;
}

/** Strategy interface: new policies plug in without touching the piece manager or peers. */
export interface IPieceSelectionStrategy {
  readonly name: string;
  selectPiece(ctx: SelectionContext): number | undefined;
}

const eligible = (c: SelectionContext, i: number): boolean =>
  c.priority[i] > 0 && !c.have.has(i) && c.remote.has(i) && !c.inFlight(i);

/**
 * Rarest-first keeps every piece replicated in the swarm. The first few pieces are
 * random instead: a new peer needs something to trade quickly, and rare pieces are slow.
 */
export class RarestFirstStrategy implements IPieceSelectionStrategy {
  readonly name = 'rarest-first';
  constructor(private readonly randomFirst = 4) {}

  selectPiece(c: SelectionContext): number | undefined {
    const ignoreRarity = c.have.count < this.randomFirst;
    let best: number | undefined;
    let bestPriority = 0, bestAvailability = Infinity, ties = 0;
    for (let i = 0; i < c.have.size; i++) {
      if (!eligible(c, i)) continue;
      const p = c.priority[i];
      const a = ignoreRarity ? 0 : c.availability[i];
      if (p > bestPriority || (p === bestPriority && a < bestAvailability)) {
        best = i; bestPriority = p; bestAvailability = a; ties = 1;
      } else if (p === bestPriority && a === bestAvailability && Math.random() * ++ties < 1) {
        best = i; // reservoir sampling: each tied piece is equally likely
      }
    }
    return best;
  }
}

/** In-order download, for watching or reading a file while it arrives. */
export class SequentialStrategy implements IPieceSelectionStrategy {
  readonly name = 'sequential';
  selectPiece(c: SelectionContext): number | undefined {
    let best: number | undefined;
    for (let i = 0; i < c.have.size; i++) {
      if (eligible(c, i) && (best === undefined || c.priority[i] > c.priority[best])) best = i;
    }
    return best;
  }
}
