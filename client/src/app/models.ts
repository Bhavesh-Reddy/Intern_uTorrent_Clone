export type TorrentState =
  | 'RESOLVING_METADATA' | 'AWAITING_SELECTION' | 'CHECKING' | 'DOWNLOADING'
  | 'SEEDING' | 'PAUSED' | 'STOPPED' | 'FINISHED' | 'ERROR';

export interface Torrent {
  info_hash: string;
  name: string;
  state: TorrentState;
  error: string | null;
  label: string;
  size: number;
  total_size: number;
  original_size: number | null;
  completed: number;
  progress: number;
  check_progress: number | null;
  extract_progress: number | null;
  dl_speed_bps: number;
  ul_speed_bps: number;
  downloaded: number;
  uploaded: number;
  ratio: number;
  eta: number | null;
  peers_connected: number;
  seeds_connected: number;
  peers_swarm: number;
  seeds_swarm: number;
  swarm_availability: number;
  sequential: boolean;
  created_here: boolean;
  ul_limit_bps: number;
  dl_limit_bps: number;
  added_at: string;
  completed_at: string | null;
}

export interface TorrentDetails extends Torrent {
  save_path: string;
  magnet: string;
  piece_length: number;
  piece_count: number;
  pieces_have: number;
  comment: string;
  created_by: string;
  creation_date: string | null;
  private: boolean;
  wasted: number;
  hash_failures: number;
  file_count: number;
  selection_strategy: string;
  endgame: boolean;
}

export interface TorrentFile {
  index: number;
  path: string;
  size: number;
  original_size: number | null;
  done: number;
  priority: number;
  first_piece: number;
  pieces: number;
  extraction: { state: 'queued' | 'running' | 'done' | 'error'; progress: number; error: string | null } | null;
}

export interface Peer {
  ip: string;
  port: number;
  client: string;
  progress: number;
  flags: string;
  dl_speed_bps: number;
  ul_speed_bps: number;
  downloaded: number;
  uploaded: number;
  requests: number;
}

export interface Trackers {
  trackers: { url: string; status: string; message: string; seeds: number; peers: number; next_in: number }[];
  dht: { status: string; peers: number; next_in: number };
}

export interface PieceMap {
  count: number;
  have: string;
  availability: string;
  partial: { index: number; received: number; blocks: number }[];
}

export interface Job {
  id: string;
  name: string;
  status: 'running' | 'done' | 'failed' | 'cancelled';
  stage: string;
  compressed: boolean;
  current_file: string;
  file_count: number;
  original_bytes: number;
  output_bytes: number;
  compress_ms: number;
  hash_ms: number;
  done: number;
  total: number;
  info_hash: string | null;
  error: string | null;
}

export interface Stats {
  dl_speed_bps: number;
  ul_speed_bps: number;
  downloaded: number;
  uploaded: number;
  dht_nodes: number;
  peers_connected: number;
  disk_free: number;
  listen_port: number;
}

export interface Snapshot { node: string; torrents: Torrent[]; jobs: Job[]; stats: Stats }

export interface Settings {
  download_dir: string;
  ul_limit_bps: number;
  dl_limit_bps: number;
  max_peers: number;
  upload_slots: number;
  auto_extract: boolean;
  compression_level: number;
  default_trackers: string[];
}

export interface LogLine { at: string; torrent?: string; level: 'info' | 'warn' | 'error'; message: string }
export interface SpeedSample { at: string; down: number; up: number }
export interface FolderListing { path: string; parent: string | null; entries: { name: string; path: string; folder: boolean; size: number }[] }

export interface JobRequest {
  source?: string;
  upload_id?: string;
  compress: boolean;
  level: number;
  trackers: string[];
  comment: string;
  private: boolean;
  piece_length: number;
}
