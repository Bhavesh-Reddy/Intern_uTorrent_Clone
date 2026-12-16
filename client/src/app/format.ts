import { Pipe, PipeTransform } from '@angular/core';
import { Torrent } from './models';

const UNITS = ['B', 'kB', 'MB', 'GB', 'TB'];

export function formatBytes(n: number): string {
  let u = 0;
  while (n >= 1024 && u < UNITS.length - 1) { n /= 1024; u++; }
  return `${u === 0 ? n : n.toFixed(n >= 100 ? 0 : n >= 10 ? 1 : 2)} ${UNITS[u]}`;
}

export function formatDuration(s: number): string {
  const d = Math.floor(s / 86400), h = Math.floor(s / 3600) % 24, m = Math.floor(s / 60) % 60;
  if (d > 0) return `${d}d ${h}h`;
  if (h > 0) return `${h}h ${m}m`;
  return m > 0 ? `${m}m ${Math.floor(s) % 60}s` : `${Math.floor(s)}s`;
}

/** The text inside the progress bar. */
export function statusText(t: Torrent): string {
  const pct = (v: number): string => `${(Math.floor(v * 1000) / 10).toFixed(1)}%`;
  if (t.extract_progress !== null) return `Extracting ${pct(t.extract_progress)}`;
  switch (t.state) {
    case 'RESOLVING_METADATA': return 'Downloading metadata';
    case 'AWAITING_SELECTION': return 'Waiting for file selection';
    case 'CHECKING': return `Checked ${pct(t.check_progress ?? 0)}`;
    case 'DOWNLOADING': return t.seeds_connected + t.peers_connected === 0 ? `Connecting to peers ${pct(t.progress)}` : `Downloading ${pct(t.progress)}`;
    case 'SEEDING': return 'Seeding';
    case 'PAUSED': return `Paused ${pct(t.progress)}`;
    case 'STOPPED': return `Stopped ${pct(t.progress)}`;
    case 'FINISHED': return 'Finished';
    case 'ERROR': return `Error: ${t.error}`;
  }
}

@Pipe({ name: 'bytes', standalone: true })
export class BytesPipe implements PipeTransform {
  transform(n: number | null | undefined, blankZero = false): string { return n === null || n === undefined || (blankZero && n === 0) ? '' : formatBytes(n); }
}

@Pipe({ name: 'speed', standalone: true })
export class SpeedPipe implements PipeTransform {
  transform(n: number, blankZero = true): string { return n === 0 && blankZero ? '' : `${formatBytes(n)}/s`; }
}

@Pipe({ name: 'duration', standalone: true })
export class DurationPipe implements PipeTransform {
  transform(s: number | null | undefined): string { return s === null || s === undefined ? '' : formatDuration(s); }
}
