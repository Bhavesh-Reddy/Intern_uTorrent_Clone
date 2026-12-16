import { MongoClient } from 'mongodb';
import { config } from './config.js';
import { Dht } from './discovery/dht.js';
import { TrackerServer } from './tracker/server.js';
import { SwarmStore } from './tracker/swarm-store.js';

const mongo = new MongoClient(config.mongoUrl, { serverSelectionTimeoutMS: 5000 });
await mongo.connect().catch((e: Error) => { console.error(`Cannot reach MongoDB at ${config.mongoUrl}: ${e.message}`); process.exit(1); });

const log = (line: string): void => console.log(`${new Date().toISOString().slice(11, 19)} ${line}`);
const tracker = new TrackerServer(await SwarmStore.open(mongo.db(config.tracker.mongoDatabase)), config.tracker.interval, log);
await tracker.listen(config.tracker.port, config.bindAddress);

// A node everybody knows, so that clients can find each other even without the tracker.
const dht = new Dht([]);
await dht.listen(config.tracker.dhtPort, config.bindAddress);

console.log(`Tracker        udp+http ${config.bindAddress}:${config.tracker.port}`);
console.log(`DHT bootstrap  udp      ${config.bindAddress}:${config.tracker.dhtPort}`);

const shutdown = async (): Promise<void> => { tracker.close(); dht.close(); await mongo.close(); process.exit(0); };
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
process.on('message', (m) => { if (m === 'shutdown') void shutdown(); });
process.on('disconnect', () => { void shutdown(); }); // the launcher itself was closed
