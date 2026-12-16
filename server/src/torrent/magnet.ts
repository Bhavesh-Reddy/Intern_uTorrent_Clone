export interface Magnet {
  infoHash: Buffer;
  name?: string;
  trackers: string[];
  /** x.pe: peer addresses carried directly in the link. */
  peers: { host: string; port: number }[];
}

const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';

function fromBase32(s: string): Buffer {
  const out: number[] = [];
  let bits = 0, acc = 0;
  for (const ch of s.toUpperCase()) {
    acc = (acc << 5) | BASE32.indexOf(ch);
    bits += 5;
    if (bits >= 8) { bits -= 8; out.push((acc >> bits) & 0xff); acc &= (1 << bits) - 1; }
  }
  return Buffer.from(out);
}

export function parseMagnet(uri: string): Magnet {
  if (!/^magnet:\?/i.test(uri)) throw new Error('not a magnet link');
  const params = new URLSearchParams(uri.slice(uri.indexOf('?') + 1));
  let infoHash: Buffer | undefined;
  for (const xt of params.getAll('xt')) {
    const m = /^urn:btih:(?:([0-9a-f]{40})|([a-z2-7]{32}))$/i.exec(xt);
    if (m) infoHash = m[1] ? Buffer.from(m[1], 'hex') : fromBase32(m[2]);
  }
  if (!infoHash) throw new Error('magnet link has no BitTorrent v1 info-hash (urn:btih)');
  const peers = params.getAll('x.pe').flatMap((p) => {
    const m = /^([\w.-]+):(\d{1,5})$/.exec(p);
    return m ? [{ host: m[1], port: Number(m[2]) }] : [];
  });
  return { infoHash, name: params.get('dn') ?? undefined, trackers: [...new Set(params.getAll('tr'))], peers };
}

export function buildMagnet(infoHash: Buffer, name: string, trackers: string[]): string {
  return `magnet:?xt=urn:btih:${infoHash.toString('hex')}&dn=${encodeURIComponent(name)}` +
    trackers.map((t) => `&tr=${encodeURIComponent(t)}`).join('');
}
