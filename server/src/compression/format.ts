import type { FileHandle } from 'node:fs/promises';

/**
 * On-disk layout: a standard multi-member gzip file. Every CHUNK of input becomes an
 * independent gzip member whose FEXTRA field records the member's own size:
 *
 *   1f 8b 08 04 | mtime(4) xfl os | xlen=12 | 'K' 'C' len=8 | compressed:u32 original:u32
 *   <deflate data> | crc32:u32 | isize:u32
 *
 * Ordinary tools (gunzip, 7-Zip) ignore the extra field and see one .gz file. This
 * application uses it to jump from member to member and inflate them in parallel.
 */
export const CHUNK = 4 * 1024 * 1024;
export const HEADER = 24;
export const TRAILER = 8;
export const SUFFIX = '.gz';

export interface Member { offset: number; compressed: number; outOffset: number; original: number }

export function encodeHeader(compressed: number, original: number): Buffer {
  const h = Buffer.alloc(HEADER);
  h.set([0x1f, 0x8b, 8, 4], 0);
  h[9] = 255;
  h.writeUInt16LE(12, 10);
  h.write('KC', 12, 'latin1');
  h.writeUInt16LE(8, 14);
  h.writeUInt32LE(compressed, 16);
  h.writeUInt32LE(original, 20);
  return h;
}

export function decodeHeader(h: Buffer): { compressed: number; original: number } | undefined {
  if (h.length < HEADER || h.readUInt32BE(0) !== 0x1f8b0804 || h.readUInt16LE(10) !== 12 || h.toString('latin1', 12, 14) !== 'KC') return undefined;
  const compressed = h.readUInt32LE(16);
  const original = h.readUInt32LE(20);
  // Bounds the memory a hostile file can make us allocate.
  if (compressed < HEADER + TRAILER || original > CHUNK) return undefined;
  return { compressed, original };
}

/** Walks the member headers. Returns undefined when the file was not written by this program. */
export async function readMembers(fh: FileHandle): Promise<Member[] | undefined> {
  const { size } = await fh.stat();
  const members: Member[] = [];
  const buf = Buffer.alloc(HEADER);
  let offset = 0, outOffset = 0;
  while (offset < size) {
    const { bytesRead } = await fh.read(buf, 0, HEADER, offset);
    const h = decodeHeader(buf.subarray(0, bytesRead));
    if (!h || offset + h.compressed > size) return undefined;
    members.push({ offset, outOffset, ...h });
    offset += h.compressed;
    outOffset += h.original;
  }
  return members.length > 0 ? members : undefined;
}
