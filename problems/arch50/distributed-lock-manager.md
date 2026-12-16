# Design a distributed lock manager

> Tier: Arch 50 · Difficulty: hard · Concepts: [consensus](../../concepts/03-distributing-data/consensus.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [replication](../../concepts/03-distributing-data/replication.md), [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** a service that lets many processes on many machines agree that only one of them may do a piece of work, or touch a resource, at a time, and that stays correct when holders crash, pause or get cut off.

<!-- anim: dlm-flow -->

## 1. Clarify requirements

The first question decides the design: **is the lock for efficiency or for correctness?** An efficiency lock avoids doing the same work twice (a rare double run is only wasteful). A correctness lock protects data (a double run corrupts something). The second needs consensus and fencing; the first can be much simpler.

**Functional**

- `acquire(name, ttl)` returns a lease and a fencing token; `release`; `renew`.
- Blocking acquire with timeout, and fair queueing for waiters.
- Optional: read/write (shared/exclusive) locks, lock hierarchies, leader election built on locks.

**Non-functional**

- Safety: at most one holder per lock at any moment, as seen by the protected resource.
- Liveness: a crashed holder's lock frees within its lease time.
- Scale: 100k lock operations per second across 1M named locks.
- Latency: acquire in a few ms within a region.

**Out of scope:** cross-region locks with low latency (impossible to have both safety and speed; mention it), deadlock detection across arbitrary resources.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Operations | 100k per second (acquire, renew, release) | Too many for one Raft group's leader with fsync per op |
| Per Raft group | About 10k to 20k writes per second with batching | Shard locks over about 10 groups |
| State | 1M locks × 200 B | 200 MB, in memory |
| Renewals | Holders renew every ttl/3 | Renewals can dominate: batch them per session |
| Waiters | Watches per contested lock | Watch only the predecessor, not the lock |

<!-- anim: cs-size -->

## 3. API design

```text
session = open_session(ttl=10s)                 # one lease per client, kept alive by heartbeats
acquire(name, session, wait_timeout=5s)  -> {granted, fencing_token: 4127} | timeout
release(name, session)
renew(session)                                   # extends every lock held by the session
watch(name)                                      # notifications for waiters

# Resource side (the essential half)
write(data, fencing_token)  -> rejected if token < highest token seen for this resource
```

Leases are per session, not per lock, so a client holding 50 locks sends one heartbeat.

## 4. Data model

```mermaid
erDiagram
    SESSION {
        bigint session_id PK
        string client_id
        int ttl_ms
        bigint expires_at "leader's clock"
    }
    LOCK {
        string name PK
        bigint holder_session FK
        bigint fencing_token "monotonic per lock or global revision"
        string mode "exclusive or shared"
    }
    WAITER {
        string name PK
        bigint seq PK "queue order"
        bigint session_id FK
    }
    SESSION ||--o{ LOCK : holds
    SESSION ||--o{ WAITER : waits
```

All state is the result of applying a replicated log in order, so every replica agrees on who holds what and on the next token.

## 5. High-level design

```mermaid
flowchart TB
    C[Clients with lock library<br/>session heartbeats]:::svc --> R[Router<br/>hash lock name to group]:::edge
    R --> G1[Raft group 1<br/>leader + 2 followers]:::edge
    R --> G2[Raft group 2]:::edge
    R --> G3[Raft group N]:::edge
    G1 --> W1[(WAL + snapshots)]:::db
    C -->|writes with fencing token| RES[(Protected resource<br/>rejects stale tokens)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Acquire and use

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Group leader
    participant F as Followers
    participant R as Resource
    C->>L: acquire report-lock (session 88)
    L->>F: replicate grant, token 4127
    F-->>L: majority ok
    L-->>C: granted, token 4127
    C->>R: write with token 4127
    R->>R: 4127 is at least the highest seen, accept
    C->>L: release report-lock
    L->>F: replicate release
```

1. A client opens a session and keeps it alive with heartbeats.
2. Acquire goes to the Raft group that owns the lock name; the grant and its token are committed on a majority before replying.
3. The client uses the token on every write to the resource; the resource rejects tokens older than the newest it has seen.
4. Release (or session expiry) frees the lock and notifies the next waiter.
5. Failure path: if the client dies or is partitioned, the session expires and its locks are freed; if a group leader dies, a new leader is elected with all committed grants intact, and sessions get a grace period to reconnect.

## 6. Deep dives

### Deep dive 1: why leases and fencing are both needed

<!-- anim: cs-flow -->

- A lock without expiry blocks forever when its holder dies; so locks are leases.
- A lease can expire while the holder is still running (GC pause, VM freeze, slow network): the holder cannot know. Two processes then act at once.
- The only reliable fix is at the resource: a **fencing token** that increases with every grant, checked by the resource. The lock service gives safety *to the resource*, not to the client's belief.
- If the resource can't check tokens (an external API), make operations idempotent or accept the risk explicitly.

### Deep dive 2: Redis locks, Redlock and consensus

| Approach | Safe under failover? | Speed | Use for |
| --- | --- | --- | --- |
| Single Redis `SET NX PX` + owner-checked release | No (async replication can drop the lock) | Very fast | Efficiency locks |
| Redlock (majority of 5 independent Redis nodes) | Depends on clock assumptions; no fencing token | Fast | Debated; prefer one of the others |
| Consensus store (etcd, ZooKeeper, Chubby) | Yes, with fencing | A few ms | Correctness locks, leader election |
| Database row lock or unique row | Yes, within that database | Depends | When the resource is that database |

<!-- anim: redis-lock -->

### Deep dive 3: scaling, fairness and waiters

- Shard lock names across Raft groups by hash; each group is independent.
- Batch writes (group commit) and make renewals per session to cut log traffic.
- Fair waiting: waiters append to a queue (sequential nodes in ZooKeeper); each watches only its predecessor, so a release wakes exactly one waiter (no thundering herd).
- Shared locks: grant to all readers whose queue position precedes the first writer.
- Cross-region: either a single home region per lock (remote callers pay latency) or per-region locks over partitioned resources. Global consensus per acquire is slow.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::svc --> E1[One etcd cluster]:::edge
    end
    subgraph X100[100x]
      C2[Clients, session batching]:::svc --> R2[Router]:::edge --> G2[Many Raft groups, sharded by lock name]:::edge
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Leader write throughput | Tens of thousands of ops per second | Shard into groups, batch |
| Renewal traffic | Many locks per client | Session leases |
| Herd on release | Thousands of waiters | Queue with predecessor watches |
| Hot lock | Everyone wants one lock | Redesign: partition the work, or use a queue instead of a lock |
| Paused holders | Garbage collection, VM pauses | Fencing tokens at the resource |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Consensus for correctness locks | Redis primary/replica | Failover can't lose a lock |
| Fencing tokens | Trusting the lease | Pauses break any lease-only scheme |
| Session leases | Per-lock TTLs | Fewer heartbeats, consistent expiry |
| Predecessor watches | Everyone watches the lock | No thundering herd |
| CP behaviour | Available during partitions | Two holders is worse than waiting |

## 9. Senior signals

- Asks "efficiency or correctness?" and picks the design from the answer.
- Explains why leases are needed and why they're not enough.
- Introduces fencing tokens and where they are checked.
- Knows the Redis failover problem and the Redlock debate.
- Scales with sharded consensus groups and fair, herd-free waiting.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify purpose (efficiency vs correctness), scale, latency |
| 5 to 10 | Estimate operations and why one group isn't enough |
| 10 to 15 | API with sessions and tokens |
| 15 to 25 | Consensus-based design, acquire path, failures |
| 25 to 33 | Leases, pauses, fencing |
| 33 to 40 | Alternatives: Redis, Redlock, database |
| 40 to 45 | Scaling, fairness, cross-region |

**Common mistakes:** `SETNX` without expiry; releasing with plain `DEL`; claiming a lock alone makes writes safe; one global lock everyone contends for.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Mutual exclusion | Plus expiry | Efficiency vs correctness distinction |
| Core design | Single node | Replicated | Consensus with majority commit |
| Leases | None | Per-lock TTL | Sessions with heartbeats and grace |
| Safety | Trusts lease | Owner-checked release | Fencing tokens checked by resource |
| Alternatives | None | Redis lock | Redis, Redlock, consensus, DB with trade-offs |
| Waiters | Polling | Watches | Fair queue, predecessor watches |
| Scaling | Ignored | Bigger cluster | Sharded groups, batching, cross-region choices |

## 12. Concepts used

- [Consensus and coordination](../../concepts/03-distributing-data/consensus.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [CAP and consistency](../../concepts/03-distributing-data/cap-consistency.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)

## References

- Kleppmann, "How to do distributed locking", 2016. https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Burrows, "The Chubby lock service for loosely-coupled distributed systems", OSDI 2006. https://research.google/pubs/the-chubby-lock-service-for-loosely-coupled-distributed-systems/
- Redis documentation, "Distributed Locks with Redis". https://redis.io/docs/latest/develop/use/patterns/distributed-locks/
- Apache ZooKeeper, "Recipes: Locks". https://zookeeper.apache.org/doc/current/recipes.html
