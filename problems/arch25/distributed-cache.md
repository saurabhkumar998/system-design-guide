# Design a distributed cache

> Tier: Arch 25 · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [replication](../../concepts/03-distributing-data/replication.md), [gossip](../../concepts/03-distributing-data/gossip.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md)

**In one line:** build a Redis- or Memcached-like cluster that holds terabytes of hot data in memory across many nodes, answers gets and sets in under a millisecond, grows without going cold, and keeps serving when nodes fail.

<!-- anim: dc-flow -->

## 1. Clarify requirements

**Functional**

- `get(key)`, `set(key, value, ttl)`, `delete(key)`; optionally atomic increments.
- TTL expiry and eviction when memory is full (LRU or LFU).
- Values up to 1 MB; most are under 10 KB.

**Non-functional**

- p99 latency under 1 ms inside a data centre.
- Throughput: 5 million operations per second; 10 TB of data.
- Highly available: a node failure loses at most a little recently written data and recovers in seconds.
- Adding capacity must not invalidate most of the cache.
- Consistency: eventual is fine; this is a cache, the database is the source of truth.

**Out of scope:** durable storage guarantees, cross-region replication (mention as an extension), complex data types.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Memory | 10 TB × 1.3 overhead | 13 TB |
| Nodes for memory | 13 TB ÷ 64 GB usable per node | About 200 primaries |
| Nodes for throughput | 5M ops/s ÷ 100k per node | 50 nodes, so memory decides |
| With one replica each | 200 × 2 | About 400 nodes |
| Network per node | 25k ops/s × 2 KB | About 50 MB/s, fine |

<!-- anim: dc-size -->

## 3. API design

```text
GET key                      -> value | nil
SET key value EX 3600 [NX]   -> OK | nil (NX: only if absent)
DEL key                      -> 1 | 0
INCRBY key 5                 -> new value
MGET k1 k2 k3                -> values (client splits by node)

# Cluster management
CLUSTER SLOTS                -> slot ranges with primary and replicas
```

A binary protocol over persistent TCP connections, with pipelining. Clients are "smart": they cache the slot map and talk directly to the owning node.

## 4. Data model

```mermaid
erDiagram
    SLOT_MAP {
        int slot PK "0 to 16383"
        string primary_node
        string replica_nodes
        int config_epoch "increases on every change"
    }
    NODE {
        string node_id PK
        string address
        string role "primary or replica"
        string state "ok, suspect, failed"
    }
    ENTRY {
        string key PK
        bytes value
        bigint expires_at_ms
        int lru_clock
    }
    NODE ||--o{ SLOT_MAP : owns
```

Inside a node: a hash table from key to entry, with an approximate LRU clock per entry, a slab or jemalloc allocator to limit fragmentation, and expiry handled lazily (on access) plus by a background sampler.

## 5. High-level design

```mermaid
flowchart TB
    APP[App servers<br/>smart client, slot map, connection pools]:::svc --> N1[(Primary 1<br/>slots 0 to 81)]:::cache
    APP --> N2[(Primary 2<br/>slots 82 to 163)]:::cache
    APP --> NX[(… 200 primaries)]:::cache
    N1 -.async replication.-> R1[(Replica 1)]:::cache
    N2 -.async replication.-> R2[(Replica 2)]:::cache
    N1 <-.gossip: health, epochs.-> N2
    N2 <-.gossip.-> NX
    OPS[Operator or autoscaler]:::edge -.add node, move slots.-> N1
    APP -->|on miss| DB[(Database)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Read and write path

```mermaid
sequenceDiagram
    participant A as App
    participant P as Primary for slot
    participant R as Replica
    participant D as Database
    A->>A: slot = hash(key) mod 16384, find owner
    A->>P: GET key
    alt hit
        P-->>A: value
    else miss
        P-->>A: nil
        A->>D: SELECT
        D-->>A: row
        A->>P: SET key value EX 3600
        P--)R: replicate
    end
```

1. The client maps the key to a slot and the slot to a node using its cached map; one network hop.
2. On a miss the application reads the database and fills the cache (cache-aside), with a TTL.
3. Writes replicate asynchronously to the replica.
4. Failure path: if the node moved or failed, the client gets a redirect (MOVED or ASK) or an error, refreshes its map and retries.

## 6. Deep dives

### Deep dive 1: partitioning

| Scheme | Adding a node moves | Notes |
| --- | --- | --- |
| hash mod N | Almost every key | The cache goes cold on every resize |
| Consistent hashing ring with virtual nodes | About 1/N of keys | Used by Memcached clients (ketama), Cassandra, DynamoDB |
| Fixed hash slots (16,384) assigned to nodes | Only the slots you choose to move | Redis Cluster; explicit, easy to rebalance gradually |

<!-- anim: hash-ring -->

### Deep dive 2: failure detection and failover

- Nodes gossip heartbeats. A node that misses them for a timeout is marked "suspect" by one peer and "failed" once a majority of primaries agree, which avoids one flaky link causing a failover.
- The failed primary's replica is promoted with a higher config epoch; the new slot map spreads by gossip; clients learn of it through redirects.
- Asynchronous replication means a few writes may be lost on failover. For a cache that's fine; for counters or locks, say so.
- If a primary and all its replicas are gone, that slot range is empty: the app falls back to the database, which must be protected by rate limits and request coalescing.

### Deep dive 3: hot keys, big keys and stampedes

- **Hot keys:** a single key at hundreds of thousands of reads per second saturates one node. Fixes: an in-process cache in the app with a short TTL, reading from replicas, or splitting the key into copies (`key#1..#8`).
- **Big keys:** multi-megabyte values block a single-threaded node; split them or store them elsewhere.
- **Stampedes:** when a popular key expires, many clients hit the database at once. Use a short lock or "single flight" so one request rebuilds it, early probabilistic refresh, and jittered TTLs. See [Caching](../../concepts/04-performance/caching.md).
- **Eviction policy:** LRU is the default; LFU keeps steady favourites better under scans.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> C1[(One Redis with a replica)]:::cache
    end
    subgraph X100[100x]
      A2[Apps with local L1 cache]:::svc --> C2[(Cluster: 200 primaries + replicas<br/>hash slots, gossip)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| One node's memory | Data over about 64 GB | Partition across nodes |
| Resizing | Mod-N hashing | Consistent hashing or hash slots |
| Single node CPU | About 100k ops/s | More shards; multi-threaded I/O |
| Hot key | One key over a node's limit | Local L1 cache, replicas, key splitting |
| Connection count | Thousands of app instances × nodes | Connection pooling, proxies (twemproxy, Envoy) for very large fleets |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Hash slots | mod N | Gradual, explicit rebalancing |
| Smart clients | Proxy tier for all traffic | One fewer hop; proxies only when client counts explode |
| Async replication | Sync | Latency matters more than the last few writes of cached data |
| Majority-agreed failover | Any node can declare failure | Avoids false failovers from one bad link |
| Cache-aside with TTL | Write-through | Simple, the database stays the source of truth |

## 9. Senior signals

- Sizes the cluster by memory and throughput and notices which one dominates.
- Explains why mod-N hashing makes resizing painful and what replaces it.
- Covers failure detection without split brain and admits async replication loses writes.
- Handles hot keys, big keys and stampedes.
- Keeps "cache" semantics clear: the database is the source of truth.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify operations, size, latency, consistency expectations |
| 5 to 10 | Estimate memory and nodes |
| 10 to 15 | API and node internals (hash table, eviction, expiry) |
| 15 to 25 | Partitioning and client routing |
| 25 to 35 | Replication, failure detection, failover |
| 35 to 42 | Hot keys, stampedes, eviction |
| 42 to 45 | Trade-offs and extensions (multi-region, persistence) |

**Common mistakes:** mod-N hashing; one giant node; no failover story; treating the cache as durable storage.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Get and set | Plus TTL, eviction | Plus latency, scale, consistency |
| Estimation | None | Memory | Memory and throughput, nodes derived |
| Node internals | Ignored | Hash table | Plus eviction, lazy and active expiry |
| Partitioning | mod N | Consistent hashing | Hashing or slots with rebalancing story |
| Replication and failover | None | Replicas | Majority detection, promotion, client map refresh |
| Hot spots | Ignored | Hot keys | Hot keys, big keys, stampedes |
| Client design | Ignored | Proxy | Smart client vs proxy trade-off |

## 12. Concepts used

- [Caching patterns and invalidation](../../concepts/04-performance/caching.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Replication, failover and leader election](../../concepts/03-distributing-data/replication.md)
- [Gossip protocol](../../concepts/03-distributing-data/gossip.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)

## References

- Nishtala et al., "Scaling Memcache at Facebook", NSDI 2013. https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala
- Redis documentation, "Redis cluster specification". https://redis.io/docs/latest/operate/oss_and_stack/reference/cluster-spec/
- Karger et al., "Consistent Hashing and Random Trees", STOC 1997. https://dl.acm.org/doi/10.1145/258533.258660
- Twitter Engineering, "Twemcache" and twemproxy. https://github.com/twitter/twemproxy
