# Design a distributed coordination service

> Tier: Arch 25 · Difficulty: hard · Concepts: [consensus](../../concepts/03-distributing-data/consensus.md), [replication](../../concepts/03-distributing-data/replication.md), [quorums](../../concepts/03-distributing-data/quorums.md), [write-ahead log](../../concepts/07-storage/wal.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)

**In one line:** build a small, strongly consistent, highly available store (like ZooKeeper, etcd or Chubby) that other systems use for leader election, distributed locks, configuration and service discovery.

<!-- anim: cs-flow -->

## 1. Clarify requirements

**Functional**

- A hierarchical or flat key-value store for small values (under 1 MB, usually a few KB).
- Compare-and-set and multi-key transactions ("create only if missing", "update only if version = 5").
- Sessions with leases: keys tied to a session disappear when the client dies (ephemeral keys).
- Watches: clients subscribe to changes on a key or prefix and get ordered events.
- Building blocks on top: leader election, locks with fencing tokens, membership, config.

**Non-functional**

- Linearizable writes: every client sees writes in one global order, and a completed write is visible to all later reads.
- Survives the loss of any minority of servers with no data loss.
- Modest scale: a few GB of data, 10k to 50k writes per second, many more reads and watches.
- Failover within seconds.

**Out of scope:** general-purpose big-data storage (this store is deliberately small), cross-region active-active.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Data | 1M keys × 2 KB | 2 GB, fits in memory on every server |
| Writes | 20k per second × 2 KB | 40 MB/s through the leader's log |
| Replication | 40 MB/s × 4 followers | 160 MB/s out of the leader |
| Commit latency | One round trip to a majority plus one fsync | About 2 to 10 ms in one region |
| Watch connections | 50k clients × a few watches | Spread over followers |

<!-- anim: cs-size -->

All data lives in memory on every server, with a write-ahead log and periodic snapshots on disk. Every write goes through one leader, so write throughput is bounded by one machine; that's fine because this store holds coordination data, not application data.

## 3. API design

```text
put(key, value, lease?, if_version?)     -> {revision}
get(key | prefix, revision?, serializable?) -> {kvs, revision}
delete(key | prefix, if_version?)
txn(compare: [...], success: [ops], failure: [ops])   -> atomic
grant_lease(ttl_s) -> lease_id ;  keep_alive(lease_id) ;  revoke(lease_id)
watch(key | prefix, from_revision)        -> stream of {type, kv, revision}

# Recipes built on these
lock(name)   = create name/<lease> if missing; lowest revision under name/ wins; token = revision
elect(name)  = same as lock; the holder is leader; watch the key ahead of you
```

Every response carries the store's global revision number, which only increases. That number is what makes fencing tokens and "watch from where I left off" possible.

## 4. Data model

```mermaid
erDiagram
    KEY_VALUE {
        string key PK
        bytes value
        bigint create_revision
        bigint mod_revision
        bigint version "per-key change count"
        bigint lease_id FK
    }
    LEASE {
        bigint lease_id PK
        int ttl_s
        timestamp expires_at
    }
    LOG_ENTRY {
        bigint index PK
        bigint term
        bytes command "put, delete or txn"
    }
    LEASE ||--o{ KEY_VALUE : attaches
```

The Raft log is the source of truth. Applying it in order produces the key-value state machine on every server. Old revisions are kept for a while (for watches that fall behind) and compacted later. Snapshots let a new or lagging server catch up without replaying the whole log.

## 5. High-level design

```mermaid
flowchart TB
    C1[Clients: services, schedulers]:::client --> LB[Client library<br/>knows all servers, retries]:::svc
    LB --> L[Server 1 Raft leader<br/>log, state machine, leases]:::edge
    LB --> F1[Server 2 follower<br/>serves watches, reads]:::edge
    LB --> F2[Server 3 follower]:::edge
    L -->|AppendEntries| F1
    L -->|AppendEntries| F2
    L --> W1[(WAL + snapshots)]:::db
    F1 --> W2[(WAL + snapshots)]:::db
    F2 --> W3[(WAL + snapshots)]:::db
    OBS[Non-voting learners<br/>scale reads and watches]:::edge -.-> L
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Write path

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Leader
    participant F1 as Follower 1
    participant F2 as Follower 2
    C->>L: put config/x = 5
    L->>L: append to log at index 51 and fsync
    par replicate
        L->>F1: AppendEntries 51
        L->>F2: AppendEntries 51
    end
    F1-->>L: ok (fsynced)
    L->>L: majority has 51, commit and apply
    L-->>C: ok, revision 51
    F2-->>L: ok (late)
```

1. Any server accepts a connection; writes are forwarded to the leader.
2. The leader appends the command to its log, replicates it, and commits once a majority has stored it on disk.
3. Every server applies committed entries in log order, so all state machines are identical.
4. Reads: linearizable reads confirm leadership first (a quick heartbeat round or a lease on leadership); "serializable" reads can be answered by any server and may be slightly stale.
5. Failure path: if the leader dies, a follower with an up-to-date log wins an election in the next term; uncommitted entries on the old leader are discarded.

## 6. Deep dives

### Deep dive 1: Raft in one page

<!-- anim: raft -->

- **Leader election:** followers wait a randomised timeout (150 to 300 ms); the first to time out asks for votes; a server votes once per term and only for a candidate whose log is at least as up to date. Randomness avoids split votes.
- **Log replication:** the leader sends entries with the index and term of the previous entry; a follower rejects mismatches and the leader backs up until logs agree. This keeps all logs consistent.
- **Safety:** an entry is committed when a majority stores it; any future leader must have it, because any two majorities overlap.
- **Membership changes:** add or remove one server at a time (or use joint consensus) so two different majorities can never exist.

### Deep dive 2: sessions, leases and fencing

- A session is a lease the client keeps alive with heartbeats. If the client dies or is partitioned, the lease expires and its ephemeral keys (locks, membership entries) disappear, so others can take over.
- Clocks: the lease is judged by the leader's clock, and the client should assume it lost the lease a little earlier than the server will decide it.
- **A lease is not enough for safety:** a client can pause (garbage collection, VM migration) past its lease and keep acting. The protected resource must check a **fencing token** (the revision at which the lock was created) and reject older ones.
- Avoid the herd: each waiter watches only the key just ahead of it, so releasing a lock wakes one client, not thousands.

### Deep dive 3: reads, watches and scaling

- Linearizable reads cost a round trip to a majority (or a leader lease). Many clients accept per-session ordering instead, served by followers.
- Watches are ordered by revision and resumable: a client that reconnects says "from revision 1203" and gets everything it missed, unless that history was compacted (then it must re-read).
- Scale reads and watches with non-voting members (learners, observers). Do not add voters for read load: it slows every write.
- Keep values small and the data set in memory; this is a control plane, not a database.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Clients]:::client --> R1[3 voters in 3 zones]:::edge
    end
    subgraph X100[100x]
      A2[Many clients, proxies to batch watches]:::client --> R2[5 voters across zones]:::edge
      A2 --> O2[Learners for reads and watches]:::edge
      R2 -.partition by purpose.-> R3[Separate clusters per team or system]:::edge
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Leader write throughput | Tens of thousands of writes per second | Batch and pipeline; keep app data out; split clusters |
| Disk fsync latency | Slow disks | Dedicated SSD for the WAL |
| Watch fan-out | Many thousands of watchers | Learners, watch proxies, coalescing |
| History growth | Unbounded revisions | Compaction and snapshots |
| Cross-region latency | Voters spread across regions | Keep voters in one region; accept regional failure or pay the latency |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Raft with a single leader | Leaderless quorums | Simple linearizable order, easy to reason about |
| CP under partitions | Stay available | Locks and elections are worthless if two sides both say yes |
| All data in memory | Disk-backed large store | Small coordination data, low latency |
| Odd number of voters, 3 or 5 | More voters | More voters slow every write for little gain |
| Fencing tokens | Trust the lease | Pauses and clock drift make leases alone unsafe |

## 9. Senior signals

- States clearly that this is a CP system and why that's right for locks and elections.
- Explains majority overlap and why even cluster sizes don't help.
- Knows the difference between linearizable and stale reads and their costs.
- Brings up fencing tokens unprompted.
- Keeps the store small and explains how to scale reads without adding voters.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify use cases (locks, election, config) and guarantees |
| 5 to 10 | Estimate data size and write rate; note one leader suffices |
| 10 to 15 | API: CAS, leases, watches, revisions |
| 15 to 27 | Raft: election, replication, commit, membership |
| 27 to 35 | Sessions, leases, fencing tokens, lock recipe |
| 35 to 42 | Reads, watches, learners, compaction |
| 42 to 45 | Failure scenarios and trade-offs |

**Common mistakes:** saying "use a Redis lock" without fencing; even-sized clusters; scaling reads by adding voters; storing application data in the coordination store.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Key-value store | Plus locks and election | Plus linearizability, sessions, watches |
| Consensus | "Replicate to all" | Leader with followers | Raft election, log matching, majority commit |
| Fault tolerance | Ignored | Replicas | 2f+1, odd sizes, zones |
| Leases and locks | Ignored | Ephemeral keys | Fencing tokens, herd avoidance |
| Reads | Ignored | Read from leader | Linearizable vs serializable, learners |
| Watches | Polling | Watches | Ordered, resumable from revision, compaction |
| Scaling limits | Ignored | Named | Keeps store small, splits clusters |

## 12. Concepts used

- [Consensus and coordination](../../concepts/03-distributing-data/consensus.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Quorums](../../concepts/03-distributing-data/quorums.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)

## References

- Ongaro and Ousterhout, "In Search of an Understandable Consensus Algorithm (Raft)", USENIX ATC 2014. https://raft.github.io/raft.pdf
- Burrows, "The Chubby lock service for loosely-coupled distributed systems", OSDI 2006. https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/
- Hunt et al., "ZooKeeper: Wait-free coordination for Internet-scale systems", USENIX ATC 2010. https://www.usenix.org/conference/usenix-atc-10/zookeeper-wait-free-coordination-internet-scale-systems
- etcd documentation, "API guarantees". https://etcd.io/docs/latest/learning/api_guarantees/
