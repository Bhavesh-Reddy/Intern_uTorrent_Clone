# uTorrent Clone

A BitTorrent client with a web interface modelled on uTorrent. It compresses a file, splits it into
verified pieces, shares it through a magnet link, and lets the other side download all of it or only
the files it wants.

The BitTorrent engine (wire protocol, trackers, DHT, piece selection, choking) is written from scratch
in `server/src`. No torrent library is used.

| Part | Technology |
|---|---|
| Web interface | Angular 19 |
| Client, tracker, compression | Node.js 20, TypeScript |
| Torrents, files, trackers, jobs, settings | MySQL / MariaDB |
| Metadata, piece history, logs, speed samples, tracker swarm | MongoDB |

## Running it

Requirements: Node.js 20, a running MySQL or MariaDB, and a running MongoDB.

1. Copy `.env.example` to `.env` and set the database connection. The example uses MariaDB on port 3307
   with user `root` and no password. Databases and tables are created automatically.
2. `npm run setup` (once: installs packages and builds)
3. `npm start`

This starts a tracker and two independent clients on the same computer:

| | Web interface | Peer port | MySQL and MongoDB database |
|---|---|---|---|
| peer1 | http://localhost:3001 | 6881 | `utorrent_peer1` |
| peer2 | http://localhost:3002 | 6882 | `utorrent_peer2` |
| tracker | | 6969 (UDP and HTTP), 6970 (DHT) | `utorrent_tracker` (MongoDB) |

`npm start -- 3` starts three clients. Press Ctrl+C to stop.

## Demonstration

### 1. Generate the data

    npm run generate -- --size 20GB --ratio 20 --out samples/sample-20gb.bin
    npm run generate -- --size 2GB --episodes 6 --out "samples/My Series"

The first command writes one 20 GB file. The second writes a folder with six episodes.

### 2. Compress and share (peer1)

1. File > Create New Torrent.
2. Browse to the file or folder. *Browse* reads it where it is. *Upload* sends a copy through the
   browser first, so for a 20 GB file Browse is faster and needs less disk space.
3. Create. The dialog shows the compression ratio and then the hashing progress.
4. Copy Magnet URI.

### 3. Download with the magnet link (peer2)

1. File > Add Torrent from URL, then paste the link.
2. The file list is not in the link. It appears once peer1 has sent it.
3. Select None, tick one episode, OK.
4. Watch the Pieces tab: only the pieces of that episode turn green.
5. The finished file is extracted automatically next to the `.gz`.

To get another episode later, right-click it in the Files tab and choose Normal Priority. A lower
download limit (Options > Preferences) makes the process slow enough to follow.

## How it works

### Compression

A file is cut into chunks of 4 MB. Worker threads compress the chunks in parallel, each into its own
gzip block, and the blocks are written in order. Every block stores its own compressed and original
size, so decompression can also run in parallel. The result is a normal `.gz` file that 7-Zip and
`gunzip` can open.

Each file of a folder is compressed separately. If a whole series were one archive, nobody could
extract episode 3 without downloading everything before it.

Compression removes repetition, so the ratio depends on the data. The generator produces data that
compresses about 20:1. Videos, photos and zip files are already compressed and hardly shrink.
Compressing the result again does not help either, which this shows:

    npm run compress -- samples/file.bin --passes 3

### Pieces and blocks

The compressed data is treated as one long byte sequence and cut into equal pieces. Their size depends
on the total (16 kB for small torrents). The SHA-1 hash of every piece goes into the metadata.

A piece is requested in blocks of 16 kB, possibly from several peers at once. When all its blocks have
arrived, the piece is hashed. If the hash matches, the piece is written and offered to others. If not,
it is discarded and downloaded again, and a peer that sent bad data is banned.

Chunks and pieces are different things. Chunks belong to compression, pieces to the transfer.

### Magnet links

    magnet:?xt=urn:btih:<info-hash>&dn=<name>&tr=<tracker>&tr=<tracker>

The link contains no data and no file list. The info-hash is the SHA-1 of the metadata (names, sizes
and piece hashes). Adding a link does the following:

1. Ask the trackers and the DHT who has this info-hash.
2. Connect to those peers and request the metadata (BEP-9).
3. Hash what arrived. If it does not equal the info-hash, it is false and is rejected.
4. The metadata holds the hash of every piece, so from here all data can be verified as well.

One 20-byte hash therefore protects the whole download, even though it comes from strangers.

### One file out of many

Each file covers a known range of pieces. Pieces of unselected files get priority 0 and are never
requested. A piece on the border between two files is needed whole to check its hash, so the few bytes
that belong to the unselected file are kept in the state folder, not in the download folder.

### Choosing pieces and peers

- **Rarest first**: pieces that few peers have are fetched first, so they do not disappear. Sequential
  order is available for each torrent.
- **Tit-for-tat**: every 10 seconds the peers that give the most get the upload slots. One extra slot
  rotates every 30 seconds so that new peers get a chance.
- **Endgame**: the last blocks are requested from several peers, and the slower copies are cancelled.

## Code map

| Folder | Contents |
|---|---|
| `server/src/bencode`, `torrent` | .torrent format, info-hash, magnet links |
| `server/src/engine` | Peer connections, piece selection, choking, storage, speed limits |
| `server/src/discovery` | Tracker client (UDP, HTTP), DHT |
| `server/src/tracker` | Tracker server |
| `server/src/compression` | Chunked gzip and worker threads |
| `server/src/api`, `db` | REST API with live updates, MySQL and MongoDB access |
| `server/src/tools` | Command line programs: generate, compress, decompress |
| `client/src/app` | Angular interface |

`npm test` runs the tests. They start real clients and trackers on local ports.

### Differences from the design document

`utorrent_system_design.md` describes a C++ client. The classes and their responsibilities were kept,
with these changes:

- Node.js instead of C++20. Hashing and compression run outside the main thread.
- The tracker keeps its swarms in MongoDB with an expiry index instead of Redis.
- MySQL and MongoDB hold what the desktop client keeps in its own files. Piece progress stays in
  `.resume` files as designed.

Not implemented: uTP, encrypted connections, automatic router port forwarding, local peer discovery,
and BitTorrent v2 hashes.

## Using two computers

By default everything listens on 127.0.0.1 and is invisible to the network. To exchange data between
computers in the same network, set on each one in `.env`:

- `BIND_ADDRESS=0.0.0.0`
- in `TRACKERS` and `DHT_BOOTSTRAP`, the address of the computer that runs the tracker instead of 127.0.0.1

Allow ports 6881, 6882, 6969 and 6970 in the firewall. The web interface has no login, so it always
stays limited to the computer it runs on.

## Notes

- Downloads are stored in `data/<client>/downloads`, compressed files being shared in
  `data/<client>/shared`. Sharing a 20 GB file and downloading it on the same computer needs about
  42 GB including the original.
- `npm audit` reports an advisory for the MongoDB driver. It concerns SRV addresses and OIDC login,
  which this project does not use.
