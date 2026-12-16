/**
 * Bencode (BEP-3). Strings are returned as Buffers because torrent metadata
 * mixes UTF-8 text with raw hashes; callers decide how to interpret them.
 */
export type BValue = number | Buffer | BValue[] | BDict;
export interface BDict { [key: string]: BValue }
export type BInput = number | string | Uint8Array | BInput[] | { [key: string]: BInput | undefined };

const MAX_DEPTH = 64;

const INT = 0x69, LIST = 0x6c, DICT = 0x64, END = 0x65, COLON = 0x3a, MINUS = 0x2d;

class Decoder {
  pos = 0;
  constructor(private readonly buf: Buffer) {}

  value(depth = 0): BValue {
    if (depth > MAX_DEPTH) throw new Error('bencode: nesting too deep');
    const c = this.buf[this.pos];
    if (c === undefined) throw new Error('bencode: unexpected end of data');
    if (c === INT) { this.pos++; return this.integer(END); }
    if (c === LIST) {
      this.pos++;
      const out: BValue[] = [];
      while (this.buf[this.pos] !== END) out.push(this.value(depth + 1));
      this.pos++;
      return out;
    }
    if (c === DICT) {
      const out: BDict = Object.create(null);
      this.entries((key) => { out[key] = this.value(depth + 1); });
      return out;
    }
    return this.string();
  }

  /** Walks a dictionary, leaving the cursor on each value for the callback. */
  entries(visit: (key: string) => void): void {
    if (this.buf[this.pos] !== DICT) throw new Error('bencode: expected a dictionary');
    this.pos++;
    while (this.buf[this.pos] !== END) visit(this.string().toString('latin1'));
    this.pos++;
  }

  private integer(terminator: number): number {
    const start = this.pos;
    if (this.buf[this.pos] === MINUS) this.pos++;
    const digits = this.pos;
    while (this.buf[this.pos] >= 0x30 && this.buf[this.pos] <= 0x39) this.pos++;
    if (this.pos === digits || this.buf[this.pos] !== terminator) throw new Error('bencode: malformed integer');
    const n = Number(this.buf.toString('latin1', start, this.pos));
    if (!Number.isSafeInteger(n)) throw new Error('bencode: integer out of range');
    this.pos++;
    return n;
  }

  private string(): Buffer {
    const len = this.integer(COLON);
    if (len < 0 || this.pos + len > this.buf.length) throw new Error('bencode: string overruns buffer');
    const out = this.buf.subarray(this.pos, this.pos + len);
    this.pos += len;
    return out;
  }
}

export function decode(buf: Buffer): BValue {
  return decodePrefix(buf).value;
}

/** Decodes one value and reports its length. ut_metadata appends raw bytes after a dictionary. */
export function decodePrefix(buf: Buffer): { value: BValue; length: number } {
  const d = new Decoder(buf);
  const value = d.value();
  return { value, length: d.pos };
}

/**
 * Returns the exact bytes of a top-level key. The info-hash must be computed over
 * the original bytes: re-encoding a foreign torrent could change its hash.
 */
export function rawValue(buf: Buffer, wanted: string): Buffer | undefined {
  const d = new Decoder(buf);
  let found: Buffer | undefined;
  d.entries((key) => {
    const start = d.pos;
    d.value();
    if (key === wanted) found = buf.subarray(start, d.pos);
  });
  return found;
}

export function encode(value: BInput): Buffer {
  const parts: Uint8Array[] = [];
  write(value, parts);
  return Buffer.concat(parts);
}

function write(v: BInput, out: Uint8Array[]): void {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v)) throw new Error(`bencode: cannot encode number ${v}`);
    out.push(Buffer.from(`i${v}e`));
  } else if (typeof v === 'string') {
    write(Buffer.from(v, 'utf8'), out);
  } else if (v instanceof Uint8Array) {
    out.push(Buffer.from(`${v.length}:`), v);
  } else if (Array.isArray(v)) {
    out.push(Buffer.from('l'));
    for (const item of v) write(item, out);
    out.push(Buffer.from('e'));
  } else {
    out.push(Buffer.from('d'));
    const keys = Object.keys(v).filter((k) => v[k] !== undefined);
    // Keys are raw byte strings and must be sorted bytewise.
    keys.sort((a, b) => Buffer.compare(Buffer.from(a, 'latin1'), Buffer.from(b, 'latin1')));
    for (const k of keys) {
      write(Buffer.from(k, 'latin1'), out);
      write(v[k] as BInput, out);
    }
    out.push(Buffer.from('e'));
  }
}

export const isDict = (v: BValue | undefined): v is BDict =>
  typeof v === 'object' && !Array.isArray(v) && !Buffer.isBuffer(v);
