# Caching patterns and invalidation

> Module 4: Performance and traffic · Depth: deep dive · Used in: [URL shortener](../../problems/arch25/url-shortener.md), distributed cache, news feed, typeahead, rate limiter, CDN

**In one line:** keep a copy of hot data somewhere faster and closer than its source, and have a clear rule for when that copy stops being trusted.

<!-- anim: cache-aside-read -->

## 1. The problem it solves

Most systems read far more than they write, and a small share of the data gets most of the reads. A profile page, a product listing or a feed is read thousands of times between changes. Without a cache, every one of those reads goes to the database. The database then needs more replicas, more CPU and more disk throughput just to answer the same question over and over, and its latency rises as it fills up.

A cache cuts both problems. It answers repeated reads from memory in well under a millisecond, and it shields the database so that the database only sees the misses. The catch is that you now hold two copies of the same data, and they can disagree. Almost every hard question about caching is about that disagreement.

## 2. Intuition

Think of a busy restaurant kitchen. The walk-in fridge at the back (the database) holds everything, but walking there for each plate is slow. So the cook keeps a small tray next to the stove (the cache) with the ingredients used most often tonight. The tray is small, so things that have not been used for a while get put back (eviction). Anything on the tray for too long gets thrown away even if it was popular (expiry, or TTL). And when the fridge gets a new delivery of an ingredient, someone has to clear the old one off the tray, or the cook keeps using it (invalidation).

Those three rules, what to keep, how long to trust it and how to clear it on change, are the whole topic.

## 3. How it works

### Where caches live

A request can pass through several caches on its way to the data. Each one is closer to the user, and each one is harder to invalidate.

```mermaid
flowchart LR
    U[Browser cache]:::client --> CDN[CDN edge]:::edge --> RP[Reverse proxy cache]:::edge --> APP[App service<br/>in-process cache]:::svc --> DC[(Distributed cache<br/>Redis or Memcached)]:::cache --> DB[(Database<br/>buffer pool)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| Layer | What it holds | Typical hit cost | How you invalidate it |
| --- | --- | --- | --- |
| Browser | Static files, API responses with `Cache-Control` | 0 network | Only by short max-age or by changing the URL (versioned file names) |
| CDN edge | Images, video segments, scripts, some API responses | 5 to 30 ms from the user | Purge API (seconds to minutes), or versioned URLs |
| Reverse proxy | Whole HTTP responses | Under 1 ms inside the data centre | Purge, or short TTL |
| In-process (local) | Small, very hot objects in the service's own memory | Nanoseconds to microseconds | Hard: each instance has its own copy, so use short TTLs or a broadcast |
| Distributed cache | Objects shared by every app instance | 0.2 to 1 ms round trip | Delete the key; every instance sees the change |
| Database buffer pool | Disk pages the database keeps in RAM | Inside the query time | Managed by the database |

In the interview, "add a cache" usually means the distributed cache layer, so the rest of this page focuses there. CDNs get their own page.

### The basic parts

- **Key:** a string built from the request, such as `user:42` or `feed:v3:user:42:page:1`. Putting a version in the key (`v3`) lets you drop a whole family of old keys by bumping the version.
- **Value:** the serialised object, usually a few hundred bytes to a few KB. Huge values hurt: one 5 MB value blocks a single-threaded Redis while it is copied.
- **TTL (time to live):** how long the entry may be served. TTL is your safety net. Even if every other invalidation path fails, the stale value dies when the TTL runs out.
- **Eviction policy:** what to throw away when memory is full. LRU (least recently used) is the usual default.
- **Hit ratio:** hits divided by all reads. This one number decides whether the cache is worth having.

### Why hit ratio matters so much

Say a cache hit costs 0.5 ms and a miss costs 0.5 ms plus a 10 ms database read.

| Hit ratio | Average read time | Share of reads that reach the database |
| --- | --- | --- |
| 80% | 0.5 + 0.2 × 10 = 2.5 ms | 20% |
| 95% | 0.5 + 0.05 × 10 = 1.0 ms | 5% |
| 99% | 0.5 + 0.01 × 10 = 0.6 ms | 1% |

Going from 95% to 99% looks small, but it cuts database traffic by five times. That is why teams spend so much effort on the last few percent.

## 4. Architecture diagram

The common setup: stateless app servers behind a load balancer, a shared cache cluster split across nodes by consistent hashing, and the database behind it. An invalidation path listens to database changes so that writes made by other services also clear the cache.

```mermaid
flowchart TB
    C[Clients]:::client --> LB[Load balancer]:::edge
    LB --> A1[App 1]:::svc
    LB --> A2[App 2]:::svc
    LB --> A3[App 3]:::svc
    A1 & A2 & A3 -->|get / set / delete| CC
    subgraph CC[Cache cluster, consistent hashing]
      direction LR
      R1[(Node 1)]:::cache
      R2[(Node 2)]:::cache
      R3[(Node 3)]:::cache
    end
    A1 & A2 & A3 -->|misses and writes| DB[(Primary DB)]:::db
    DB -->|change log| CDC[Change data capture<br/>consumer]:::queue
    CDC -->|delete changed keys| CC
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 5. Workflow

### Happy path: a cache-aside read

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Service
    participant R as Cache
    participant D as Database
    C->>S: GET /users/42
    S->>R: GET user:42
    alt hit
        R-->>S: value
    else miss
        R-->>S: null
        S->>D: SELECT * FROM users WHERE id = 42
        D-->>S: row
        S->>R: SET user:42 value EX 600
    end
    S-->>C: 200 OK
```

1. The service builds the key `user:42` from the request.
2. It asks the cache. On a hit it returns at once.
3. On a miss it reads the database, which stays the source of truth.
4. It stores the result with a TTL (here 10 minutes), so the next read hits.
5. It answers the client. If the cache is down, the service skips steps 2 and 4 and reads the database directly. A cache should make the system faster, never make it unavailable.

### Write path: update the database, then delete the key

1. Write the new value to the database and wait for the commit.
2. Delete the cache key (do not overwrite it).
3. The next read misses and loads the fresh row.

Why delete and not set? If two writers race, "set" can leave the older value in the cache when the requests finish out of order. A delete is safe to repeat and needs no ordering, because the next reader always loads from the database.

Why the database first? If you delete the cache first and then write the database, a reader can slip in between, miss, load the old row and put it back in the cache before your write lands.

### Failure path: the stale-set race

Delete-after-write still has one narrow race. A reader that missed can load the old row, stall, and write it into the cache after the writer's delete. Step through it below, and then see how a lease closes the gap.

<!-- anim: cache-race -->

The fix used by Facebook's memcache fleet is the **lease**. On a miss, the cache gives the reader a token. A delete on that key cancels the token. When the reader later tries to set the value, the cache checks the token and rejects the set if it was cancelled. Leases also rate-limit refills, which handles the thundering herd described in section 9. If your cache has no lease support, a short TTL on keys that change often limits how long a stale value can live.

## 6. Animation and simulator

The animation at the top of this page steps through hits, misses and invalidation. The one below compares the three write strategies.

<!-- anim: cache-write-strategies -->

The simulator runs 1,000 keys with skewed (Zipf) traffic, which is how real traffic looks: a few keys get most of the reads. Change the inputs and watch the hit ratio and the database load react.

<!-- anim: cache-sim -->

Things to notice while you play with it:

- A cache holding only 20% of the keys can still serve most reads, because traffic is skewed. Lower the skew and the same cache becomes far less useful.
- Restarting the cache causes a burst of database queries (a cold start). Without jitter, the keys loaded together expire together one TTL later, so the burst comes back.
- Expiring the hottest key at high traffic sends a pile of identical queries to the database. Single flight turns that pile into one query.

## 7. Variants and trade-offs

### Read patterns

| Pattern | Who loads on a miss | Good for | Watch out for |
| --- | --- | --- | --- |
| Cache-aside (lazy loading) | The application | The default choice. Only data that is read gets cached, and a cache outage is survivable | Every miss costs three trips. Cache logic lives in app code |
| Read-through | The cache library or proxy calls a loader | Cleaner app code, one place for loading logic | The cache layer now depends on the database |
| Refresh-ahead | The cache reloads popular keys shortly before they expire | Keeping hot keys always warm, such as a home page | Wastes work on keys that would not have been read again |

### Write patterns

| Pattern | Write latency | Read freshness | Risk | Typical use |
| --- | --- | --- | --- | --- |
| Write-through | Slower (cache and database both written) | Fresh right after the write | Fills the cache with data nobody reads | Data read soon after it is written, such as a user's settings |
| Write-back (write-behind) | Fastest (cache only) | Fresh in cache, the database lags | Writes are lost if a cache node dies before the flush | Counters, likes, metrics where losing a few seconds is acceptable |
| Write-around | Database speed | The first read after a write misses | None beyond the extra miss | Data written once and read rarely, such as logs and audit rows |
| Cache-aside with delete | Database speed plus one delete | The next read loads fresh data | The stale-set race above | The default for most product data |

### Eviction policies

| Policy | Throws out | Strong when | Weak when |
| --- | --- | --- | --- |
| LRU | The entry not used for the longest time | Recent use predicts future use, which is most product traffic | One big scan (a batch job reading everything once) flushes out the real hot set |
| LFU | The entry used least often | Popularity is stable over time | Yesterday's hits stay forever unless counts decay |
| FIFO | The oldest entry | Simple, cheap metadata | Ignores popularity entirely |
| TTL only | Whatever has expired | Data has a natural shelf life | Memory can still fill before anything expires |
| W-TinyLFU (Caffeine) | Combines recency and a compact frequency sketch | Mixed workloads; near-optimal hit ratios | More complex; mainly a local, in-process cache choice |

Redis approximates LRU and LFU by sampling a few keys and evicting the best candidate among them, which saves memory compared with an exact list. You choose the behaviour with `maxmemory-policy`, for example `allkeys-lru` for a pure cache or `volatile-ttl` to evict only keys that have an expiry.

### How to invalidate

| Approach | How it works | Staleness window | Cost |
| --- | --- | --- | --- |
| TTL only | Let entries expire | Up to the full TTL | Free, but stale reads are certain |
| Delete on write | The writing service deletes the key after the commit | Milliseconds (apart from the race) | Every writer must remember to do it |
| Change data capture | A consumer reads the database's change log and deletes keys | Under a second | One more pipeline, but it catches writes from every service and from manual fixes |
| Versioned keys | Put a version or timestamp in the key; writers bump the version | None for new readers | Old entries linger until evicted; the version must be fetched first |

A good default combines them: delete on write for speed, a change-data-capture consumer as the safety net, and a TTL on every key as the last line of defence.

## 8. Numbers to remember

| Item | Rough value |
| --- | --- |
| Read from main memory | About 100 ns |
| Read from an in-process cache | Under 1 µs (no network) |
| Round trip inside one data centre | About 0.5 ms |
| Redis or Memcached GET, including the network | 0.2 to 1 ms |
| One Redis instance (single command thread) | Roughly 100,000 simple operations per second; more with pipelining |
| Simple indexed database read | 1 to 10 ms, far more under load |
| Cross-continent round trip | 100 to 150 ms |
| Typical target hit ratio | 90% or more; 99% for very hot read paths |
| Memory sizing rule | Hot set × average value size × about 1.3 for overhead, then add replicas |

Quick sizing example: 50 million active users, a 1 KB profile each, and you want the most active 20% cached. That is 10 million × 1 KB × 1.3 ≈ 13 GB, which fits on two or three nodes, or six with one replica each.

## 9. Failure modes

| Failure | What happens | Fix |
| --- | --- | --- |
| Thundering herd (cache stampede) | A hot key expires and thousands of concurrent misses hit the database with the same query | Single flight: a short lock or a lease so only one request rebuilds; serve the stale value while one refresh runs; refresh hot keys early |
| Avalanche (mass expiry) | Many keys loaded at the same time expire at the same time, or a cache node restarts empty | Add random jitter to TTLs; warm the cache before taking traffic; rate-limit refills |
| Penetration | Requests for keys that do not exist (often an attacker scanning IDs) always miss and always reach the database | Cache "not found" for a short TTL (negative caching), or check a [Bloom filter](../08-specialised/bloom-filter.md) of valid IDs first |
| Hot key | One key (a celebrity's profile) gets more traffic than a single cache node can serve | Keep a copy in each app instance's local cache with a short TTL; or split the key into N copies (`key#1` to `key#N`) and read a random one |
| Big key | A single large value blocks the node while it is copied and fills the network | Split it into pages or fields; compress; keep values small |
| Stale data | A missed invalidation leaves old data in the cache | TTL on every key; change-data-capture invalidation; leases for the race |
| Cache node failure | Keys on the failed node all miss at once | Consistent hashing so only that node's keys move; replicas; let the database absorb a short burst behind a rate limit |

The thundering herd is the failure interviewers ask about most. Step through it:

<!-- anim: cache-stampede -->

## 10. Used in practice

- **Facebook's memcache deployment** (the 2013 paper "Scaling Memcache at Facebook") is the classic reference. It uses cache-aside with delete on write, leases to stop stale sets and stampedes, and a daemon that reads the MySQL commit log to broadcast deletes to every region.
- **Netflix EVCache** is a memcached-based cache that copies data across availability zones, so that losing a zone does not mean a cold cache.
- **Redis** is the usual choice when you need more than plain get and set: sorted sets for leaderboards, counters, rate limiting, and locks. See the Redis patterns page.
- **Caffeine** (Java) is a popular in-process cache, using W-TinyLFU eviction. Teams often put it in front of Redis for the hottest keys.
- **CDNs** such as Cloudflare, Akamai and CloudFront cache static files and media at the edge, with purge APIs for invalidation.

## 11. In the interview

**When to bring it up:** as soon as the read rate is much higher than the write rate, the same data is read many times, or a latency target sits below what the database can give. Say where the cache goes, what the key is, what the TTL is and how it is invalidated. Do not just draw a box labelled "cache".

**30-second explanation:** "Reads outnumber writes about 100 to 1 here, so I'll put a Redis cluster in front of the database using cache-aside. The key is the short code, the TTL is 24 hours, and on any update we write the database and then delete the key. With a hit ratio near 95%, the database only sees about 5% of reads. To protect against a hot key expiring, rebuilds use a short lock so only one request queries the database."

**Follow-ups interviewers ask:**

- What happens if the cache cluster goes down? (Reads fall back to the database behind a rate limit or circuit breaker; the database must be sized to survive at least a partial outage.)
- How do you keep the cache and database consistent? (Database first, then delete; TTL as backstop; change data capture for writes from other services; leases for the race.)
- How do you handle a celebrity key? (Local cache, key splitting, or replicas for reads.)
- Why not cache everything? (Memory cost, more invalidation paths, and stale-data risk for data that is rarely reread.)
- How do you choose the TTL? (By how stale the product can tolerate, for example seconds for prices and hours for profile photos, with jitter.)

## 12. Practice

<details><summary>Q1. Your cache hit ratio drops from 95% to 80% overnight. What do you check, and what happens to the database?</summary>

Database read traffic quadruples, from 5% to 20% of all reads. Check, in this order: whether a deploy changed key names (for example a new field in the key, so every old entry is now useless); whether memory filled up and evictions spiked (a big-key or traffic change); whether a node restarted empty; and whether a batch job is scanning keys and pushing out the hot set under LRU. Look at evictions per second, memory use, and keyspace hit and miss counters.

</details>

<details><summary>Q2. A product price changes and users see the old price for up to an hour. The service deletes the key after each update. Why could this still happen, and how do you fix it?</summary>

Several reasons. Another service or a manual SQL fix may update prices without deleting the key; a change-data-capture consumer fixes that. The stale-set race can put the old price back after the delete; leases or a much shorter TTL on prices fix that. A CDN or browser may also be caching the API response; set `Cache-Control` correctly on price endpoints. Finally, the TTL of one hour is too long for prices; choose a TTL that matches how stale the business can accept.

</details>

<details><summary>Q3. Each like on a post must update a counter shown on the post. Writes are 50,000 per second on hot posts. Which write strategy do you use?</summary>

Write-back. Increment the counter in Redis (`INCR`) and flush the totals to the database every few seconds in batches. Losing a few seconds of likes if a node dies is acceptable for this feature, and it turns 50,000 writes per second into a handful of batched updates. For a very hot post, split the counter across several keys and sum them on read. This would be the wrong choice for money, where you need write-through or a proper ledger.

</details>

## 13. Related

- Concepts: [Bloom filter](../08-specialised/bloom-filter.md), Redis patterns, CDN and edge delivery, consistent hashing, load balancing
- Problems: [URL shortener](../../problems/arch25/url-shortener.md), distributed cache, news feed, typeahead, rate limiter

## References

- Nishtala et al., "Scaling Memcache at Facebook", NSDI 2013. https://www.usenix.org/conference/nsdi13/technical-sessions/presentation/nishtala
- Redis documentation, "Key eviction". https://redis.io/docs/latest/develop/reference/eviction/
- AWS whitepaper, "Database caching strategies using Redis". https://docs.aws.amazon.com/whitepapers/latest/database-caching-strategies-using-redis/welcome.html
- Einziger, Friedman and Manes, "TinyLFU: A Highly Efficient Cache Admission Policy", ACM Transactions on Storage, 2017. https://arxiv.org/abs/1512.00727
- Netflix Tech Blog, "Caching for a Global Netflix" (EVCache). https://netflixtechblog.com/caching-for-a-global-netflix-7bcc457012f1
