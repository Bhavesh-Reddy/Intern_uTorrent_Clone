import { PieceMap } from '../models';

export interface Piece { index: number; have: boolean; availability: number; received: number; blocks: number }

export function decodePieces(m: PieceMap): Piece[] {
  const have = atob(m.have), availability = atob(m.availability);
  const partial = new Map(m.partial.map((p) => [p.index, p]));
  return Array.from({ length: m.count }, (_, index) => ({
    index, have: (have.charCodeAt(index >> 3) & (0x80 >> (index & 7))) !== 0, availability: availability.charCodeAt(index),
    received: partial.get(index)?.received ?? 0, blocks: partial.get(index)?.blocks ?? 0,
  }));
}
