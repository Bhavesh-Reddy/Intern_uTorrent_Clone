import mysql, { Pool, PoolConnection, RowDataPacket } from 'mysql2/promise';
import type { Mode } from '../engine/torrent.js';
import type { Metainfo } from '../torrent/metainfo.js';

export interface MysqlConfig { host: string; port: number; user: string; password: string; database: string }

const SCHEMA = [
  `CREATE TABLE IF NOT EXISTS torrents (
    info_hash      CHAR(40)        NOT NULL PRIMARY KEY,
    name           VARCHAR(512)    NOT NULL,
    total_size     BIGINT UNSIGNED NOT NULL DEFAULT 0,
    piece_length   INT UNSIGNED    NOT NULL DEFAULT 0,
    piece_count    INT UNSIGNED    NOT NULL DEFAULT 0,
    save_path      VARCHAR(1024)   NOT NULL,
    mode           ENUM('running','paused','stopped') NOT NULL,
    awaiting_selection TINYINT(1)  NOT NULL DEFAULT 0,
    sequential     TINYINT(1)      NOT NULL DEFAULT 0,
    created_here   TINYINT(1)      NOT NULL DEFAULT 0,
    label          VARCHAR(64)     NOT NULL DEFAULT '',
    uploaded       BIGINT UNSIGNED NOT NULL DEFAULT 0,
    downloaded     BIGINT UNSIGNED NOT NULL DEFAULT 0,
    ul_limit_bps   BIGINT UNSIGNED NOT NULL DEFAULT 0,
    dl_limit_bps   BIGINT UNSIGNED NOT NULL DEFAULT 0,
    added_at       DATETIME(3)     NOT NULL,
    completed_at   DATETIME(3)     NULL
  )`,
  `CREATE TABLE IF NOT EXISTS torrent_files (
    info_hash       CHAR(40)         NOT NULL,
    file_index      INT UNSIGNED     NOT NULL,
    path            VARCHAR(2048)    NOT NULL,
    length          BIGINT UNSIGNED  NOT NULL,
    original_length BIGINT UNSIGNED  NULL,
    priority        TINYINT UNSIGNED NOT NULL DEFAULT 2,
    PRIMARY KEY (info_hash, file_index),
    FOREIGN KEY (info_hash) REFERENCES torrents (info_hash) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS torrent_trackers (
    info_hash CHAR(40)      NOT NULL,
    position  INT UNSIGNED  NOT NULL,
    url       VARCHAR(1024) NOT NULL,
    PRIMARY KEY (info_hash, position),
    FOREIGN KEY (info_hash) REFERENCES torrents (info_hash) ON DELETE CASCADE
  )`,
  `CREATE TABLE IF NOT EXISTS jobs (
    id             CHAR(36)        NOT NULL PRIMARY KEY,
    name           VARCHAR(512)    NOT NULL,
    status         ENUM('running','done','failed','cancelled') NOT NULL,
    compressed     TINYINT(1)      NOT NULL,
    file_count     INT UNSIGNED    NOT NULL DEFAULT 0,
    original_bytes BIGINT UNSIGNED NOT NULL DEFAULT 0,
    output_bytes   BIGINT UNSIGNED NOT NULL DEFAULT 0,
    compress_ms    INT UNSIGNED    NOT NULL DEFAULT 0,
    hash_ms        INT UNSIGNED    NOT NULL DEFAULT 0,
    info_hash      CHAR(40)        NULL,
    error          VARCHAR(1024)   NULL,
    created_at     DATETIME(3)     NOT NULL,
    finished_at    DATETIME(3)     NULL
  )`,
  `CREATE TABLE IF NOT EXISTS settings (
    name  VARCHAR(64)   NOT NULL PRIMARY KEY,
    value VARCHAR(1024) NOT NULL
  )`,
];

export interface TorrentRow {
  info_hash: string;
  name: string;
  save_path: string;
  mode: Mode;
  awaiting_selection: boolean;
  sequential: boolean;
  created_here: boolean;
  label: string;
  uploaded: number;
  downloaded: number;
  ul_limit_bps: number;
  dl_limit_bps: number;
  added_at: Date;
  completed_at: Date | null;
}

export interface JobRow {
  id: string;
  name: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  compressed: boolean;
  file_count: number;
  original_bytes: number;
  output_bytes: number;
  compress_ms: number;
  hash_ms: number;
  info_hash: string | null;
  error: string | null;
  created_at: Date;
  finished_at: Date | null;
}

/** MySQL holds the records the client cannot work without: torrents, files, trackers, jobs, settings. */
export class Repository {
  private constructor(private readonly pool: Pool) {}

  static async open(c: MysqlConfig): Promise<Repository> {
    const admin = await mysql.createConnection({ host: c.host, port: c.port, user: c.user, password: c.password });
    await admin.query(`CREATE DATABASE IF NOT EXISTS \`${c.database}\` CHARACTER SET utf8mb4`);
    await admin.end();
    const pool = mysql.createPool({ ...c, connectionLimit: 5, timezone: 'Z', charset: 'utf8mb4' });
    for (const statement of SCHEMA) await pool.query(statement);
    await pool.query(`UPDATE jobs SET status = 'failed', error = 'Interrupted by a restart', finished_at = UTC_TIMESTAMP(3) WHERE status = 'running'`);
    return new Repository(pool);
  }

  close(): Promise<void> { return this.pool.end(); }

  private async rows<T>(sql: string, args: unknown[] = []): Promise<T[]> {
    const [rows] = await this.pool.query<RowDataPacket[]>(sql, args);
    return rows as T[];
  }

  private async transaction(fn: (c: PoolConnection) => Promise<void>): Promise<void> {
    const c = await this.pool.getConnection();
    try {
      await c.beginTransaction();
      await fn(c);
      await c.commit();
    } catch (e) {
      await c.rollback();
      throw e;
    } finally { c.release(); }
  }

  async torrents(): Promise<TorrentRow[]> {
    const rows = await this.rows<TorrentRow>('SELECT * FROM torrents ORDER BY added_at');
    return rows.map((r) => ({ ...r, awaiting_selection: !!r.awaiting_selection, sequential: !!r.sequential, created_here: !!r.created_here }));
  }

  async trackers(hash: string): Promise<string[]> {
    return (await this.rows<{ url: string }>('SELECT url FROM torrent_trackers WHERE info_hash = ? ORDER BY position', [hash])).map((r) => r.url);
  }

  async priorities(hash: string): Promise<number[]> {
    return (await this.rows<{ priority: number }>('SELECT priority FROM torrent_files WHERE info_hash = ? ORDER BY file_index', [hash])).map((r) => r.priority);
  }

  async insertTorrent(t: TorrentRow, trackers: string[]): Promise<void> {
    await this.transaction(async (c) => {
      await c.query('INSERT INTO torrents SET ?', [t]);
      if (trackers.length) await c.query('INSERT INTO torrent_trackers (info_hash, position, url) VALUES ?', [trackers.map((u, i) => [t.info_hash, i, u])]);
    });
  }

  /** Fills in what a magnet link did not know. */
  async saveMetainfo(hash: string, m: Metainfo, priorities: number[]): Promise<void> {
    await this.transaction(async (c) => {
      await c.query('UPDATE torrents SET name = ?, total_size = ?, piece_length = ?, piece_count = ? WHERE info_hash = ?', [m.name, m.length, m.pieceLength, m.pieceCount, hash]);
      await c.query('DELETE FROM torrent_files WHERE info_hash = ?', [hash]);
      const rows = m.files.map((f, i) => [hash, i, f.path.join('/'), f.length, f.originalLength ?? null, priorities[i] ?? 2]);
      for (let i = 0; i < rows.length; i += 500) {
        await c.query('INSERT INTO torrent_files (info_hash, file_index, path, length, original_length, priority) VALUES ?', [rows.slice(i, i + 500)]);
      }
    });
  }

  async updateTorrent(hash: string, patch: Partial<TorrentRow>): Promise<void> {
    await this.pool.query('UPDATE torrents SET ? WHERE info_hash = ?', [patch, hash]);
  }

  async setPriority(hash: string, files: number[], priority: number): Promise<void> {
    await this.pool.query('UPDATE torrent_files SET priority = ? WHERE info_hash = ? AND file_index IN (?)', [priority, hash, files]);
  }

  async deleteTorrent(hash: string): Promise<void> { await this.pool.query('DELETE FROM torrents WHERE info_hash = ?', [hash]); }

  async saveJob(j: JobRow): Promise<void> {
    const { id: _id, ...rest } = j;
    await this.pool.query('INSERT INTO jobs SET ? ON DUPLICATE KEY UPDATE ?', [j, rest]);
  }

  jobs(): Promise<JobRow[]> { return this.rows<JobRow>('SELECT * FROM jobs ORDER BY created_at DESC LIMIT 100'); }

  async settings(): Promise<Record<string, string>> {
    return Object.fromEntries((await this.rows<{ name: string; value: string }>('SELECT name, value FROM settings')).map((r) => [r.name, r.value]));
  }

  async saveSettings(s: Record<string, string>): Promise<void> {
    for (const [k, v] of Object.entries(s)) await this.pool.query('REPLACE INTO settings (name, value) VALUES (?, ?)', [k, v]);
  }
}
