// Starts the tracker and several independent clients on this computer.
//   npm start             tracker + 2 clients
//   npm start -- 3        tracker + 3 clients
import { fork } from 'node:child_process';
import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const dist = fileURLToPath(new URL('../server/dist/src/', import.meta.url));
if (!existsSync(dist)) { console.error('Run "npm run setup" first.'); process.exit(1); }

const count = Number(process.argv[2] ?? 2);
if (!Number.isInteger(count) || count < 1 || count > 10) { console.error('The number of clients must be from 1 to 10.'); process.exit(1); }

const children = new Set();
let stopping = false;

function launch(script, env = {}) {
  const child = fork(dist + script, { env: { ...process.env, ...env } });
  children.add(child);
  child.on('exit', (code) => {
    children.delete(child);
    if (!stopping) { console.error(`${env.NODE_NAME ?? 'tracker'} stopped unexpectedly (code ${code}).`); stop(1); }
  });
}

function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  for (const c of children) if (c.connected) c.send('shutdown');
  setInterval(() => { if (children.size === 0) process.exit(code); }, 100);
  setTimeout(() => { for (const c of children) c.kill(); process.exit(code); }, 15_000);
}
process.on('SIGINT', () => stop());
process.on('SIGTERM', () => stop());

launch('tracker-main.js');
for (let i = 1; i <= count; i++) {
  launch('main.js', { NODE_NAME: `peer${i}`, API_PORT: String(3000 + i), PEER_PORT: String(6880 + i) });
}
