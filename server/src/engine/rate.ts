/** Token bucket. A rate of 0 means unlimited. */
export class TokenBucketLimiter {
  private tokens = 0;
  private last = Date.now();
  constructor(private rate_ = 0) { this.tokens = this.capacity; }

  get rate(): number { return this.rate_; }
  set rate(bps: number) { this.rate_ = Math.max(0, bps); this.tokens = Math.min(this.tokens, this.capacity); }

  /** One second of burst, but never less than a block or slow limits could not send at all. */
  private get capacity(): number { return Math.max(this.rate_, 16 * 1024); }

  private refill(): void {
    const now = Date.now();
    this.tokens = Math.min(this.capacity, this.tokens + ((now - this.last) / 1000) * this.rate_);
    this.last = now;
  }

  available(bytes: number): boolean {
    if (this.rate_ === 0) return true;
    this.refill();
    return this.tokens >= Math.min(bytes, this.capacity);
  }

  take(bytes: number): void { if (this.rate_ !== 0) this.tokens -= bytes; }

  /** Consumes from every bucket or from none. */
  static consume(bytes: number, ...buckets: TokenBucketLimiter[]): boolean {
    if (!buckets.every((b) => b.available(bytes))) return false;
    for (const b of buckets) b.take(bytes);
    return true;
  }
}

/** Transfer speed averaged over the last few seconds. */
export class SpeedMeter {
  total = 0;
  private slots = new Float64Array(4);
  private second = Math.floor(Date.now() / 1000);

  private roll(): void {
    const now = Math.floor(Date.now() / 1000);
    const steps = Math.min(now - this.second, this.slots.length);
    for (let i = 1; i <= steps; i++) this.slots[(this.second + i) % this.slots.length] = 0;
    if (steps > 0) this.second = now;
    if (steps === this.slots.length) this.slots.fill(0);
  }

  add(bytes: number): void {
    this.roll();
    this.total += bytes;
    this.slots[this.second % this.slots.length] += bytes;
  }

  /** The current, still filling second is left out. */
  get speed(): number {
    this.roll();
    const current = this.second % this.slots.length;
    let sum = 0;
    this.slots.forEach((v, i) => { if (i !== current) sum += v; });
    return Math.round(sum / (this.slots.length - 1));
  }
}
