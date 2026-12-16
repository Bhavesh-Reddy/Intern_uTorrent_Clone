import { Binary, Collection, Db, MongoClient } from 'mongodb';
import type { PieceReport } from '../engine/torrent.js';
import { Metainfo, parseInfo } from '../torrent/metainfo.js';

interface MetainfoDoc { _id: string; info: Binary; trackers: string[]; comment?: string; created_by?: string; creation_date?: number }
export interface LogDoc { at: Date; info_hash?: string; torrent?: string; level: 'info' | 'warn' | 'error'; message: string }
interface PieceDoc extends PieceReport { at: Date; info_hash: string }
export interface SpeedDoc { at: Date; down: number; up: number }

const DAY = 86_400;

/**
 * MongoDB holds documents that do not fit rows (the raw metainfo) and high-volume
 * history that expires by itself: piece transfers, log lines and speed samples.
 */
export class EventStore {
  private pieceBuffer: PieceDoc[] = [];
  private logBuffer: LogDoc[] = [];
  private readonly timer: NodeJS.Timeout;

  private constructor(
    private readonly client: MongoClient,
    private readonly metainfo: Collection<MetainfoDoc>,
    private readonly pieces: Collection<PieceDoc>,
    private readonly logs: Collection<LogDoc>,
    private readonly speeds: Collection<SpeedDoc>,
  ) {
    // Thousands of pieces may finish per minute, so they are written in batches.
    this.timer = setInterval(() => { void this.flush().catch((e: Error) => console.error(`MongoDB: ${e.message}`)); }, 1000);
  }

  static async open(url: string, database: string): Promise<EventStore> {
    const client = new MongoClient(url, { serverSelectionTimeoutMS: 5000 });
    await client.connect();
    const db: Db = client.db(database);
    const store = new EventStore(client, db.collection('metainfo'), db.collection('piece_events'), db.collection('logs'), db.collection('speed_samples'));
    await store.pieces.createIndex({ at: 1 }, { expireAfterSeconds: 7 * DAY });
    await store.pieces.createIndex({ info_hash: 1, at: -1 });
    await store.logs.createIndex({ at: 1 }, { expireAfterSeconds: 7 * DAY });
    await store.speeds.createIndex({ at: 1 }, { expireAfterSeconds: DAY });
    return store;
  }

  async saveMetainfo(hash: string, m: Metainfo): Promise<void> {
    await this.metainfo.replaceOne({ _id: hash }, {
      info: new Binary(m.infoRaw), trackers: m.trackers,
      ...(m.comment && { comment: m.comment }), ...(m.createdBy && { created_by: m.createdBy }), ...(m.creationDate && { creation_date: m.creationDate }),
    }, { upsert: true });
  }

  async loadMetainfo(hash: string): Promise<Metainfo | undefined> {
    const d = await this.metainfo.findOne({ _id: hash });
    return d ? { ...parseInfo(Buffer.from(d.info.buffer), d.trackers), comment: d.comment, createdBy: d.created_by, creationDate: d.creation_date } : undefined;
  }

  piece(hash: string, r: PieceReport): void { this.pieceBuffer.push({ at: new Date(), info_hash: hash, ...r }); }
  log(l: Omit<LogDoc, 'at'>): void { this.logBuffer.push({ at: new Date(), ...l }); }
  async speed(down: number, up: number): Promise<void> { await this.speeds.insertOne({ at: new Date(), down, up }); }

  async recentLogs(limit: number): Promise<LogDoc[]> {
    await this.flush();
    return (await this.logs.find({}, { projection: { _id: 0 } }).sort({ at: -1, _id: -1 }).limit(limit).toArray()).reverse();
  }

  recentPieces(hash: string, limit: number) {
    return this.pieces.find({ info_hash: hash }, { projection: { _id: 0, info_hash: 0 } }).sort({ at: -1 }).limit(limit).toArray();
  }

  speedHistory(since: Date) { return this.speeds.find({ at: { $gte: since } }, { projection: { _id: 0 } }).sort({ at: 1 }).toArray(); }

  async forget(hash: string): Promise<void> {
    await Promise.all([this.metainfo.deleteOne({ _id: hash }), this.pieces.deleteMany({ info_hash: hash })]);
  }

  private async flush(): Promise<void> {
    const pieces = this.pieceBuffer, logs = this.logBuffer;
    this.pieceBuffer = []; this.logBuffer = [];
    if (pieces.length) await this.pieces.insertMany(pieces);
    if (logs.length) await this.logs.insertMany(logs);
  }

  async close(): Promise<void> { clearInterval(this.timer); await this.flush(); await this.client.close(); }
}
