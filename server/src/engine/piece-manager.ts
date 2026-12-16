import { Bitfield } from './bitfield.js';
import type { IPieceSelectionStrategy } from './selection.js';
import { BLOCK } from './wire.js';

export interface BlockRequest { piece: number; begin: number; length: number }

/** What the piece manager needs to know about a peer. */
export interface BlockSource { readonly bitfield?: Bitfield; parole: boolean }

export interface PartialPiece<P> {
  index: number;
  data: Buffer;
  received: Uint8Array;
  receivedCount: number;
  /** Blocks nobody has been asked for yet, last one first. */
  free: number[];
  /** Outstanding requests per block. More than one holder only happens in endgame. */
  holders: Map<number, Set<P>>;
  contributors: Set<P>;
  /** Set while a suspected peer must supply the whole piece alone. */
  exclusive?: P;
  verifying: boolean;
  startedAt: number;
}

/** Decides which 16 KB block to request next and collects blocks until a piece is whole. */
export class PieceManager<P extends BlockSource> {
  readonly availability: Uint16Array;
  readonly priority: Uint8Array;
  readonly partial = new Map<number, PartialPiece<P>>();
  private wantedMissing = 0;

  constructor(
    readonly have: Bitfield,
    private readonly pieceSize: (i: number) => number,
    public strategy: IPieceSelectionStrategy,
  ) {
    this.availability = new Uint16Array(have.size);
    this.priority = new Uint8Array(have.size).fill(2);
    this.recount();
  }

  setPriorities(next: Uint8Array): void {
    this.priority.set(next);
    for (const p of this.partial.values()) if (!p.verifying && next[p.index] === 0) this.partial.delete(p.index);
    this.recount();
  }

  recount(): void {
    this.wantedMissing = 0;
    for (let i = 0; i < this.have.size; i++) if (this.priority[i] > 0 && !this.have.has(i)) this.wantedMissing++;
  }

  get complete(): boolean { return this.wantedMissing === 0; }
  /** Every piece still needed is already under way. */
  get endgame(): boolean { return this.wantedMissing > 0 && this.partial.size >= this.wantedMissing; }

  isInteresting(remote: Bitfield | undefined): boolean {
    if (!remote) return false;
    for (let i = 0; i < this.have.size; i++) if (this.priority[i] > 0 && !this.have.has(i) && remote.has(i)) return true;
    return false;
  }

  addPeer(b: Bitfield): void { for (let i = 0; i < b.size; i++) if (b.has(i)) this.availability[i]++; }
  removePeer(b: Bitfield): void { for (let i = 0; i < b.size; i++) if (b.has(i) && this.availability[i] > 0) this.availability[i]--; }

  nextBlock(peer: P): BlockRequest | undefined {
    const remote = peer.bitfield;
    if (!remote) return undefined;

    // 1. Finish pieces already started, so they can be verified and shared.
    let best: PartialPiece<P> | undefined;
    for (const p of this.partial.values()) {
      if (p.free.length === 0 || p.verifying || !remote.has(p.index)) continue;
      if (peer.parole ? p.exclusive !== peer : p.exclusive !== undefined) continue;
      if (!best || this.priority[p.index] > this.priority[best.index]) best = p;
    }
    // 2. Otherwise start the piece the strategy prefers.
    if (!best) {
      const index = this.strategy.selectPiece({
        have: this.have, remote, availability: this.availability, priority: this.priority,
        inFlight: (i) => this.partial.has(i),
      });
      if (index !== undefined) best = this.start(index, peer.parole ? peer : undefined);
    }
    if (best) {
      const block = best.free.pop()!;
      best.holders.set(block, new Set([peer]));
      return this.request(best, block);
    }
    // 3. Endgame: ask for blocks other peers are still sitting on.
    if (!this.endgame || peer.parole) return undefined;
    for (const p of this.partial.values()) {
      if (p.verifying || p.exclusive || !remote.has(p.index)) continue;
      for (const [block, holders] of p.holders) {
        if (holders.has(peer) || holders.size >= 3) continue;
        holders.add(peer);
        return this.request(p, block);
      }
    }
    return undefined;
  }

  /** Stores a block. `cancel` lists peers whose duplicate request is now pointless. */
  receive(peer: P, r: BlockRequest, data: Buffer): { accepted: boolean; cancel: P[]; completed?: PartialPiece<P> } {
    const p = this.partial.get(r.piece);
    const block = r.begin / BLOCK;
    if (!p || p.verifying || p.received[block]) return { accepted: false, cancel: [] };
    data.copy(p.data, r.begin);
    p.received[block] = 1;
    p.receivedCount++;
    p.contributors.add(peer);
    const cancel = [...(p.holders.get(block) ?? [])].filter((h) => h !== peer);
    p.holders.delete(block);
    const free = p.free.indexOf(block);
    if (free >= 0) p.free.splice(free, 1);
    if (p.receivedCount < p.received.length) return { accepted: true, cancel };
    p.verifying = true;
    return { accepted: true, cancel, completed: p };
  }

  /** Gives back requests a peer will no longer answer (choke, timeout, disconnect). */
  release(peer: P, requests: Iterable<BlockRequest>): void {
    for (const r of requests) {
      const p = this.partial.get(r.piece);
      const block = r.begin / BLOCK;
      const holders = p?.holders.get(block);
      if (!p || !holders?.delete(peer)) continue;
      if (holders.size === 0) { p.holders.delete(block); p.free.push(block); }
    }
  }

  /** A peer left for good: a piece reserved for it becomes available to everyone. */
  forget(peer: P): void { for (const p of this.partial.values()) if (p.exclusive === peer) p.exclusive = undefined; }

  verified(index: number): void {
    this.partial.delete(index);
    if (this.have.set(index) && this.priority[index] > 0) this.wantedMissing--;
  }

  rejected(index: number): void { this.partial.delete(index); }

  private start(index: number, exclusive?: P): PartialPiece<P> {
    const size = this.pieceSize(index);
    const blocks = Math.ceil(size / BLOCK);
    const p: PartialPiece<P> = {
      index, exclusive, data: Buffer.allocUnsafeSlow(size), received: new Uint8Array(blocks), receivedCount: 0,
      free: Array.from({ length: blocks }, (_, i) => blocks - 1 - i),
      holders: new Map(), contributors: new Set(), verifying: false, startedAt: Date.now(),
    };
    this.partial.set(index, p);
    return p;
  }

  private request(p: PartialPiece<P>, block: number): BlockRequest {
    const begin = block * BLOCK;
    return { piece: p.index, begin, length: Math.min(BLOCK, p.data.length - begin) };
  }
}
