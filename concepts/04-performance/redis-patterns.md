# Redis patterns

> Module 4: Performance and traffic · Depth: standard · Used in: rate limiter, leaderboard, distributed cache, chat presence, typeahead, job scheduler, [URL shortener](../../problems/arch25/url-shortener.md)

**In one line:** Redis is an in-memory data structure server, and most interview uses of it are one of about eight patterns built from its data types and atomic commands.

<!-- anim: redis-leaderboard -->

## 1. The problem it solves

Many features need shared state that is read and written very often, must be fast (well under a millisecond), and does not need the full guarantees of a database: counters, rate limits, sessions, leaderboards, locks, "who is online" and short-lived queues. Doing these in a relational database means row locks and disk writes for data that changes thousands of times a second. Doing them in each app server's memory means every server sees a different value.

Redis sits in the middle: one shared, in-memory store that every app server talks to, with data types (not just strings) and commands that run atomically, so two servers updating the same counter never step on each other.

## 2. Intuition

Think of Redis as a whiteboard in the middle of an office that everyone can reach. It is fast to read and write, and it has ready-made sections: a tally chart (counters), a ranked list (sorted set), a sign-up sheet that clears itself (keys with expiry), a pigeonhole of messages (lists and streams). Only one person can write at a time, so no two edits collide. But it is a whiteboard: if the building loses power and nobody took a photo (persistence), the contents are gone.

## 3. How it works

### Why it is fast, and the limits that follow

- Data lives in RAM, and each command runs on a **single thread** (network I/O can use more threads since Redis 6). Each command is therefore atomic without any locks.
- One slow command blocks everything behind it. `KEYS *`, a huge `DEL`, or `SMEMBERS` on a set of a million items can stall the server for hundreds of milliseconds. Use `SCAN`, `UNLINK` and bounded ranges.
- One instance handles roughly 100,000 or more simple operations per second. Beyond that, or beyond one machine's memory, use Redis Cluster, which splits keys across 16,384 hash slots on several primaries.

### Data types and what they are for

| Type | What it is | Key commands | Typical use |
| --- | --- | --- | --- |
| String | Bytes or a number | `GET`, `SET … EX`, `INCR`, `SET … NX` | Cache entries, counters, locks, rate limits |
| Hash | Field-value map under one key | `HSET`, `HGET`, `HINCRBY` | User session, object with fields |
| List | Linked list, push and pop at either end | `LPUSH`, `RPOP`, `BLMOVE`, `LTRIM` | Simple queue, latest N items |
| Set | Unordered unique members | `SADD`, `SISMEMBER`, `SINTER` | Tags, "who liked this", online users |
| Sorted set | Members ordered by a score | `ZADD`, `ZINCRBY`, `ZREVRANGE`, `ZRANK`, `ZRANGEBYSCORE` | Leaderboards, sliding-window rate limits, delayed jobs, time-ordered feeds |
| Stream | Append-only log with consumer groups | `XADD`, `XREADGROUP`, `XACK` | Lightweight event queue with acknowledgements |
| HyperLogLog | Approximate distinct counter in 12 KB | `PFADD`, `PFCOUNT` | Unique visitors with about 0.8% error |
| Bitmap | Bits addressed by offset | `SETBIT`, `BITCOUNT` | Daily active flags per user id |
| Geo | Sorted set with geohash scores | `GEOADD`, `GEOSEARCH` | Nearby drivers or shops |

### The eight patterns

1. **Cache:** `SET key value EX 3600`, read with `GET`. See [Caching patterns](caching.md).
2. **Counter:** `INCR views:post:9`. Atomic, so no lost updates. Flush to the database in batches.
3. **Rate limiter:** fixed window with `INCR` plus `EXPIRE` on a key like `rl:user7:202612161015`; sliding window with a sorted set of timestamps (`ZADD`, `ZREMRANGEBYSCORE` older than the window, `ZCARD`); or a token bucket in a Lua script.
4. **Leaderboard:** a sorted set. `ZINCRBY board 50 priya` updates a score, `ZREVRANGE board 0 9 WITHSCORES` reads the top 10, `ZREVRANK board priya` gives a rank. All are O(log N).
5. **Session store:** a hash per session with a TTL, so app servers stay stateless.
6. **Distributed lock:** `SET lock:job7 <random token> NX PX 30000`, and release with a Lua script that deletes only if the token still matches. See the stepper below for why each part matters.
7. **Queue:** a list with `LPUSH` and blocking `BLMOVE` into a processing list (so a crashed worker's job is not lost), or a stream with consumer groups and `XACK`.
8. **Pub/sub and presence:** `PUBLISH` and `SUBSCRIBE` for fire-and-forget fan-out (no storage: offline subscribers miss messages); presence with a key per user that has a short TTL refreshed by heartbeats.

### Atomic multi-step operations

When a pattern needs "read, decide, write" (check a token, then delete; check a limit, then increment), do it in one step on the server:

- **Lua scripts** (`EVAL`) run atomically: nothing else runs while the script runs.
- **MULTI / EXEC** queue commands and run them together; `WATCH` adds optimistic locking.
- **Pipelining** only batches commands to save round trips; it is not atomic.

### Persistence and replication

| Option | How it works | Data lost on crash | Cost |
| --- | --- | --- | --- |
| None | Pure cache | Everything | Fastest |
| RDB snapshots | Fork and write the whole dataset every few minutes | Up to the snapshot interval | Fork can pause a large instance briefly |
| AOF, fsync every second | Append each write to a log | About 1 second | Bigger files, periodic rewrite |
| AOF, fsync always | Sync each write | Almost none | Much slower writes |

Replication to replicas is **asynchronous**. If the primary fails, a replica is promoted (by Sentinel or by Cluster) and recent writes that had not reached it are lost. That is the main reason Redis is not your system of record for money or orders.

## 4. Architecture diagram

```mermaid
flowchart TB
    A1[App server 1]:::svc --> RC
    A2[App server 2]:::svc --> RC
    A3[App server 3]:::svc --> RC
    subgraph RC[Redis Cluster: 16384 hash slots]
        P1[(Primary 1<br/>slots 0 to 5460)]:::cache
        P2[(Primary 2<br/>slots 5461 to 10922)]:::cache
        P3[(Primary 3<br/>slots 10923 to 16383)]:::cache
        R1[(Replica 1)]:::cache
        R2[(Replica 2)]:::cache
        R3[(Replica 3)]:::cache
        P1 -.async.-> R1
        P2 -.async.-> R2
        P3 -.async.-> R3
    end
    RC -.batched flush.-> DB[(Database<br/>source of truth)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

A key's slot is `CRC16(key) mod 16384`. Commands that touch several keys only work if all keys are in the same slot; a **hash tag** forces that: `{user7}:cart` and `{user7}:profile` both hash only on `user7`.

## 5. Workflow: a sliding-window rate limit check

```mermaid
sequenceDiagram
    participant A as API server
    participant R as Redis
    A->>R: EVAL ratelimit.lua key=rl:user7 now=1000 window=60 limit=100
    Note over R: atomic script<br/>ZREMRANGEBYSCORE drops entries older than 60 s<br/>ZCARD counts what is left
    alt count below 100
        R->>R: ZADD now, EXPIRE 60
        R-->>A: allowed, 37 left
        A->>A: handle the request
    else limit reached
        R-->>A: denied, retry in 12 s
        A->>A: return 429 Too Many Requests
    end
```

Failure path: if Redis is unreachable, the API must choose to **fail open** (allow the request, risk abuse) or **fail closed** (reject it, risk an outage). Most rate limiters fail open with a local in-memory fallback limit.

<!-- anim: redis-lock -->

## 6. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Redis vs Memcached | Redis: data types, persistence, replication, Lua | Memcached: plain strings, multi-threaded, simple; only for caching |
| Lock in Redis vs in a coordination service | Redis: fast, fine for "avoid doing work twice" | ZooKeeper or etcd: consensus-backed, with fencing tokens, for "two holders would corrupt data" |
| List queue vs Stream vs Kafka | List: simplest | Stream: consumer groups and acks; Kafka: durable, replayable, huge scale |
| Pub/sub vs Streams | Pub/sub: no storage, lowest latency | Streams: messages kept, consumers can catch up |
| Cluster vs single primary with replicas | Cluster: scales writes and memory | Single primary: simpler, multi-key commands work freely |

## 7. Numbers to remember

| Item | Rough value |
| --- | --- |
| Simple command latency in the same data centre | 0.1 to 0.5 ms round trip |
| Throughput per instance | About 100k ops per second, much more with pipelining |
| Practical memory per instance | Tens of GB; larger forks get slow |
| Hash slots in Redis Cluster | 16,384 |
| HyperLogLog size and error | 12 KB, about 0.81% |
| Sorted set update or rank | O(log N) |

## 8. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Hot key | One key gets most traffic and saturates one shard | Local cache in front, split the key (`counter:{1..10}`), read replicas |
| Big key | A 50 MB hash blocks the thread when read or deleted | Keep values small; `UNLINK` instead of `DEL`; split collections |
| Memory full | Writes fail or keys are evicted unexpectedly | Set `maxmemory` and an eviction policy; monitor memory and evictions |
| Failover loses writes | Async replica promoted without the last writes | Accept it for caches; keep critical data in a database; `WAIT` for important writes |
| Lock expires while still held | A long GC pause outlives the TTL; two workers run | Fencing tokens checked by the resource, or a consensus-backed lock |
| Blocking command in production | `KEYS *` stalls every client | Disable or rename dangerous commands; use `SCAN` |

## 9. In the interview

**When to bring it up:** for any shared, fast-changing state: counters, rate limits, leaderboards, sessions, presence, locks or a cache. Name the data type, not just "Redis".

**30-second explanation:** "For the leaderboard I'd use a Redis sorted set per game and season: `ZINCRBY` on every score update and `ZREVRANGE` for the top 100, both log N. A million players is about 100 MB, so one shard is fine, with a replica for failover. The source of truth is the scores table in the database, and Redis can be rebuilt from it if we lose it."

**Follow-ups interviewers ask:**

- What if Redis goes down? (Replica failover in seconds; the data can be rebuilt from the database; the rate limiter fails open.)
- Is a Redis lock safe? (Safe enough to avoid duplicate work, not to guarantee mutual exclusion under pauses; use fencing tokens or etcd for correctness.)
- How do you shard a leaderboard of 500 million players? (Shard by score range or by player with a merge step for the top N, or keep exact top N and approximate ranks below it.)

## 10. Practice

<details><summary>Q1. Design the Redis keys and commands for "show the top 10 players today and my own rank".</summary>

One sorted set per day: `lb:2026-12-16`. On each score event, `ZINCRBY lb:2026-12-16 <points> <player>`. Top 10: `ZREVRANGE lb:2026-12-16 0 9 WITHSCORES`. My rank: `ZREVRANK lb:2026-12-16 <player>` (add 1 for display). Set `EXPIRE` to a few days so old boards clean themselves up. For a weekly board, either keep a separate set or combine daily sets with `ZUNIONSTORE`.

</details>

<details><summary>Q2. Two app servers both run `GET count`, add 1 and `SET count`. Counts are lost. Why, and what are two fixes?</summary>

Both read the same value, both add 1, and both write the same result: one increment is lost (a lost update). Fix 1: use `INCR count`, which reads and writes in one atomic command on Redis's single thread. Fix 2: for more complex logic, put the read-modify-write in a Lua script, or use `WATCH` with `MULTI`/`EXEC` and retry if the key changed.

</details>

<details><summary>Q3. A worker takes a Redis lock with a 30-second TTL, then pauses for 40 seconds in garbage collection. What can go wrong, and how do you protect the data?</summary>

The lock expires at 30 seconds, a second worker takes it and starts the job, and then the first worker wakes up and keeps writing, believing it still holds the lock. Two workers now write at once. Checking the token on release only prevents the first worker from deleting the second worker's lock; it does not stop its writes. Protect the data with a fencing token: an increasing number issued with each lock, which the database or storage checks, rejecting writes with an older token. Or use a lock service built on consensus (etcd, ZooKeeper) that provides such tokens.

</details>

## 11. Related

- Concepts: [Caching patterns](caching.md), [Consistent hashing](../03-distributing-data/consistent-hashing.md), [Replication](../03-distributing-data/replication.md), [Consensus](../03-distributing-data/consensus.md), message queues
- Problems: rate limiter, leaderboard, distributed cache, chat system (presence), [URL shortener](../../problems/arch25/url-shortener.md)

## References

- Redis documentation, "Understand Redis data types". https://redis.io/docs/latest/develop/data-types/
- Redis documentation, "Distributed locks with Redis". https://redis.io/docs/latest/develop/use/patterns/distributed-locks/
- Kleppmann, "How to do distributed locking", 2016. https://martin.kleppmann.com/2016/02/08/how-to-do-distributed-locking.html
- Redis documentation, "Redis persistence". https://redis.io/docs/latest/operate/oss_and_stack/management/persistence/
- Redis documentation, "Scale with Redis Cluster". https://redis.io/docs/latest/operate/oss_and_stack/management/scaling/
