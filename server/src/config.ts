import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import dotenv from 'dotenv';

/** Repository root, three levels above dist/src/config.js. */
export const ROOT = resolve(fileURLToPath(new URL('../../../', import.meta.url)));
dotenv.config({ path: resolve(ROOT, '.env'), quiet: true });

const str = (k: string, d: string): string => process.env[k] ?? d;
const num = (k: string, d: number): number => {
  const v = Number(process.env[k] ?? d);
  if (!Number.isInteger(v) || v < 0) throw new Error(`${k} must be a whole number`);
  return v;
};
const list = (k: string, d: string): string[] => str(k, d).split(',').map((s) => s.trim()).filter(Boolean);

const webOrigins = list('WEB_ORIGIN', '');
for (const o of webOrigins) if (!URL.canParse(o) || new URL(o).origin !== o || !o.startsWith('https://')) throw new Error(`WEB_ORIGIN: "${o}" must look like https://name.vercel.app`);

const nodeName = str('NODE_NAME', 'peer1');
if (!/^[a-z0-9_]{1,32}$/.test(nodeName)) throw new Error('NODE_NAME may only contain a-z, 0-9 and _');

export const config = {
  nodeName,
  /** Address the web UI listens on. It has no login, so keep it on loopback. */
  apiHost: '127.0.0.1',
  apiPort: num('API_PORT', 3001),
  /** Addresses of the hosted interface. These pages get full control of this client. */
  webOrigins,
  /** Address for peer, tracker and DHT traffic. Use 0.0.0.0 to accept other computers. */
  bindAddress: str('BIND_ADDRESS', '127.0.0.1'),
  peerPort: num('PEER_PORT', 6881),
  dataDir: resolve(ROOT, str('DATA_DIR', 'data'), nodeName),
  trackers: list('TRACKERS', 'udp://127.0.0.1:6969/announce,http://127.0.0.1:6969/announce'),
  dhtBootstrap: list('DHT_BOOTSTRAP', '127.0.0.1:6970').map((s) => {
    const i = s.lastIndexOf(':');
    return { host: s.slice(0, i), port: Number(s.slice(i + 1)) };
  }),
  mysql: {
    host: str('MYSQL_HOST', '127.0.0.1'),
    port: num('MYSQL_PORT', 3306),
    user: str('MYSQL_USER', 'root'),
    password: str('MYSQL_PASSWORD', ''),
    database: `utorrent_${nodeName}`,
  },
  mongoUrl: str('MONGO_URL', 'mongodb://127.0.0.1:27017'),
  mongoDatabase: `utorrent_${nodeName}`,
  tracker: {
    port: num('TRACKER_PORT', 6969),
    dhtPort: num('TRACKER_DHT_PORT', 6970),
    interval: num('TRACKER_INTERVAL', 60),
    mongoDatabase: 'utorrent_tracker',
  },
};
