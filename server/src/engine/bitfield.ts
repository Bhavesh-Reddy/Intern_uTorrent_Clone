/** Piece bitmap in wire order: bit 7 of byte 0 is piece 0. */
export class Bitfield {
  readonly bytes: Buffer;
  private set_ = 0;

  constructor(readonly size: number, bytes?: Buffer) {
    const len = Math.ceil(size / 8);
    if (bytes) {
      if (bytes.length !== len) throw new Error('bitfield has the wrong length');
      const spare = len * 8 - size;
      if (spare > 0 && bytes[len - 1] & ((1 << spare) - 1)) throw new Error('bitfield has spare bits set');
      this.bytes = Buffer.from(bytes);
      for (let i = 0; i < size; i++) if (this.has(i)) this.set_++;
    } else {
      this.bytes = Buffer.alloc(len);
    }
  }

  has(i: number): boolean { return (this.bytes[i >> 3] & (0x80 >> (i & 7))) !== 0; }

  set(i: number): boolean {
    if (i < 0 || i >= this.size || this.has(i)) return false;
    this.bytes[i >> 3] |= 0x80 >> (i & 7);
    this.set_++;
    return true;
  }

  clear(i: number): void {
    if (!this.has(i)) return;
    this.bytes[i >> 3] &= ~(0x80 >> (i & 7));
    this.set_--;
  }

  get count(): number { return this.set_; }
  get complete(): boolean { return this.set_ === this.size; }
}
