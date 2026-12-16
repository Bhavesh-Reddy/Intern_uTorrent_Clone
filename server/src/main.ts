import { createServer } from 'node:http';
import { join } from 'node:path';
import { createApi } from './api/server.js';
import { config, ROOT } from './config.js';
import { EventStore } from './db/mongo.js';
import { Repository } from './db/mysql.js';
import { Session } from './session.js';
import { UploadStore } from './uploads.js';

function giveUp(what: string): (e: Error) => never {
  return (e) => { console.error(`${what}: ${e.message}`); process.exit(1); };
}

const db = await Repository.open(config.mysql).catch(giveUp(`Cannot use MySQL at ${config.mysql.host}:${config.mysql.port} (check MYSQL_* in .env)`));
const events = await EventStore.open(config.mongoUrl, config.mongoDatabase).catch(giveUp(`Cannot use MongoDB at ${config.mongoUrl}`));
const session = new Session(config, db, events);
await session.start().catch(giveUp('Cannot start the client'));

const app = createApi({ session, db, events, uploads: new UploadStore(session.stagingDir), nodeName: config.nodeName, webOrigins: config.webOrigins, staticDir: join(ROOT, 'client/dist/client/browser') });
const http = createServer(app);
http.requestTimeout = 0; // large uploads legitimately take longer than five minutes
http.on('error', giveUp('Cannot start the web interface'));
http.listen(config.apiPort, config.apiHost, () => {
  console.log(`${config.nodeName.padEnd(14)} http://localhost:${config.apiPort}   peers ${config.bindAddress}:${config.peerPort}   database ${config.mysql.database}`);
});

let stopping = false;
async function shutdown(): Promise<void> {
  if (stopping) return;
  stopping = true;
  http.close();
  http.closeAllConnections();
  await session.close();
  await events.close();
  await db.close();
  process.exit(0);
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
// Windows has no SIGTERM for child processes, so the launcher asks by message.
process.on('message', (m) => { if (m === 'shutdown') void shutdown(); });
process.on('disconnect', () => { void shutdown(); }); // the launcher itself was closed
