# System Design: uTorrent (BitTorrent P2P Ecosystem)

---

## 1. Problem Statement

Distributing massive files (such as OS images, datasets, and multimedia) using a traditional client-server architecture creates severe bandwidth bottlenecks, high infrastructure costs, and single points of failure. **uTorrent** solves this by implementing a lightweight, decentralized Peer-to-Peer (P2P) file-sharing ecosystem based on the **BitTorrent protocol**.

Instead of downloading an entire file from a central server, clients split files into small cryptographic chunks (pieces) and simultaneously download and upload those chunks across a distributed mesh of peers ("swarms"). The primary architectural challenge is coordinating millions of untrusted, churn-prone consumer nodes with minimal CPU/RAM overhead (< 50 MB RAM) while maintaining high throughput, data integrity, and network fairness.

---

## 2. System Requirements

### Functional Requirements
* **Torrent Creation & Parsing:** Generate `.torrent` metadata files (Bencoded dictionaries) and resolve Magnet URIs (`urn:btih`) dynamically via metadata exchange (BEP-9).
* **Multi-Source Peer Discovery:** Locate swarm participants via HTTP/UDP Trackers, Kademlia Distributed Hash Tables (DHT), Peer Exchange (PEX), and Local Peer Discovery (LPD).
* **Concurrent Multi-Peer Transfer:** Download 16 KB sub-piece blocks from multiple peers simultaneously while seeding verified pieces back to the swarm.
* **Cryptographic Integrity Verification:** Verify every completed piece against SHA-1 (v1) or SHA-256 (v2) hashes before writing to permanent state or advertising availability.
* **Traffic Shaping & Congestion Control:** Enforce global/per-torrent rate limits and yield last-mile bandwidth to interactive traffic via uTP/LEDBAT.
* **Session Lifecycle & Persistence:** Pause, resume, prioritize individual files in multi-file torrents, and recover state without re-hashing existing disk data.
* **NAT Traversal:** Automatically configure port mappings via UPnP/NAT-PMP and establish peer connections across NATs via UDP hole punching.

### Non-Functional Requirements
* **Ultra-Low Footprint:** Consume minimal memory (< 50 MB RAM) and low CPU (< 2% idle) to run unobtrusively on consumer devices.
* **High Throughput & Low Latency:** Saturate multi-gigabit network links without causing router bufferbloat.
* **Byzantine Fault Tolerance:** Detect, isolate, and ban malicious peers sending corrupted data or poisoning DHT routing tables.
* **Massive Horizontal Scalability:** Scale organically as swarm size grows—more leechers add more upload capacity to the ecosystem.
* **High Availability & Resilience:** Survive tracker outages via trackerless DHT and PEX fallbacks.

---

## 3. Capacity Estimation

Assume a global BitTorrent/uTorrent ecosystem scale with **50 Million Daily Active Users (DAU)**, **5 Million concurrent active swarms**, and an average torrent payload size of **4 GB** (with support for massive **50 GB+** swarms).

### 3.1 Storage Estimation
* **Client-Side Storage (Per 50 GB Torrent with 2 MB Pieces):**
  * Total pieces: $50\text{ GB} / 2\text{ MB} = 25,600\text{ pieces}$.
  * SHA-1 hash list in `.torrent` metadata: $25,600 \times 20\text{ bytes} = 512\text{ KB}$.
  * Fast-resume state file (`.resume`): Bitfield ($3.2\text{ KB}$) + file timestamps + active peer cache $\approx 15\text{ KB}$.
* **Tracker / Indexer Storage (Centralized Coordination Metadata):**
  * Each active swarm stores an `info_hash` (20 bytes) + peer list (`6 bytes` per IPv4 peer: 4-byte IP + 2-byte port).
  * For 5M swarms averaging 100 peers each: $5 \times 10^6 \times (20 + 600\text{ bytes}) \approx \mathbf{3.1\text{ GB}}$ total RAM across tracker clusters (fits entirely in memory).

### 3.2 Bandwidth Estimation
* **Client Edge Bandwidth (Single 1 Gbps Node):**
  * Maximum goodput: $\approx 115\text{ MB/s}$ download + $115\text{ MB/s}$ upload.
  * Protocol framing overhead (4-byte length prefixes, `HAVE`, `REQUEST`, `PIECE` headers): $\approx 1.5\%$ of payload ($\sim 1.7\text{ MB/s}$).
* **Global Ecosystem P2P Bandwidth:**
  * If 10M concurrent peers transfer at an average of $2\text{ MB/s}$: $10^7 \times 2\text{ MB/s} = \mathbf{20\text{ TB/s}}$ of aggregate data transfer—handled **99.9%+ edge-to-edge** without central servers.
* **Central Tracker Control-Plane Bandwidth:**
  * Each UDP `announce` request/response pair is $\approx 200\text{ bytes}$ total. At 300k RPS, total tracker bandwidth is only $\approx \mathbf{60\text{ MB/s}}$ ($\sim 480\text{ Mbps}$).

### 3.3 Server Estimation
Because uTorrent relies on decentralized P2P and DHT, zero content-delivery servers are required. Infrastructure is limited to lightweight stateless **UDP/HTTP Trackers** and **DHT Bootstrap Nodes**:
* **Tracker Fleet:** A single tuned C++/Rust UDP tracker instance handles ~100,000 RPS. For 300k peak RPS + redundancy: **6 to 8 stateless Tracker nodes** behind Anycast DNS/UDP load balancers.
* **DHT Bootstrap Nodes:** **4 globally distributed Anycast UDP nodes** handling initial `find_node` bootstrap queries.

### 3.4 Requests Per Second (RPS) Estimation
* **Tracker Announce RPS:**
  * 50M DAU, with ~15M concurrent active clients announcing every 30 minutes ($1,800\text{ seconds}$):
  * $$\text{Average Announce RPS} = \frac{15,000,000}{1,800} \approx \mathbf{8,333\text{ RPS}}$$ (or $\sim 25,000\text{ RPS}$ if each client runs 3 active torrents).
  * **Peak RPS (3x burst during viral releases):** $\approx \mathbf{75,000\text{ to }100,000\text{ RPS}}$.
* **Client-Level P2P Message RPS (Per Active Node):**
  * Downloading at $100\text{ MB/s}$ using 16 KB blocks requires $\frac{100\text{ MB/s}}{16\text{ KB}} = \mathbf{6,400\text{ PIECE messages/sec}}$ and $6,400\text{ REQUEST messages/sec}$ ($\sim 12.8\text{k}$ wire frames/sec per heavy client).

---

## 4. High-Level Design (HLD)

### Core Components
1. **uTorrent Client Engine (Edge Node):** Single-process native engine containing the Event-Driven Network Loop, Piece Selection Engine, Choking Scheduler, and Async Disk I/O Manager.
2. **HTTP/UDP Trackers (Control Plane):** Stateless indexers mapping `info_hash` keys to active swarm `IP:Port` peer lists.
3. **Kademlia DHT Network (Decentralized Control Plane):** Overlay network of millions of uTorrent nodes forming a distributed key-value routing table using 160-bit XOR distance metrics.
4. **Peer Swarm Mesh (Data Plane):** Direct TCP and uTP (UDP + LEDBAT) bidirectional connections exchanging 16 KB content blocks.

### Architecture Diagram

```text
+---------------------------------------------------------------------------------------------------+
|  [uTorrent DESKTOP / MOBILE CLIENT]  ::  #222629 (Dark Slate)  &  #68B82E (uTorrent Leaf Green)    |
|                                                                                                   |
|  +-----------------------+    +-------------------------+    +---------------------------------+  |
|  |   Session Manager     |    |     Piece Manager       |    |        Disk I/O & Crypto        |  |
|  |  - Torrent Lifecycle  |<-->|  - Rarest-First Queue   |<-->|  - 32MB Write Coalescing Cache  |  |
|  |  - Tit-for-Tat Choker |    |  - Bitfield & Availability|  |  - SHA-1 / SHA-256 Thread Pool  |  |
|  |  - Token Bucket QoS   |    |  - Endgame & Blame Track|    |  - .resume Fast-State Manager   |  |
|  +-----------+-----------+    +------------+------------+    +----------------+----------------+  |
|              |                             |                                  |                   |
|              +-----------------------------+----------------------------------+                   |
|                                            |                                                      |
|  +-----------------------------------------v---------------------------------------------------+  |
|  |                 NON-BLOCKING NETWORK MULTIPLEXER (epoll / IOCP / kqueue)                    |  |
|  |  +------------------------+   +------------------------+   +-----------------------------+  |  |
|  |  | Tracker Client Module  |   | Kademlia DHT Engine    |   | Peer Wire Protocol Stack    |  |  |
|  |  | (HTTP/S & UDP BEP-15)  |   | (KRPC / UDP / BEP-5)   |   | (TCP + uTP/LEDBAT + MSE/PE) |  |  |
|  |  +-----------+------------+   +-----------+------------+   +--------------+--------------+  |  |
|  +--------------|----------------------------|-------------------------------|-----------------+  |
+-----------------|----------------------------|-------------------------------|--------------------+
                  | (1) Announce               | (2) Iterative                 | (3) Wire Handshake
                  |     info_hash              |     get_peers(XOR)            |     & 16KB Blocks
                  v                            v                               v
       +---------------------+      +---------------------+      +-------------------------------+
       |  HTTP / UDP Tracker |      |  Kademlia DHT Mesh  |      |      Swarm Peers (Mesh)       |
       |  [Central Indexer]  |      |  [Decentralized DB] |      |  [Seeders & Leechers]         |
       +---------------------+      +---------------------+      +-------------------------------+
```

### Data Flow & Request Flow

#### 1. Peer Discovery & Swarm Join Flow
1. User loads a `.torrent` file or Magnet link; client computes/extracts the 20-byte `info_hash`.
2. **Tracker Path:** Client sends a UDP `Connect` $\rightarrow$ `Announce` packet with `info_hash` and listening port; Tracker returns a compact binary list of 50–200 peer `IP:Port` pairs.
3. **DHT Path (Parallel):** Client queries closest known nodes in its Kademlia routing table via `get_peers(info_hash)` iteratively until converging on nodes storing peer endpoints, then sends `announce_peer`.
4. **Metadata Resolution (Magnet Only):** Client connects to discovered peers, negotiates BEP-10 extensions, and fetches the `info` dictionary via BEP-9 (`ut_metadata`) until $\text{SHA1}(\text{info}) == \text{info\_hash}$.

#### 2. P2P Data Transfer Flow
1. **Handshake & State Sync:** Client opens TCP/uTP sockets to peers, exchanges 68-byte BitTorrent handshakes, and receives each peer's `BITFIELD`.
2. **Interest & Unchoking:** Client sees peer $P$ has missing pieces and sends `INTERESTED`. Peer $P$'s Tit-for-Tat scheduler unchokes the client (`UNCHOKE`).
3. **Pipelined Block Transfer:** Client's `PieceManager` selects the rarest piece and pipelines 16–64 `REQUEST(piece_idx, offset, 16KB)` messages. Peer $P$ streams back `PIECE` messages.
4. **Verify & Broadcast:** Once all blocks for `piece_idx` arrive in the RAM cache, a worker thread verifies its SHA-1 hash, flushes the full piece sequentially to disk, and broadcasts `HAVE(piece_idx)` to all connected peers.

### Tech Stack
* **Core Client Engine:** **C++20** (for deterministic memory layout, zero garbage collection pauses, and low RAM footprint) or **Rust**.
* **Network Event Loop:** **epoll** (Linux), **IOCP** (Windows), **kqueue** (macOS), **io_uring** (modern Linux async disk/net I/O).
* **Transport Protocols:** **uTP (BEP-29)** over UDP with **LEDBAT** congestion control + fallback **TCP**, wrapped in **MSE/PE (RC4 + Diffie-Hellman)** obfuscation.
* **Serialization:** **Bencode** (for `.torrent`, DHT KRPC, `.resume` files) and big-endian binary framing (for Peer Wire & UDP Trackers).
* **Cryptography:** **OpenSSL / BoringSSL / hardware SHA-NI intrinsics** for high-speed SHA-1/SHA-256 hashing.
* **UI Layer:** Decoupled lightweight native GUI (Win32/Cocoa) or embedded WebUI communicating with the C++ core over local JSON-RPC.

---

## 5. Data Model Design

Since uTorrent is an edge-heavy P2P system, its data models exist as **standardized wire/file structures** (Bencoded & binary) and **in-memory/tracker schemas**.

### 1. `.torrent` Metainfo Schema (Bencoded Dictionary)
```json
{
  "announce": "udp://tracker.opentrackr.org:1337/announce",
  "announce-list": [["udp://tracker1:1337"], ["https://tracker2/announce"]],
  "creation date": 1735689600,
  "info": {
    "name": "ubuntu-26.04-desktop-amd64.iso",
    "piece length": 2097152,
    "pieces": "<concatenated 20-byte SHA-1 hashes for every 2MB piece>",
    "length": 5368709120
  }
}
```

### 2. Client Fast-Resume Persistence Schema (`.resume` Bencoded File)
Stored locally on disk to prevent re-hashing multi-gigabyte files upon client restart:
```json
{
  "info-hash": "<20-byte binary>",
  "bitfield": "<raw bitmask of verified pieces>",
  "unfinished": [
    { "piece": 412, "bitmask": "<bitmask of downloaded 16KB blocks>" }
  ],
  "file_sizes": [5368709120],
  "file_mtimes": [1735691200],
  "peers": "<compact 6-byte IP:Port cache of known good peers>",
  "clean_shutdown": 1
}
```

### 3. Tracker In-Memory Swarm Schema (Redis / Custom C++ Hash Table)
```sql
-- Logical representation of Tracker Swarm State (TTL = 45 mins per peer)
TABLE swarm_peers (
    info_hash       BINARY(20) NOT NULL,
    peer_id         BINARY(20) NOT NULL,
    ip_address      VARBINARY(16) NOT NULL, -- Supports IPv4 (4B) & IPv6 (16B)
    port            UINT16 NOT NULL,
    bytes_left      UINT64 NOT NULL,        -- 0 indicates Seeder
    last_announce   TIMESTAMP NOT NULL,
    PRIMARY KEY (info_hash, ip_address, port)
);
```

---

## 6. API Design

uTorrent exposes three distinct interfaces: **Client Local RPC API** (for WebUI/remote control), **Tracker Announce Protocol**, and **Peer Wire Protocol**.

### 1. Client Control REST / JSON-RPC API (WebUI & Automation)
* **Add Torrent / Magnet URI**
  * `POST /api/v1/torrents`
  * Request: `{ "uri": "magnet:?xt=urn:btih:...", "save_path": "/downloads", "sequential": false }`
  * Response (`201 Created`): `{ "info_hash": "a94a8fe5...", "status": "resolving_metadata" }`
* **List Active Swarms & Telemetry**
  * `GET /api/v1/torrents?filter=active`
  * Response (`200 OK`):
    ```json
    {
      "torrents": [
        {
          "info_hash": "a94a8fe5...",
          "name": "ubuntu-26.04.iso",
          "progress": 0.742,
          "dl_speed_bps": 48200000,
          "ul_speed_bps": 12400000,
          "peers_connected": 64,
          "swarm_availability": 14.5,
          "state": "DOWNLOADING"
        }
      ]
    }
    ```
* **Update Torrent State / Limits**
  * `PATCH /api/v1/torrents/{info_hash}`
  * Request: `{ "action": "pause" | "resume", "ul_limit_bps": 5242880 }`

### 2. UDP Tracker Announce Binary Frame (BEP-15)
* **Request (`98 bytes`):** `[connection_id: 8B][action=1: 4B][tx_id: 4B][info_hash: 20B][peer_id: 20B][downloaded: 8B][left: 8B][uploaded: 8B][event: 4B][ip: 4B][key: 4B][num_want: 4B][port: 2B]`
* **Response (`20 + 6*N bytes`):** `[action=1: 4B][tx_id: 4B][interval: 4B][leechers: 4B][seeders: 4B][compact_peers: 6*N bytes]`

### 3. Peer Wire Protocol Framing (BEP-3)
Every message after the 68-byte handshake is length-prefixed: `[length: uint32_be][msg_id: uint8][payload]`:
* `HAVE (id=4)`: `[piece_index: uint32_be]`
* `REQUEST (id=6)`: `[piece_index: uint32_be][begin_offset: uint32_be][length: uint32_be]`
* `PIECE (id=7)`: `[piece_index: uint32_be][begin_offset: uint32_be][block_data: bytes]`
* `CANCEL (id=8)`: `[piece_index: uint32_be][begin_offset: uint32_be][length: uint32_be]`

---

## 7. Low-Level Design (LLD) & SOLID Principles

### Core Classes & Interfaces (C++20)

```cpp
// Strategy Pattern Interface for Piece Selection (Rarest-First, Sequential, Endgame)
class IPieceSelectionStrategy {
public:
    virtual ~IPieceSelectionStrategy() = default;
    virtual std::optional<BlockRequest> select_next_block(
        const Bitfield& local_bf,
        const Bitfield& peer_bf,
        const std::vector<uint16_t>& availability,
        const std::unordered_map<uint32_t, PartialPiece>& in_flight) = 0;
};

// Concrete Rarest-First Strategy
class RarestFirstStrategy final : public IPieceSelectionStrategy {
public:
    std::optional<BlockRequest> select_next_block(
        const Bitfield& local_bf,
        const Bitfield& peer_bf,
        const std::vector<uint16_t>& availability,
        const std::unordered_map<uint32_t, PartialPiece>& in_flight) override;
};

// Transport Abstraction (Decouples PeerSession from TCP vs uTP)
class ITransportSocket {
public:
    virtual ~ITransportSocket() = default;
    virtual ssize_t read(std::span<uint8_t> buffer) = 0;
    virtual ssize_t write(std::span<const uint8_t> data) = 0;
    virtual void close() = 0;
};

// Token Bucket Rate Limiter
class TokenBucketLimiter {
public:
    TokenBucketLimiter(uint64_t rate_bps, uint64_t burst_bytes);
    size_t consume(size_t requested_bytes, uint64_t now_us);
private:
    uint64_t rate_bps_;
    uint64_t capacity_;
    double tokens_;
    uint64_t last_update_us_;
};

// Peer State Machine & Wire Framing
class PeerSession {
public:
    PeerSession(std::unique_ptr<ITransportSocket> socket, PeerId id, size_t num_pieces);
    void on_network_readable();
    void on_network_writable(TokenBucketLimiter& global_ul, TokenBucketLimiter& torrent_ul);
    void queue_request(const BlockRequest& req);
    void set_choked(bool choke);

private:
    std::unique_ptr<ITransportSocket> socket_;
    PeerId peer_id_;
    Bitfield remote_bitfield_;
    bool am_choking_{true}, am_interested_{false};
    bool peer_choking_{true}, peer_interested_{false};
    std::vector<uint8_t> in_buf_, out_buf_;
};

// Asynchronous Disk & Crypto Worker Engine
class AsyncDiskEngine {
public:
    void submit_block(Sha1Hash info_hash, uint32_t piece_idx, uint32_t offset,
                      std::shared_ptr<std::vector<uint8_t>> data);
    void verify_and_flush(Sha1Hash info_hash, uint32_t piece_idx, Sha1Hash expected,
                          std::function<void(bool)> on_complete);
};
```

### Application of SOLID Principles
1. **Single Responsibility Principle (SRP):** `PeerSession` strictly manages wire framing and peer choke states; `PieceManager` manages block availability and selection; `AsyncDiskEngine` handles file offsets, caching, and SHA hashing.
2. **Open/Closed Principle (OCP):** Piece selection algorithms implement `IPieceSelectionStrategy`. Adding **Sequential Streaming** or **Super-Seeding (BEP-16)** requires adding a new strategy class without modifying `SwarmManager` or `PeerSession`.
3. **Liskov Substitution Principle (LSP):** `TcpSocket` and `UtpSocket` both inherit from `ITransportSocket`, allowing `PeerSession` to operate identically regardless of whether the underlying transport is kernel TCP or userspace UDP/LEDBAT.
4. **Interface Segregation Principle (ISP):** Peer discovery providers are split into clean, focused interfaces (`ITrackerAnnouncer`, `IDhtNode`, `IPexHandler`) rather than a monolithic discovery interface.
5. **Dependency Inversion Principle (DIP):** High-level `SwarmManager` depends on abstractions (`ITransportSocket`, `IPieceSelectionStrategy`, `IDiskStorage`) injected at construction, enabling deterministic unit testing with simulated in-memory networks and virtual disks.

---

## 8. Scalability & Performance

* **Request Pipelining (Bandwidth-Delay Product Scaling):** Sending one 16 KB `REQUEST` and waiting for a `PIECE` over a 100 ms RTT link limits speed to $160\text{ KB/s}$. uTorrent dynamically scales the outbound request pipeline depth per peer based on measured throughput and RTT:
  $$\text{depth} = \text{clamp}\left(\frac{\text{rate} \times \text{RTT}}{16\text{ KB}}, \; 4, \; 128\right)$$
  This keeps the network pipe saturated across high-latency links.
* **Write Coalescing & Sequential Flushing:** Incoming 16 KB blocks arrive out-of-order from dozens of peers. Instead of issuing random 16 KB disk writes (which devastates HDD IOPS), uTorrent buffers blocks in an in-memory staging cache and flushes entire verified pieces (1–4 MB) in single sequential `pwritev()` calls.
* **LEDBAT Congestion Control (uTP):** By measuring microsecond one-way packet delay variations, uTP detects router buffer queues filling up before packet loss occurs and throttles its congestion window, allowing uTorrent to run at maximum speed in the background without degrading VoIP, gaming, or web browsing.
* **Zero-Copy Pooled Buffers:** Network reads allocate 16 KB slabs from a pre-allocated ring buffer pool; ownership of the `std::shared_ptr` buffer passes directly from the network thread to the disk cache and SHA-1 worker thread without `memcpy`.

---

## 9. Bottlenecks & Improvements

| Bottleneck / Edge Case | Root Cause | Production Mitigation & Architectural Improvement |
| :--- | :--- | :--- |
| **Poisoned / Corrupted Pieces** | A malicious peer injects bad bytes into a 4 MB piece shared by 50 honest peers, causing SHA-1 failure. | **Block-Level Blame & Parole Mode:** Track which `PeerId` sent each 16 KB block. On hash failure, place contributors in *Parole Mode*—download an entire next piece exclusively from one suspect peer to isolate and ban the exact attacker. |
| **HDD Disk I/O Thrashing** | Simultaneous random 16 KB reads (seeding) and writes (leeching) saturate mechanical disk head seeks. | **ARC/LRU Read Cache + Pre-allocation:** Serve hot pieces from RAM cache, prefetch entire pieces on block 0 reads, and use `fallocate()` / `SetFileValidData()` on start to prevent filesystem fragmentation. |
| **ISP Deep Packet Inspection (DPI)** | ISPs identify cleartext BitTorrent handshakes and throttle or reset P2P connections. | **Message Stream Encryption (MSE/PE):** Negotiate an unauthenticated 768-bit Diffie-Hellman key exchange with random padding and RC4 stream encryption to obfuscate protocol signatures. |
| **DHT Sybil & Eclipse Attacks** | Attackers generate millions of Node IDs close to a target `info_hash` to hijack peer discovery. | **BEP-42 Node ID Restriction:** Enforce `CRC32C(masked_IP \| rand)` prefix matching in Node IDs, cryptographically tying DHT routing identities to IP ownership. |
| **The "Last Piece" Straggler Problem** | At 99.9% completion, the final few blocks are requested from a slow peer that stalls. | **Endgame Mode:** Broadcast `REQUEST` for all remaining missing blocks to *all* unchoked peers simultaneously, sending `CANCEL` frames the instant the first copy arrives. |

---

## 10. Activity Diagrams (UML)

### UML Activity Diagram 1: Piece Download, Verification & Seeding Lifecycle

```text
  ( Start: Peer Unchokes Client )
                 |
                 v
  +-----------------------------+
  | Select Missing 16KB Block   |
  | (Random-First/Rarest-First) |
  +--------------+--------------+
                 |
                 v
  +-----------------------------+
  | Pipeline REQUEST(idx,off,16K)|
  +--------------+--------------+
                 |
                 v
  +-----------------------------+
  | Receive PIECE Payload into  |
  | Pooled 16KB RAM Slab Buffer |
  +--------------+--------------+
                 |
                 v
         < All Blocks for >
         < Piece Arrived? > -----[ No ]-----> ( Loop Back to Select Next Block )
                 |
               [ Yes ]
                 |
                 v
  +-----------------------------+
  | Dispatch to Worker Pool:    |
  | Compute SHA-1 / SHA-256     |
  +--------------+--------------+
                 |
                 v
          < Hash Matches >
          < .torrent?    > -----[ No ]-----> +----------------------------------+
                 |                           | Discard Piece, Trigger Parole    |
               [ Yes ]                       | Mode Blame Tracking, Re-queue    |
                 |                           +----------------+-----------------+
                 v                                            |
  +-----------------------------+                             |
  | Sequential Async Disk Flush |                             v
  | (pwritev) & Set Bitfield=1  |              ( Loop Back to Select Next Block )
  +--------------+--------------+
                 |
                 v
  +-----------------------------+
  | Broadcast HAVE(piece_idx)   |
  | to All Connected Peers      |
  +--------------+--------------+
                 |
                 v
  ( End / Continue Swarm Loop )
```

### UML Activity Diagram 2: Tit-for-Tat Choking & Unchoking Scheduler (10s / 30s Cycle)

```text
  ( Start: 10-Second Scheduler Tick )
                 |
                 v
  +-----------------------------+
  | Filter All Connected Peers  |
  | Where peer_interested==true |
  | AND is_snubbed == false     |
  +--------------+--------------+
                 |
                 v
         < Is Client >
         < Seeding?  >
          /         \
       [ Yes ]     [ No (Leeching) ]
        /             \
       v               v
+--------------+  +--------------------+
| Sort Peers   |  | Sort Peers by      |
| by Our Upload|  | Their Download Rate|
| Rate to Them |  | to Us (Tit-for-Tat)|
+------+-------+  +---------+----------+
        \                   /
         v                 v
  +-----------------------------+
  | Select Top (N - 1) Peers    |
  | for Regular Unchoke Slots   |
  +--------------+--------------+
                 |
                 v
         < Is Tick % 3 == 0? >
         < (Every 30 Seconds) > -----[ No ]-----> [ Retain Previous Optimistic Peer ]
                 |                                                |
               [ Yes ]                                            |
                 |                                                |
                 v                                                |
  +-----------------------------+                                 |
  | Pick 1 Random Choked &      |                                 |
  | Interested Peer (3x Weight  |                                 |
  | for Newly Connected Peers)  |                                 |
  +--------------+--------------+                                 |
                 |                                                |
                 +-----------------------+------------------------+
                                         |
                                         v
                          +-----------------------------+
                          | Send UNCHOKE to Selected N  |
                          | Peers; Send CHOKE to Others |
                          +--------------+--------------+
                                         |
                                         v
                          ( End: Sleep Until Next 10s Tick )
```