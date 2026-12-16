import { Signal, effect, signal } from '@angular/core';

/** Reloads a value every `ms` while the component is alive, and at once when the key changes. */
export function poll<T>(key: () => string | undefined, load: (key: string) => Promise<T>, ms = 1000): Signal<T | undefined> {
  const value = signal<T | undefined>(undefined);
  effect((onCleanup) => {
    const k = key();
    let alive = true, timer = 0;
    value.set(undefined);
    const run = async (): Promise<void> => {
      const next = await load(k!).catch(() => undefined);
      if (!alive) return; // another torrent was selected while this request was running
      if (next !== undefined) value.set(next);
      timer = window.setTimeout(run, ms);
    };
    if (k !== undefined) void run();
    onCleanup(() => { alive = false; clearTimeout(timer); });
  });
  return value.asReadonly();
}
