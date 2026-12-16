# Design a distributed key-value store

> Tier: Arch 25 · Difficulty: hard · Concepts: [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [quorums](../../concepts/03-distributing-data/quorums.md), [replication](../../concepts/03-distributing-data/replication.md), [gossip](../../concepts/03-distributing-data/gossip.md), [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md), [storage engines](../../concepts/02-databases/storage-engines.md)

**In one line:** build a durable, always-writable store like DynamoDB or Cassandra that spreads petabytes of key-value data over hundreds of nodes, replicates it, tunes consistency per request, and heals itself after failures.

<!-- anim: kv-flow -->

## 1. Clarify requirements

**Functional**

- `put(key, value)`, `get(key)`, `delete(key)`; values up to about 400 KB.
- Optional: conditional writes, TTL, range scans within a partition (if keys are composite).

**Non-functional**

- Scale: 1 PB of data, 1 million operations per second, growing; add nodes without downtime.
- Latency: single-digit ms p99 for gets and puts.
- High availability for writes, even during node failures and network partitions (an AP design by default), with tunable consistency.
- Durability: data survives disk and node loss (3 replicas across zones).

**Out of scope:** secondary indexes, multi-key transactions (mention as extensions), SQL.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Raw data | 1 PB × 3 replicas | 3 PB on disk |
| Nodes for storage | 3 PB ÷ 8 TB usable per node | About 375 nodes |
| Nodes for throughput | 1M ops/s × 3 replicas ÷ 20k per node | 150 nodes, so storage decides |
| Per node | 1M × 3 ÷ 375 | About 8k operations per second each |
| Write bandwidth | 300k writes per second × 1 KB × 3 | About 1 GB/s across the cluster |

<!-- anim: kv-tune -->

## 3. API design

```text
PUT    /kv/{table}/{key}   body=value   headers: consistency=QUORUM|ONE|ALL, if-version=…
       -> 200 {version}
GET    /kv/{table}/{key}   consistency=…
       -> 200 value + version (or several sibling versions on conflict)
DELETE /kv/{table}/{key}   -> writes a tombstone
```

The client library is usually "token aware": it knows the ring and sends each request straight to a replica of the key, saving a hop.

## 4. Data model

```mermaid
erDiagram
    RING_TOKEN {
        bigint token PK "position on the hash ring"
        string node_id FK
    }
    NODE {
        string node_id PK
        string address
        string zone
        string status "up, down, joining"
    }
    RECORD {
        string key PK
        bytes value
        string version "vector clock or timestamp"
        bool tombstone
        bigint ttl
    }
    NODE ||--o{ RING_TOKEN : owns
```

Each node owns many virtual-node tokens on a hash ring. A key's replicas are the next N distinct nodes clockwise, placed in different zones. On each node, records are stored in an LSM tree: commit log, memtable, sorted SSTables, Bloom filters to skip files, and background compaction.

<!-- anim: lsm-paths -->

## 5. High-level design

```mermaid
flowchart TB
    C[Clients with token-aware driver]:::client --> N1[(Node A<br/>coordinator)]:::db
    N1 --> N2[(Node B replica)]:::db
    N1 --> N3[(Node C replica)]:::db
    N1 --> N4[(Node D replica)]:::db
    N2 <-.gossip: membership, load.-> N3
    N3 <-.gossip.-> N4
    N4 <-.gossip.-> N1
    N2 <-.anti-entropy: Merkle trees.-> N4
    N1 -.hinted handoff when a replica is down.-> N5[(Node E)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

### Quorum write and read

```mermaid
sequenceDiagram
    participant C as Client
    participant A as Coordinator
    participant B as Replica B
    participant Cc as Replica C
    participant D as Replica D
    C->>A: PUT k v (W=2)
    par
        A->>B: write
        A->>Cc: write
        A->>D: write
    end
    B-->>A: ack
    Cc-->>A: ack
    A-->>C: OK
    C->>A: GET k (R=2)
    A->>B: read
    A->>D: read
    B-->>A: v2
    D-->>A: v1 (stale)
    A-->>C: v2
    A--)D: read repair v2
```

1. The coordinator (any node, or the client driver) hashes the key and finds N replicas on the ring.
2. Writes go to all N; success after W acks. Each replica appends to its commit log, then its memtable.
3. Reads ask replicas and wait for R; the newest version wins; stale replicas are fixed in the background (read repair).
4. With W + R > N, reads see the latest acknowledged write; with smaller W and R, latency and availability improve but reads may be stale.
5. Failure path: a down replica's writes go to a stand-in node with a hint (hinted handoff); permanent divergence is fixed by Merkle-tree anti-entropy; nodes learn about failures through gossip.

## 6. Deep dives

### Deep dive 1: partitioning and membership

<!-- anim: hash-ring -->

- Consistent hashing with many virtual nodes per machine: adding a node takes a small slice from many others; heterogeneous machines get more tokens.
- Replica placement is zone-aware: three replicas in three zones.
- Membership and failure detection by gossip (phi-accrual detector): no central master to fail. Seeds help new nodes join.
- Bootstrapping a new node streams its ranges from existing replicas while it is in "joining" state.

### Deep dive 2: consistency, conflicts and repair

<!-- anim: quorum-lab -->

- Tunable per request: `ONE` for speed, `QUORUM` for overlap, `LOCAL_QUORUM` to avoid cross-region waits.
- Concurrent writes: **last-write-wins** by timestamp (simple, can silently drop a write, needs synchronised clocks) or **vector clocks** with siblings the application merges (Dynamo's cart). CRDTs give automatic merges for counters and sets.
- Repair at three levels: read repair (on the read path), hinted handoff (short outages), anti-entropy with Merkle trees (compare tree roots per range, exchange only differing leaves).
- Deletes are tombstones kept for a grace period, so a replica that was down doesn't resurrect deleted data.

<!-- anim: merkle-compare -->

### Deep dive 3: the storage engine

- Writes: append to the commit log (sequential), insert into the memtable, flush to immutable SSTables; very high write throughput.
- Reads: memtable, then SSTables newest first; Bloom filters and a sparse index keep it to one or two disk reads.
- Compaction merges SSTables and drops overwritten values and expired tombstones; size-tiered favours writes, leveled favours reads.
- B-tree engines are an alternative for read-heavy, update-in-place workloads.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> D1[(One Redis or RocksDB node)]:::db
    end
    subgraph X100[100x]
      A2[Token-aware clients]:::client --> D2[(375-node ring, 3 zones, RF 3<br/>vnodes, gossip, LSM)]:::db
      D2 -.async multi-region.-> D3[(Second region)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot partition | One popular key | Caching, key splitting, adaptive capacity |
| Compaction storms | Heavy writes | Throttle compaction, leveled strategy, more nodes |
| Tombstone build-up | Many deletes | Grace periods, TTL design, compaction |
| Rebalancing traffic | Adding many nodes | Stream throttling, vnodes |
| Cross-region latency | Global QUORUM | LOCAL_QUORUM and async replication |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Leaderless quorums | Single leader per shard | Always writable, no failover pause |
| Consistent hashing with vnodes | Range partitioning with a master | No central master; even spread (range scans suffer) |
| Tunable consistency | Fixed strong consistency | Different data needs different guarantees |
| LSM storage | B-tree | Write-heavy workloads, sequential I/O |
| LWW by default, vector clocks optional | Always vector clocks | Simpler for most apps; offer merges where needed |

## 9. Senior signals

- Derives node count from storage and throughput.
- Explains W + R > N and when to break it on purpose.
- Covers all three repair mechanisms and tombstones.
- Is honest about last-write-wins losing writes and clock dependence.
- Knows how the LSM engine serves reads and writes.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify operations, scale, consistency and availability needs |
| 5 to 10 | Estimate storage, nodes, throughput |
| 10 to 15 | API and data placement on the ring |
| 15 to 25 | Replication and quorum reads and writes |
| 25 to 33 | Failure handling: gossip, hinted handoff, anti-entropy |
| 33 to 40 | Conflicts and the storage engine |
| 40 to 45 | Hot keys, multi-region, trade-offs |

**Common mistakes:** a central master that knows every key; mod-N hashing; claiming strong consistency and full availability together; forgetting tombstones.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Get and put | Plus scale | Plus CAP choice, latency, durability |
| Estimation | None | Data size | Nodes from storage and throughput |
| Partitioning | Mod N | Consistent hashing | Plus vnodes, zone-aware placement |
| Replication and quorum | None | Replicas | N, W, R with reasoning |
| Failure handling | Ignored | Retries | Gossip, hinted handoff, Merkle anti-entropy |
| Conflicts | Ignored | Last write wins | LWW vs vector clocks vs CRDTs, tombstones |
| Storage engine | Ignored | "Disk" | LSM path with compaction and Bloom filters |

## 12. Concepts used

- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Quorums and conflict resolution](../../concepts/03-distributing-data/quorums.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Gossip](../../concepts/03-distributing-data/gossip.md)
- [Merkle trees](../../concepts/03-distributing-data/merkle-tree.md)
- [Storage engines](../../concepts/02-databases/storage-engines.md)

## References

- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store", SOSP 2007. https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- Lakshman and Malik, "Cassandra: A Decentralized Structured Storage System", 2009. https://www.cs.cornell.edu/projects/ladis2009/papers/lakshman-ladis2009.pdf
- Elhemali et al., "Amazon DynamoDB: A Scalable, Predictably Performant, and Fully Managed NoSQL Database Service", USENIX ATC 2022. https://www.usenix.org/conference/atc22/presentation/elhemali
- Apache Cassandra documentation, "Dynamo". https://cassandra.apache.org/doc/latest/cassandra/architecture/dynamo.html
