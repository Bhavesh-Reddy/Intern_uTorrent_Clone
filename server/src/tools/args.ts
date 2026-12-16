const UNITS: Record<string, number> = { b: 1, kb: 1024, mb: 1024 ** 2, gb: 1024 ** 3 };

export function parseSize(s: string): number {
  const m = /^(\d+(?:\.\d+)?)\s*([kmg]?b)?$/i.exec(s.trim());
  if (!m) throw new Error(`invalid size "${s}" (try 20GB, 500MB)`);
  return Math.round(Number(m[1]) * UNITS[(m[2] ?? 'b').toLowerCase()]);
}

export function formatSize(n: number): string {
  for (const [u, f] of [['GB', 1024 ** 3], ['MB', 1024 ** 2], ['KB', 1024]] as const) if (n >= f) return `${(n / f).toFixed(2)} ${u}`;
  return `${n} B`;
}

/** Redraws one console line at most four times a second. */
export function progressLine(label: string): (done: number, total: number, extra?: string) => void {
  const started = Date.now();
  let last = 0;
  return (done, total, extra = '') => {
    const now = Date.now();
    if (done < total && now - last < 250) return;
    last = now;
    const speed = done / Math.max(0.001, (now - started) / 1000);
    process.stdout.write(`\r${label}  ${((done / total) * 100).toFixed(1).padStart(5)}%  ${formatSize(done)} / ${formatSize(total)}  ${formatSize(speed)}/s ${extra}   `);
    if (done >= total) process.stdout.write('\n');
  };
}
