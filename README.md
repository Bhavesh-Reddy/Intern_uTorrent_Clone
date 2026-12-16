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

### Where the data is kept

- **MySQL**: torrents, their files and priorities, trackers, jobs and settings.
- **MongoDB**: torrent metadata, piece history, logs, speed samples and the tracker's list of peers.
  Everything except the metadata expires by itself after a while.
- **Disk**: the shared and downloaded files, and a small `.resume` file for each torrent that records
  which pieces are complete.

### Not implemented

uTP, encrypted connections, automatic router port forwarding, local peer discovery,
and BitTorrent v2 hashes.

## Using two computers

By default everything listens on 127.0.0.1 and is invisible to the network. To exchange data between
computers in the same network, set on each one in `.env`:

- `BIND_ADDRESS=0.0.0.0`
- in `TRACKERS` and `DHT_BOOTSTRAP`, the address of the computer that runs the tracker instead of 127.0.0.1

Allow ports 6881, 6882, 6969 and 6970 in the firewall. The client has no login, so its API always
stays limited to the computer it runs on.

## Deployment

Live address: https://utorrent-clone.vercel.app

The project has two halves, and only one of them is on the internet.

| Part | Where it runs | Why |
|---|---|---|
| Web interface (Angular) | Vercel | After the build it is only HTML, CSS and JavaScript files, which Vercel hands to the browser |
| Client, tracker, MySQL, MongoDB | Your own computer | They run all the time, keep TCP and UDP connections open and store files of many GB. Vercel does not offer that |

No containers are involved. Node.js, the databases and Jenkins run directly on the computer.

### What happens when the live address is opened

    1. browser  <--  Vercel                            the page: HTML, CSS, JavaScript
    2. browser  <->  http://localhost:3001             the client on the same computer (npm start)
    3. client   <->  tracker and other clients         BitTorrent

1. The browser downloads the page from Vercel. Vercel's work ends here.
2. The page now runs in the browser and calls the client on that same computer. The torrent list, the
   progress and every button use this connection.
3. The client does the real work: compressing, hashing, uploading and downloading.

Torrents, files and magnet links therefore never pass through Vercel. On a computer where the client is
not running, the page opens but shows "No client found". The interface at http://localhost:3001 is the
same one, delivered by the client instead of by Vercel, and works without internet access.

### Using the live address

1. Set `WEB_ORIGIN=https://utorrent-clone.vercel.app` in `.env` and run `npm start`.
2. Open the live address. Chrome asks whether the page may access the local network: allow it.
3. The page shows peer1. Add `?client=3002` to the address for peer2.

`WEB_ORIGIN` lets that address control the client, including reading and deleting files. Every other web
site is refused. Clear the setting before deleting the Vercel project, because someone else could then
take the name.

### How a new version gets there

Jenkins is a program that repeats the same steps for every change, so nobody has to deploy by hand. It
runs on your own computer too.

    git push  ->  GitHub  ->  Jenkins: Install, Build, Test, Deploy, Check  ->  Vercel

| Step | What happens |
|---|---|
| Detect | Jenkins asks GitHub every two minutes whether `main` has a new commit, and downloads it |
| Install | Downloads the packages of the server and the interface |
| Build | Compiles both. This finds type errors |
| Test | Runs `npm test` |
| Deploy | `vercel deploy --prod` sends the source code to Vercel. Vercel builds the interface and moves the live address to the new version |
| Check | Opens the live address and expects an answer without an error |

If a step fails, the following ones are skipped. When the tests fail, nothing is deployed and the live
site stays as it was. Vercel's own automatic deployment is switched off in `vercel.json`, because it
would publish a commit without waiting for the tests.

This updates only the interface on Vercel. For a change in the server, run `git pull`, `npm run setup`
and `npm start` on the computer where the client runs.

### Setting up Jenkins

1. `npm install --global vercel@latest`, then `vercel login`. Jenkins deploys with this sign-in. On a
   computer without one, set the environment variable `VERCEL_TOKEN` instead.
2. Fill in the Jenkins and Vercel lines of `.env`.
3. `npm run jenkins`, and keep the window open: commits are only noticed while Jenkins runs. The first
   run downloads Jenkins, Java 21 and the plugins to `JENKINS_DIR`. It requires Windows.
4. Open http://localhost:8090 and sign in as `admin`. The password is generated at the first start and
   stored in `JENKINS_DIR\secrets\JENKINS_ADMIN_PASSWORD`. To change it, edit that file and restart.

| File | Contents |
|---|---|
| `vercel.json` | How Vercel builds the interface |
| `Jenkinsfile` | The steps of the pipeline |
| `jenkins/casc.yaml` | Jenkins settings, user and job, applied at every start |
| `jenkins/plugins.txt` | Plugins |
| `scripts/jenkins.mjs` | Downloads and starts Jenkins |

Jenkins runs the code of every commit on `main` with the rights of the user who started it, so only
trusted people should be able to push there.

## Notes

- Downloads are stored in `data/<client>/downloads`, compressed files being shared in
  `data/<client>/shared`. Sharing a 20 GB file and downloading it on the same computer needs about
  42 GB including the original.
- `npm audit` reports an advisory for the MongoDB driver. It concerns SRV addresses and OIDC login,
  which this project does not use.
