export interface Chokeable {
  peerInterested: boolean;
  amChoking: boolean;
  snubbed: boolean;
  connectedAt: number;
  readonly downSpeed: number;
  readonly upSpeed: number;
  setChoking(choke: boolean): void;
}

/**
 * Tit-for-tat. Every 10 s the best (slots - 1) interested peers are unchoked: while
 * leeching, those who send us the most; while seeding, those we send to the fastest.
 * The last slot is the optimistic unchoke, rotated every 30 s so newcomers get a chance.
 */
export class Choker<P extends Chokeable> {
  private round = 0;
  private optimistic?: P;

  constructor(public slots = 4) {}

  run(peers: P[], seeding: boolean): void {
    const speed = (p: P): number => (seeding ? p.upSpeed : p.downSpeed);
    const ranked = peers.filter((p) => p.peerInterested && (seeding || !p.snubbed)).sort((a, b) => speed(b) - speed(a));
    const unchoke = new Set(ranked.slice(0, this.slots - 1));

    if (this.round++ % 3 === 0 || !this.optimistic || !peers.includes(this.optimistic) || !this.optimistic.peerInterested || unchoke.has(this.optimistic)) {
      this.optimistic = this.pick(peers.filter((p) => p.peerInterested && !unchoke.has(p)));
    }
    if (this.optimistic) unchoke.add(this.optimistic);
    for (const p of peers) p.setChoking(!unchoke.has(p));
  }

  /** A newly interested peer does not have to wait for the next round if a slot is free. */
  admit(peer: P, peers: P[]): void {
    if (peer.amChoking && peers.filter((p) => !p.amChoking && p.peerInterested).length < this.slots) peer.setChoking(false);
  }

  /** Peers connected within the last minute are three times as likely to be picked. */
  private pick(candidates: P[]): P | undefined {
    const now = Date.now();
    const pool = candidates.flatMap((p) => (now - p.connectedAt < 60_000 ? [p, p, p] : [p]));
    return pool[Math.floor(Math.random() * pool.length)];
  }
}
