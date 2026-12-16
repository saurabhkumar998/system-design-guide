# Design a P2P file transfer system

> Tier: More problems · Difficulty: medium · Concepts: [client-server vs P2P](../../concepts/01-foundations/client-server-vs-p2p.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md), [gossip](../../concepts/03-distributing-data/gossip.md), [network protocols](../../concepts/01-foundations/network-protocols.md)

**In one line:** a BitTorrent-style system that distributes large files to many users by splitting them into verified pieces that peers exchange with each other, so the original source uploads only a small share.

<!-- anim: p2p-swarm -->

## 1. Clarify requirements

**Functional**

- Publish a file (or folder) and get a small identifier (manifest or magnet link).
- Download from many peers at once; resume after interruption; verify integrity.
- Discover peers without a single central server (tracker optional, DHT fallback).
- Upload to others while downloading and after finishing (seeding).

**Non-functional**

- Files from MBs to hundreds of GB; swarms from a few peers to millions.
- Download speed should grow with swarm size; the origin's bandwidth should not.
- Work behind NATs and firewalls.
- Integrity: a malicious peer cannot corrupt the file.

**Out of scope:** content legality and moderation, paid CDN fallback (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Client-server time | 10K users × 4 GB from a 10 Gbit/s server | About 9 hours |
| P2P time | Each peer uploads at 20 Mbit/s | Swarm capacity 200 Gbit/s, about 30 minutes |
| Pieces | 4 GB ÷ 1 MB pieces | 4,096 pieces, 32-byte hash each = 128 KB of hashes |
| Peers per client | 30 to 80 connections | Enough choice, limited overhead |

<!-- anim: p2p-calc -->

## 3. API design

```text
Manifest (torrent-like file):
{name, total_size, piece_size: 1 MB, piece_hashes: [sha256...] or merkle_root, files: [{path, length}]}
info_hash = sha256(manifest info section)    -> identifies the swarm
Tracker (optional, HTTP):
GET /announce?info_hash&peer_id&port&uploaded&downloaded&left&event=started -> {interval, peers}
Peer wire protocol (TCP or uTP):
handshake(info_hash, peer_id) → bitfield → have(i) → interested / choke / unchoke → request(i, offset, len) → piece(i, offset, data)
DHT (Kademlia-style): find_node, get_peers(info_hash), announce_peer
```

## 4. Data model

```mermaid
erDiagram
    MANIFEST {
        string info_hash PK
        string name
        bigint total_size
        int piece_size
        blob piece_hashes
    }
    LOCAL_STATE {
        string info_hash PK
        blob have_bitmap
        bigint uploaded
        bigint downloaded
    }
    PEER {
        string peer_id PK
        string address
        blob their_bitmap
        bool choked
        float rate_down
        float rate_up
    }
    MANIFEST ||--|| LOCAL_STATE : "progress"
    LOCAL_STATE ||--o{ PEER : "connected to"
```

## 5. High-level design

```mermaid
flowchart TB
    PUB[Publisher]:::client --> MF[Manifest with piece hashes]:::edge
    MF --> CL[Downloading client]:::client
    CL --> TR[Tracker]:::svc
    CL --> DHT[DHT network<br/>info_hash to peers]:::svc
    CL --> PA[Peer A]:::svc
    CL --> PB[Peer B]:::svc
    CL --> SD[Seeder]:::svc
    CL --> DISK[(Local pieces and bitmap)]:::db
    PA <--> PB
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: p2p-flow -->

### Exchanging a piece

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Peer
    C->>P: handshake with info hash
    P-->>C: bitfield of pieces it has
    C->>P: interested
    P-->>C: unchoke
    C->>P: request piece 417 blocks
    P-->>C: piece data
    C->>C: verify hash and write to disk
    C-)P: have 417 broadcast to all peers
```

1. The publisher creates a manifest with piece hashes; its hash (info hash) names the swarm.
2. A client finds peers via a tracker, the DHT, and peer exchange (peers telling each other about peers).
3. Peers exchange bitfields, then request pieces, rarest first, from several peers in parallel.
4. Each piece is verified against its hash before it is written as complete and offered to others.
5. Upload slots go to peers that upload back (tit-for-tat), plus one random "optimistic" slot so newcomers can start.
6. Failure path: peers leave all the time; pending requests are reassigned; a corrupt piece is discarded and its sender penalised; resume rechecks pieces on disk.

## 6. Deep dives

### Deep dive 1: piece selection and incentives

- Rarest first keeps all pieces spread so the swarm survives seeders leaving.
- Random first piece for a newcomer, to get something to trade quickly; endgame mode requests the last pieces from multiple peers to avoid stragglers.
- Choking: upload only to the top few uploaders to you, re-evaluated every 10 seconds; optimistic unchoke rotates.
- Streaming needs in-order pieces near the playhead, mixing sequential and rarest-first.

### Deep dive 2: peer discovery without a centre

- Trackers are simple but a single point of failure.
- DHT: a Kademlia-style distributed hash table where nodes are responsible for keys close to their id (XOR distance); lookups take about log(N) hops.
- Peer exchange spreads peer lists like gossip.
- NAT traversal: UPnP or NAT-PMP port mapping, hole punching via a rendezvous peer, relays as a last resort.

<!-- anim: hash-ring -->

### Deep dive 3: integrity and efficiency

- Per-piece hashes or a Merkle tree of blocks: with a Merkle tree, a single bad block can be identified and re-fetched, and the manifest only needs the root.
- Transport: a congestion-friendly protocol (like LEDBAT over UDP) yields to other traffic on the user's link.
- Disk: write pieces into pre-allocated files; keep a bitmap for fast resume.

<!-- anim: merkle-compare -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[Client-server]
      S1[One server]:::svc --> U1[All users]:::client
    end
    subgraph X100[Peer to peer]
      S2[Seeder]:::svc --> P2[Early peers]:::client
      P2 --> P3[More peers]:::client
      P3 --> P2
      D2[DHT and trackers]:::edge --> P3
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Seeder upload | Flash crowd at release | Rarest first, super-seeding, CDN web seeds |
| Free riders | Peers that never upload | Tit-for-tat choking |
| Tracker outage | Central dependency | DHT and peer exchange |
| NATs | Most home users | Port mapping, hole punching, relays |
| Corrupt data | Malicious peers | Hash verification, peer bans |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Fixed-size pieces with hashes | Whole-file hash | Verify and share pieces early |
| Rarest first | Sequential | Swarm health; sequential only for streaming |
| DHT plus tracker | Tracker only | No single point of failure |
| Tit-for-tat | Upload to everyone equally | Rewards contribution |

## 9. Senior signals

- Shows with numbers why P2P scales where client-server does not.
- Explains pieces, hashes and Merkle verification.
- Knows rarest first, endgame, choking and optimistic unchoke.
- Discusses DHT discovery and NAT traversal.
- Plans for churn and malicious peers.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify file sizes, swarm sizes, decentralisation |
| 5 to 10 | Compare client-server and P2P with numbers |
| 10 to 15 | Manifest, protocols, data |
| 15 to 25 | Swarm mechanics: pieces, selection, choking |
| 25 to 35 | Discovery and NAT |
| 35 to 45 | Integrity, churn, trade-offs |

**Common mistakes:** downloading the whole file before verifying; no incentive for uploading; relying on a single tracker; ignoring NATs.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Share files | Plus resume | Plus integrity, NAT, decentralised discovery |
| Scaling argument | None | Qualitative | Numbers for both models |
| Pieces | Whole file | Chunks | Hashed pieces, Merkle option |
| Selection | Random | Rarest first | Plus endgame, streaming mode |
| Incentives | Ignored | Upload limits | Tit-for-tat with optimistic unchoke |
| Discovery | Central list | Tracker | Tracker, DHT, peer exchange |
| Robustness | Ignored | Retries | Churn handling, bans, NAT traversal |

## 12. Concepts used

- [Client-server vs P2P](../../concepts/01-foundations/client-server-vs-p2p.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md)
- [Gossip](../../concepts/03-distributing-data/gossip.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)

## References

- BitTorrent, "BEP 3: The BitTorrent Protocol Specification". https://www.bittorrent.org/beps/bep_0003.html
- BitTorrent, "BEP 5: DHT Protocol". https://www.bittorrent.org/beps/bep_0005.html
- Maymounkov and Mazières, "Kademlia: A Peer-to-peer Information System Based on the XOR Metric". https://pdos.csail.mit.edu/~petar/papers/maymounkov-kademlia-lncs.pdf
