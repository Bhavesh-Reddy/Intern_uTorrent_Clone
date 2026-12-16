import { Binary, Collection, Db } from 'mongodb';

interface SwarmPeer {
  info_hash: Binary;
  peer_id: Binary;
  ip: string;
  port: number;
  bytes_left: number;
  last_announce: Date;
}

export interface SwarmStats { seeders: number; leechers: number }

/** Swarm membership. A TTL index drops peers that stop announcing, as in the design (45 min). */
export class SwarmStore {
  private constructor(private readonly peers: Collection<SwarmPeer>) {}

  static async open(db: Db): Promise<SwarmStore> {
    const c = db.collection<SwarmPeer>('swarm_peers');
    await c.createIndex({ info_hash: 1, peer_id: 1 }, { unique: true });
    await c.createIndex({ last_announce: 1 }, { expireAfterSeconds: 45 * 60 });
    return new SwarmStore(c);
  }

  async announce(infoHash: Buffer, peerId: Buffer, ip: string, port: number, left: number): Promise<void> {
    await this.peers.updateOne(
      { info_hash: new Binary(infoHash), peer_id: new Binary(peerId) },
      { $set: { ip, port, bytes_left: left, last_announce: new Date() } },
      { upsert: true },
    );
    // A client that crashed comes back on the same address with a new id; drop its old entry.
    await this.peers.deleteMany({ info_hash: new Binary(infoHash), ip, port, peer_id: { $ne: new Binary(peerId) } });
  }

  async leave(infoHash: Buffer, peerId: Buffer): Promise<void> {
    await this.peers.deleteOne({ info_hash: new Binary(infoHash), peer_id: new Binary(peerId) });
  }

  async stats(infoHash: Buffer): Promise<SwarmStats> {
    const key = { info_hash: new Binary(infoHash) };
    const [seeders, total] = await Promise.all([this.peers.countDocuments({ ...key, bytes_left: 0 }), this.peers.countDocuments(key)]);
    return { seeders, leechers: total - seeders };
  }

  /** A random sample, so every peer learns a different part of a large swarm. */
  async sample(infoHash: Buffer, except: Buffer, count: number): Promise<{ host: string; port: number; peerId: Buffer }[]> {
    const found = await this.peers.aggregate<SwarmPeer>([
      { $match: { info_hash: new Binary(infoHash), peer_id: { $ne: new Binary(except) } } },
      { $sample: { size: count } },
    ]).toArray();
    return found.map((p) => ({ host: p.ip, port: p.port, peerId: Buffer.from(p.peer_id.buffer) }));
  }
}
