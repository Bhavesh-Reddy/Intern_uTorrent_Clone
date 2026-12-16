import type { Entry, Session } from '../session.js';

/** Everything a row of the main list shows. */
export function summary({ torrent: t, row, extractions }: Entry) {
  const size = t.wantedSize, done = t.wantedDone, moving = t.mode === 'running', speed = moving ? t.down.speed : 0;
  const ready = [...t.peers].filter((p) => p.ready);
  const working = t.trackers.filter((x) => x.status === 'working');
  const extracting = [...extractions.values()].filter((x) => x.state === 'running' || x.state === 'queued');
  return {
    info_hash: t.hash, name: t.name, state: t.state, error: t.error ?? null, label: row.label,
    size, total_size: t.meta?.length ?? 0, original_size: originalSize(t), completed: done, progress: size > 0 ? done / size : 0,
    check_progress: t.checking ? t.checking.done / t.checking.total : null,
    extract_progress: extracting.length ? extracting.reduce((n, x) => n + x.done, 0) / Math.max(1, extracting.reduce((n, x) => n + x.total, 0)) : null,
    dl_speed_bps: speed, ul_speed_bps: moving ? t.up.speed : 0, downloaded: t.downloaded, uploaded: t.uploaded,
    ratio: t.uploaded / Math.max(1, t.downloaded || t.haveBytes),
    eta: t.state === 'DOWNLOADING' && speed > 0 ? Math.ceil((size - done) / speed) : null,
    peers_connected: ready.filter((p) => !p.isSeed).length, seeds_connected: ready.filter((p) => p.isSeed).length,
    peers_swarm: Math.max(0, ...working.map((x) => x.peers)), seeds_swarm: Math.max(0, ...working.map((x) => x.seeds)),
    swarm_availability: t.swarmAvailability,
    sequential: t.sequential, created_here: row.created_here, ul_limit_bps: t.upLimit.rate, dl_limit_bps: t.downLimit.rate,
    added_at: row.added_at, completed_at: row.completed_at,
  };
}

function originalSize(t: Entry['torrent']): number | null {
  const files = t.meta?.files.filter((_, i) => t.filePriority[i] > 0) ?? [];
  if (!files.some((f) => f.originalLength !== undefined)) return null;
  return files.reduce((n, f) => n + (f.originalLength ?? f.length), 0);
}

export function details(session: Session, e: Entry) {
  const t = e.torrent;
  return {
    ...summary(e), save_path: t.savePath, magnet: session.magnet(t),
    piece_length: t.meta?.pieceLength ?? 0, piece_count: t.meta?.pieceCount ?? 0, pieces_have: t.pieces?.have.count ?? 0,
    comment: t.meta?.comment ?? '', created_by: t.meta?.createdBy ?? '',
    creation_date: t.meta?.creationDate ? new Date(t.meta.creationDate * 1000) : null,
    private: t.meta?.private ?? false, wasted: t.wasted, hash_failures: t.hashFailures, file_count: t.meta?.files.length ?? 0,
    selection_strategy: t.pieces?.strategy.name ?? '', endgame: t.pieces?.endgame ?? false,
  };
}

export function files({ torrent: t, extractions }: Entry) {
  return (t.meta?.files ?? []).map((f, i) => {
    const [first, last] = t.storage!.piecesOf(i);
    const x = extractions.get(i);
    return {
      index: i, path: f.path.join('/'), size: f.length, original_size: f.originalLength ?? null, done: t.fileDone[i],
      priority: t.filePriority[i], first_piece: first, pieces: f.length > 0 ? last - first + 1 : 0,
      extraction: x ? { state: x.state, progress: x.total ? x.done / x.total : 0, error: x.error ?? null } : null,
    };
  });
}

export function peers({ torrent: t }: Entry) {
  return [...t.peers].filter((p) => p.ready).map((p) => ({
    ip: p.host, port: p.remoteListenPort ?? p.port, client: p.client, progress: p.progress,
    // Same letters as desktop clients: capital = transferring, small = wanted but choked.
    flags: [
      p.amInterested ? (p.peerChoking ? 'd' : 'D') : '', p.peerInterested ? (p.amChoking ? 'u' : 'U') : '',
      p.snubbed ? 'S' : '', p.parole ? 'P' : '', p.outgoing ? '' : 'I',
    ].join(''),
    dl_speed_bps: p.downSpeed, ul_speed_bps: p.upSpeed, downloaded: p.down.total, uploaded: p.up.total,
    requests: p.inflight.size,
  }));
}

export function trackers({ torrent: t }: Entry) {
  const inSeconds = (at: number): number => Math.max(0, Math.round((at - Date.now()) / 1000));
  return {
    trackers: t.trackers.map((x) => ({ url: x.url, status: x.status, message: x.message, seeds: x.seeds, peers: x.peers, next_in: inSeconds(x.nextAt) })),
    dht: { status: t.meta?.private ? 'disabled' : t.dhtStatus.message || 'waiting', peers: t.dhtStatus.peers, next_in: inSeconds(t.dhtStatus.nextAt) },
  };
}

/** Bitmaps as base64: one bit per piece we have, one byte per piece for availability (capped at 255). */
export function pieces({ torrent: t }: Entry) {
  if (!t.pieces) return { count: 0, have: '', availability: '', partial: [] };
  return {
    count: t.pieces.have.size,
    have: t.pieces.have.bytes.toString('base64'),
    availability: Buffer.from(Array.from(t.pieces.availability, (n) => Math.min(255, n))).toString('base64'),
    partial: [...t.pieces.partial.values()].map((p) => ({ index: p.index, received: p.receivedCount, blocks: p.received.length })),
  };
}
