import { createHash } from 'node:crypto';
import { BInput, BValue, decode, encode, isDict, rawValue } from '../bencode/bencode.js';

export interface TorrentFile {
  /** Path segments relative to the save directory, already checked by safeSegment(). */
  path: string[];
  length: number;
  /** Byte offset of this file inside the concatenated torrent payload. */
  offset: number;
  /** Size before compression, when the creator recorded one. */
  originalLength?: number;
}

export interface Metainfo {
  infoHash: Buffer;
  infoRaw: Buffer;
  name: string;
  pieceLength: number;
  pieceCount: number;
  pieces: Buffer;
  length: number;
  files: TorrentFile[];
  multiFile: boolean;
  private: boolean;
  trackers: string[];
  comment?: string;
  createdBy?: string;
  creationDate?: number;
}

const RESERVED = /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i;

/**
 * File names come from strangers. Anything that could leave the save directory or
 * address a Windows device or alternate stream is neutralised here.
 */
export function safeSegment(raw: string): string {
  let s = raw.replace(/[<>:"/\\|?*\x00-\x1f]/g, '_').replace(/[. ]+$/, '');
  if (RESERVED.test(s)) s = `_${s}`;
  if (s === '') throw new Error('torrent contains an invalid file name');
  return s;
}

const text = (v: BValue | undefined): string | undefined => (Buffer.isBuffer(v) ? v.toString('utf8') : undefined);

function size(v: BValue | undefined, what: string): number {
  if (typeof v !== 'number' || v < 0) throw new Error(`torrent: missing or invalid ${what}`);
  return v;
}

const optionalSize = (v: BValue | undefined): number | undefined =>
  typeof v === 'number' && v >= 0 ? v : undefined;

/** Parses the info dictionary alone, which is all a magnet link ever gives us. */
export function parseInfo(infoRaw: Buffer, trackers: string[] = []): Metainfo {
  const info = decode(infoRaw);
  if (!isDict(info)) throw new Error('torrent: info is not a dictionary');

  const pieceLength = size(info['piece length'], 'piece length');
  if (pieceLength < 1024 || pieceLength > 64 * 1024 * 1024) throw new Error('torrent: unsupported piece length');
  const pieces = info['pieces'];
  if (!Buffer.isBuffer(pieces) || pieces.length === 0 || pieces.length % 20 !== 0) throw new Error('torrent: invalid piece hashes');

  const name = safeSegment(text(info['name']) ?? '');
  const files: TorrentFile[] = [];
  let length = 0;
  const multiFile = Array.isArray(info['files']);
  if (multiFile) {
    const seen = new Set<string>();
    for (const entry of info['files'] as BValue[]) {
      if (!isDict(entry) || !Array.isArray(entry['path']) || entry['path'].length === 0) throw new Error('torrent: invalid file entry');
      const path = [name, ...entry['path'].map((p) => safeSegment(text(p) ?? ''))];
      const key = path.join('/').toLowerCase();
      if (seen.has(key)) throw new Error(`torrent: duplicate file ${key}`);
      seen.add(key);
      const len = size(entry['length'], 'file length');
      files.push({ path, length: len, offset: length, originalLength: optionalSize(entry['original length']) });
      length += len;
    }
  } else {
    length = size(info['length'], 'length');
    files.push({ path: [name], length, offset: 0, originalLength: optionalSize(info['original length']) });
  }

  const pieceCount = pieces.length / 20;
  if (length === 0 || Math.ceil(length / pieceLength) !== pieceCount) throw new Error('torrent: piece count does not match its size');

  return {
    infoHash: createHash('sha1').update(infoRaw).digest(),
    infoRaw: Buffer.from(infoRaw),
    name, pieceLength, pieceCount, pieces: Buffer.from(pieces), length, files, multiFile,
    private: info['private'] === 1,
    trackers,
  };
}

export function parseTorrent(buf: Buffer): Metainfo {
  const root = decode(buf);
  const infoRaw = rawValue(buf, 'info');
  if (!isDict(root) || !infoRaw) throw new Error('not a torrent file');
  const trackers = new Set<string>();
  if (Array.isArray(root['announce-list'])) {
    for (const tier of root['announce-list']) {
      if (Array.isArray(tier)) for (const t of tier) { const u = text(t); if (u) trackers.add(u); }
    }
  }
  const announce = text(root['announce']);
  if (announce) trackers.add(announce);
  return {
    ...parseInfo(infoRaw, [...trackers]),
    comment: text(root['comment']),
    createdBy: text(root['created by']),
    creationDate: typeof root['creation date'] === 'number' ? root['creation date'] : undefined,
  };
}

export interface BuildOptions {
  name: string;
  pieceLength: number;
  pieces: Buffer;
  files: { path: string[]; length: number; originalLength?: number }[];
  multiFile: boolean;
  private?: boolean;
}

export function buildInfo(o: BuildOptions): Buffer {
  const info: { [k: string]: BInput | undefined } = {
    name: o.name,
    'piece length': o.pieceLength,
    pieces: o.pieces,
    private: o.private ? 1 : undefined,
  };
  if (o.multiFile) {
    info['files'] = o.files.map((f) => ({ length: f.length, path: f.path, 'original length': f.originalLength }));
  } else {
    info['length'] = o.files[0].length;
    info['original length'] = o.files[0].originalLength;
  }
  return encode(info);
}

/**
 * Wraps a raw info dictionary into a complete .torrent file. The raw bytes are spliced
 * in untouched so the info-hash survives; "info" sorts after every other key used here.
 */
export function encodeTorrent(m: Pick<Metainfo, 'infoRaw' | 'trackers' | 'comment' | 'createdBy' | 'creationDate'>): Buffer {
  const head = encode({
    announce: m.trackers[0],
    'announce-list': m.trackers.length > 1 ? m.trackers.map((t) => [t]) : undefined,
    comment: m.comment || undefined,
    'created by': m.createdBy,
    'creation date': m.creationDate,
  });
  return Buffer.concat([head.subarray(0, -1), Buffer.from('4:info'), m.infoRaw, Buffer.from('e')]);
}

/** Aims for roughly a thousand pieces, within the 16 KiB - 16 MiB range clients support. */
export function choosePieceLength(total: number): number {
  let len = 16 * 1024;
  while (total / len > 1500 && len < 16 * 1024 * 1024) len *= 2;
  return len;
}
