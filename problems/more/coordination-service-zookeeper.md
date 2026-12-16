# Design a ZooKeeper-style coordination service

> Tier: More problems · Difficulty: hard · Concepts: [consensus](../../concepts/03-distributing-data/consensus.md), [replication](../../concepts/03-distributing-data/replication.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md), [write-ahead log](../../concepts/07-storage/wal.md), [gossip](../../concepts/03-distributing-data/gossip.md)

**In one line:** a small, strongly consistent, replicated tree of nodes (znodes) with sessions, ephemeral nodes, sequential names and watches, on which applications build leader election, locks, configuration and membership.

This page focuses on the ZooKeeper-style API and recipes. For the consensus core (Raft, log replication, leases) see [Design a distributed coordination service](../arch25/consensus-system.md).

<!-- anim: zk-herd -->

## 1. Clarify requirements

**Functional**

- A hierarchical namespace of znodes, each holding a small blob (up to about 1 MB) and a version.
- Operations: create, delete, getData, setData (with expected version), getChildren, exists, multi (atomic batch), sync.
- Node types: persistent, ephemeral (deleted when the creator's session ends), sequential (server appends a monotonically increasing counter).
- Watches: one-time notifications when a node's data or children change.
- Sessions with timeouts, kept alive by heartbeats, surviving server failover.

**Non-functional**

- Linearizable writes; reads can be slightly stale but each client sees its own writes in order (FIFO client order).
- Read-heavy: 100K reads per second, 5K writes per second per ensemble.
- Survives the loss of a minority of servers (5 servers tolerate 2 failures).
- Small data: the whole tree fits in memory (a few GB at most).

**Out of scope:** storing application data (it is not a database), cross-datacenter writes at low latency.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Clients | 10K services | 10K sessions, heartbeats every few seconds: about 3K per second |
| Writes | 5K per second, each to a quorum | Bounded by leader and disk fsync latency |
| Reads | 100K per second | Served locally by any server, scales with servers |
| Data | 1M znodes × 1 KB | About 1 GB in memory plus snapshots |
| Ensemble | 3 or 5 voters, plus observers | Odd size for majority quorums |

<!-- anim: quorum-lab -->

## 3. API design

```text
create(path, data, acl, flags: EPHEMERAL | SEQUENTIAL)  -> actual_path   e.g. /election/n_0000000042
delete(path, expected_version)
exists(path, watch?) -> stat | null
getData(path, watch?) -> (data, stat{version, czxid, mzxid, ephemeralOwner})
setData(path, data, expected_version) -> stat           (compare-and-set)
getChildren(path, watch?) -> [names]
multi([ops])                                             (all or nothing)
sync(path)                                               (catch this server up before a read)
Session: connect(timeout) -> session_id; heartbeats keep it alive; reconnect to another server keeps the session.
```

## 4. Data model

```mermaid
erDiagram
    ZNODE {
        string path PK
        blob data
        int version
        bigint czxid "transaction that created it"
        bigint mzxid "last modification"
        bigint ephemeral_owner "session id or 0"
        int cversion "children version"
    }
    SESSION {
        bigint session_id PK
        int timeout_ms
        timestamp last_heartbeat
    }
    WATCH {
        string path PK
        bigint session_id PK
        string kind "data or children"
    }
    TXN_LOG {
        bigint zxid PK "epoch and counter"
        string op
    }
    SESSION ||--o{ ZNODE : "owns ephemeral"
    SESSION ||--o{ WATCH : registers
```

## 5. High-level design

```mermaid
flowchart TB
    C1[Clients]:::client --> F1[Follower]:::svc
    C2[Clients]:::client --> F2[Follower]:::svc
    C3[Clients]:::client --> O1[Observer<br/>non-voting, reads only]:::svc
    F1 -->|forward writes| L[Leader<br/>orders all writes by zxid]:::svc
    F2 -->|forward writes| L
    O1 -->|forward writes| L
    L -->|proposals and commits| F1
    L -->|proposals and commits| F2
    L -->|committed txns| O1
    L --> LOG[(Txn log + snapshots)]:::db
    F1 --> LOG1[(Txn log + snapshots)]:::db
    F1 --> MEM[(In-memory tree<br/>and watch table)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

<!-- anim: zk-flow -->

### A conditional write

```mermaid
sequenceDiagram
    participant C as Client
    participant F as Follower
    participant L as Leader
    participant Q as Other followers
    C->>F: setData config v7, expected version 6
    F->>L: forward
    L->>L: check version, assign zxid
    L->>Q: propose zxid
    Q-->>L: ack after fsync
    L->>Q: commit
    F->>F: apply, fire data watches
    F-->>C: ok, version 7
```

1. Clients connect to any server and hold a session. Reads are answered from that server's in-memory copy.
2. Writes are forwarded to the leader, which validates them (version checks), assigns a zxid and runs an atomic broadcast: commit once a majority has logged the proposal.
3. Each server applies committed transactions in zxid order and fires watches registered on changed nodes.
4. Ephemeral nodes are deleted by a transaction when the owner's session expires, which in turn fires watches: this is how failure detection reaches other clients.
5. Observers receive committed transactions but do not vote, adding read capacity without slowing writes.
6. Failure path: if the leader fails, the remaining servers elect a new one (the one with the most recent log); clients reconnect to another server with the same session as long as they do so before the session timeout.

## 6. Deep dives

### Deep dive 1: recipes

- Leader election: create an ephemeral sequential node; the lowest number leads; others watch only their predecessor (avoids the herd effect shown above).
- Locks: the same pattern under /locks/resource; release by deleting the node or by session expiry. Pair with fencing tokens (the zxid or sequence number) for the protected resource.
- Configuration: store config in a znode; services watch it and re-read on change.
- Group membership and service discovery: each instance creates an ephemeral node under /services/name; watchers of the children list see joins and leaves.
- Barriers and queues: built from sequential nodes, though heavy queues belong in a message broker.

### Deep dive 2: consistency guarantees and their gaps

- Writes are linearizable. Reads are served locally, so a client may read slightly stale data from a lagging follower; `sync` before a read catches up when needed.
- Each client's operations are applied in the order it sent them, and a client never sees older state after reconnecting (servers with older zxids refuse its reconnection).
- Watches are one-shot and delivered before the client can see the new data, but changes between the notification and the re-read can be missed, so clients must re-read state, not count events.
- Session expiry is decided by the ensemble; a paused client may still believe it holds a lock. Fencing protects shared resources.

<!-- anim: cap-partition -->

### Deep dive 3: operating it

- Keep it small: data per node small, total tree small; it is a coordination service, not a store.
- Disk latency for the transaction log decides write latency; use a dedicated disk and fsync.
- Snapshots plus log replay for recovery; purge old logs.
- Scale reads with observers (also useful in remote datacenters); scale writes only by splitting into separate ensembles per use case.
- Watch out for thundering herds: many clients watching one node, or many sessions expiring at once after a network blip.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Services]:::client --> E1[3-server ensemble]:::svc
    end
    subgraph X100[100x]
      A2[Services in region A]:::client --> E2[5 voters]:::svc
      A3[Services in region B]:::client --> O3[Observers in region B]:::svc --> E2
      A4[Busy subsystem]:::client --> E4[Separate ensemble]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Write throughput | Many writes through one leader | Batch, keep writes rare, separate ensembles |
| Herd effects | Many watchers on one node | Predecessor watches, jittered retries |
| Large data | Apps storing blobs | Size limits; store pointers |
| Session storms | Network blip expires many sessions | Sensible timeouts, client backoff |
| Remote readers | Cross-region latency | Observers near clients |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local reads, sync on demand | Linearizable reads always | Read scale; most uses tolerate it |
| One-shot watches | Persistent event streams | Simple server state; client re-reads |
| Ephemeral nodes tied to sessions | Client-managed heartbeats per key | Failure detection built in |
| Single leader for writes | Multi-leader | Total order is the point of the service |
| Observers | More voters | Adding voters slows every write |

## 9. Senior signals

- Explains ephemeral and sequential nodes and builds recipes from them.
- Avoids the herd effect with predecessor watches.
- States the exact consistency model and when to call sync.
- Knows sessions, expiry, and why fencing is still needed.
- Scales reads with observers and keeps the data small.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify the use cases: election, locks, config, membership |
| 5 to 10 | Estimate reads, writes, data size, ensemble size |
| 10 to 15 | API and data model |
| 15 to 25 | Architecture: leader, followers, atomic broadcast |
| 25 to 35 | Recipes and herd effect |
| 35 to 45 | Consistency, sessions, scaling, trade-offs |

**Common mistakes:** using it as a database; watching one node from thousands of clients; assuming a watch shows every intermediate change; trusting a lock without fencing.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store config | Plus locks | Full primitive set with sessions and watches |
| Data model | Key-value | Tree | Tree with versions, ephemeral and sequential nodes |
| Replication | Copies | Leader and followers | Quorum commit, zxid order, observers |
| Recipes | Vague | Election | Election, locks, membership without herds |
| Consistency | Strong everywhere | Some staleness | Exact guarantees, sync, watch semantics |
| Failure | Ignored | Leader election | Sessions, expiry, fencing, reconnection |
| Operations | Ignored | Backups | Disk, snapshots, limits, separate ensembles |

## 12. Concepts used

- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Gossip](../../concepts/03-distributing-data/gossip.md)

## References

- Hunt et al., "ZooKeeper: Wait-free coordination for Internet-scale systems" (USENIX ATC 2010). https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems
- Apache ZooKeeper, "ZooKeeper Recipes and Solutions". https://zookeeper.apache.org/doc/current/recipes.html
