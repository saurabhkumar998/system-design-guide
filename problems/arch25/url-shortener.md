# Design a URL shortener

> Tier: Arch 25 · Difficulty: easy to medium · Concepts: [estimation](../../concepts/01-foundations/estimation.md), [caching](../../concepts/04-performance/caching.md), [Bloom filter](../../concepts/08-specialised/bloom-filter.md), consistent hashing, unique ID generation, key-value stores, idempotency

**In one line:** turn a long URL into a 7-character code, then redirect anyone who opens the code, very fast and for years, at around 100 reads for every write.

This problem looks easy, which is exactly why interviewers like it at senior level. Everyone draws the same boxes. What separates candidates is how they generate codes without collisions or a bottleneck, how they keep redirects fast at hundreds of thousands per second, and whether they handle the 301 versus 302 question, abuse and analytics with clear reasoning.

## 1. Clarify requirements

Ask before you draw. Here is a typical set of answers to work with.

**Functional**

- Create a short link for a long URL. The service picks the code.
- Optionally choose a custom alias, such as `sho.rt/summer-sale`.
- Opening the short link redirects to the long URL.
- Links can have an expiry date. The default is no expiry.
- The owner can see a click count per link. Detailed analytics are a stretch goal.

**Non-functional**

- Redirects are the hot path: p99 under 50 ms server time, and very high availability (99.99%). A broken redirect breaks someone else's product, like a printed QR code.
- Creating links can be a little slower and less available than redirects.
- Durability: once created, a link must never be lost or point somewhere else.
- Codes should not be guessable in sequence, so nobody can walk through every link.

**Out of scope** (say so out loud): user accounts and billing, link editing after creation, the analytics UI, and malware scanning beyond a hook for it.

## 2. Estimate

Assume 100 million new links a day, 100 reads per write, links kept 5 years and about 500 bytes per stored link (code, long URL averaging around 100 bytes, owner, timestamps, plus index and storage overhead).

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Writes | 100M / 86,400 s | About 1,200 per second, about 3,500 at a 3x peak |
| Reads | 1,200 × 100 | About 116,000 per second, about 350,000 at peak |
| Links stored | 100M × 365 × 5 | About 183 billion |
| Storage | 183B × 500 B | About 91 TB, about 275 TB with 3 replicas |
| Code length | 62^6 ≈ 57B is too few; 62^7 ≈ 3.5T | 7 characters, about 5% of the space used after 5 years |
| Cache | Most clicks happen in a link's first days: 100M × 7 days × 200 B | About 140 GB, a small Redis cluster |
| Redirect bandwidth | 350,000 × about 500 B per response | About 175 MB/s at peak, trivial |

Two conclusions drive the design. First, this is a read-heavy key lookup, so it is a cache and key-value store problem, not a relational one. Second, writes are low, so the write path can afford a strongly consistent store, but redirects must never depend on anything slow.

Change the inputs and see how the design pressure moves:

<!-- anim: url-estimate -->

## 3. API design

```http
POST /v1/links
Idempotency-Key: 6f1c…           # retries return the same link
Authorization: Bearer …
{ "long_url": "https://example.com/very/long/path?x=1",
  "custom_alias": "summer-sale",  # optional
  "expires_at": "2027-06-30T00:00:00Z" }   # optional

201 Created
{ "code": "k3Tq9Zb", "short_url": "https://sho.rt/k3Tq9Zb", "expires_at": null }
409 Conflict      # custom alias already taken
422 Unprocessable # invalid or blocked URL

GET /{code}
302 Found, Location: https://example.com/very/long/path?x=1
404 Not Found  |  410 Gone (expired)

GET /v1/links/{code}/stats   ->  { "clicks": 18233, "last_24h": 912 }
DELETE /v1/links/{code}      ->  204
```

Notes worth saying: the create call is idempotent through the `Idempotency-Key`, so a client that times out can safely retry. The redirect sits on the bare domain with the shortest possible path. Creation is rate-limited per user and per IP to slow spammers.

## 4. Data model

```mermaid
erDiagram
    LINK {
        string code PK "7 chars, base62, or a custom alias"
        string long_url "up to 2 KB"
        string owner_id "for 'my links' and quotas"
        timestamp created_at
        timestamp expires_at "null means never"
        bool is_custom
    }
    OWNER_LINKS {
        string owner_id PK
        timestamp created_at "sort key"
        string code
    }
    CLICK_COUNT {
        string code PK
        string day "sort key, yyyy-mm-dd"
        int clicks
    }
    LINK ||--o{ CLICK_COUNT : "aggregated per day"
    OWNER_LINKS }o--|| LINK : "index of"
```

**Database choice:** a partitioned key-value store such as DynamoDB or Cassandra, keyed by `code`. Every redirect is a single-key lookup, there are no joins, the data grows to hundreds of terabytes, and the store must spread across many nodes. Both support a conditional write ("put only if the key does not exist"), which we need for custom aliases. A relational database could hold this at the start, but at 183 billion rows you would be sharding it by hand.

`OWNER_LINKS` is a secondary index (a global secondary index in DynamoDB, or a second table) to list a user's links. `CLICK_COUNT` is written by the analytics pipeline, never on the redirect path.

## 5. High-level design

```mermaid
flowchart TB
    U[Browser or app]:::client --> DNS[GeoDNS]:::edge --> CDN[CDN edge<br/>TLS, DDoS shield]:::edge --> LB[Load balancer]:::edge
    LB --> RS[Redirect service<br/>stateless, Bloom filter]:::svc
    LB --> WS[Link service<br/>stateless, owns an ID block]:::svc
    RS -->|1 get| RC[(Redis cluster<br/>cache)]:::cache
    RS -->|2 on miss| KV[(Links table<br/>key-value, partitioned by code)]:::db
    WS -->|conditional put| KV
    WS -->|lease ID ranges| CO[ID coordinator<br/>etcd or a DB counter]:::queue
    RS -.->|click events| K[Kafka]:::queue
    WS -.->|link-created| K
    K --> AGG[Stream aggregator]:::svc --> CC[(Click counts)]:::db
    K --> SCAN[URL safety scanner]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

The redirect service and the link service are split because they have different scale and availability needs: redirects run at 100 times the traffic and must stay up even if creation is degraded. They share the links table.

### Write path (animated)

<!-- anim: url-write -->

```mermaid
sequenceDiagram
    participant C as Client
    participant L as Link service
    participant Z as ID coordinator
    participant D as Links table
    participant K as Kafka
    C->>L: POST /v1/links (Idempotency-Key)
    Note over L: next ID from local block, scramble, base62
    opt block 80% used (once per million links)
        L->>Z: lease next range
        Z-->>L: [97,000,000 .. 97,999,999]
    end
    L->>D: PUT code IF NOT EXISTS
    alt ok
        D-->>L: written
        L--)K: link-created
        L-->>C: 201 short_url
    else condition failed (custom alias taken)
        D-->>L: conflict
        L-->>C: 409
    end
```

1. The client sends the long URL with an idempotency key. If the same key was seen recently, the service returns the stored response instead of creating a second link.
2. The service validates the URL (scheme, length, block list).
3. It takes the next ID from the block of a million it leased earlier, scrambles it and encodes it as 7 base62 characters. No network call is needed.
4. It writes the row with a conditional put. For generated codes this always succeeds; for custom aliases it is the uniqueness check.
5. It publishes a `link-created` event for analytics and safety scanning, after the write, without blocking.
6. Failure path: if the database write times out, the client retries with the same idempotency key and gets the same code, so no duplicate link appears.

### Read path (animated)

<!-- anim: url-read -->

```mermaid
sequenceDiagram
    participant B as Browser
    participant R as Redirect service
    participant C as Cache
    participant D as Links table
    participant K as Kafka
    B->>R: GET /k3Tq9Zb
    R->>R: Bloom filter check
    alt definitely absent
        R-->>B: 404
    else maybe present
        R->>C: GET k3Tq9Zb
        alt hit
            C-->>R: long_url
        else miss
            R->>D: GET k3Tq9Zb
            D-->>R: row (check expiry)
            R->>C: SET k3Tq9Zb EX 86400
        end
        R--)K: click event (async, buffered)
        R-->>B: 302 Location: long_url
    end
```

1. The browser's request lands on the nearest edge and is forwarded to a redirect service instance.
2. The service checks an in-memory Bloom filter of issued codes. Made-up codes stop here with a 404.
3. It checks the cache. Most redirects are hits, because clicks cluster on recently shared links.
4. On a miss it reads one row from the links table, checks the expiry, and caches it with a TTL.
5. It sends a click event to Kafka from a local buffer, so a slow Kafka never slows a redirect.
6. Failure path: if the cache cluster is down, reads go to the links table behind a concurrency limit. If the click buffer is full, click events are dropped and counted, never blocking the redirect.

## 6. Deep dives

### Deep dive 1: generating unique codes

This is the heart of the problem. Here are the options an interviewer expects you to weigh.

| Approach | How | Pros | Cons |
| --- | --- | --- | --- |
| Hash the long URL | MD5 or SHA-256 of the URL, keep about 42 bits, base62 encode to 7 characters | No coordinator; the same URL can map to the same code | Collisions need a check and retry loop; two users sharing a link may want separate stats |
| Random code | 7 random base62 characters, insert if not exists | Simple, unguessable | Collision retries grow as the space fills; every create needs a read-before-write or conditional put |
| Single global counter | One database sequence, base62 encode | No collisions, short codes | Every create hits one hot row; codes are sequential and guessable |
| Range allocation (chosen) | A coordinator hands each instance a block of a million IDs; instances count locally, then scramble and encode | No collisions, no per-request coordination, coordinator load is tiny | Unused IDs are lost when an instance dies (harmless); needs a strongly consistent coordinator |
| Snowflake-style 64-bit IDs | Timestamp, machine and sequence bits | No coordinator at all | 64 bits needs 11 base62 characters, too long for a short link |

```mermaid
flowchart TB
    CO[ID coordinator<br/>next_free = 98,000,000]:::queue
    CO -->|41M to 41.99M| L1[Link service 1]:::svc
    CO -->|72M to 72.99M| L2[Link service 2]:::svc
    CO -->|97M to 97.99M| L3[Link service 3]:::svc
    L1 --> E1["41,203,117 → scramble → k3Tq9Zb"]:::client
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
```

The coordinator only does one atomic increment per million links per instance, so even 100 instances cause a handful of calls per hour. It can be a single row updated with compare-and-set in a strongly consistent database, or a counter in etcd or ZooKeeper. If the coordinator is down, instances keep issuing from the blocks they hold, and they lease the next block early (at 80% used), so a short coordinator outage is invisible.

To stop people walking the code space, the counter is scrambled before encoding: multiply by a large number that shares no factor with 62^7, modulo 62^7. That is a one-to-one mapping, so it cannot collide. Try it:

<!-- anim: url-codes -->

### Deep dive 2: 301 or 302, and caching redirects

| Choice | What the browser does | Effect on us |
| --- | --- | --- |
| 301 Moved Permanently | Caches the redirect, often for a long time, and stops asking us | Less traffic, but we stop seeing clicks and can never change or expire the link for that browser |
| 302 Found (or 307) | Asks us every time | Every click is counted, and expiry and takedowns work immediately; more traffic |

Pick 302 if analytics, expiry or abuse takedowns matter, which they almost always do for a product. You can still add `Cache-Control: private, max-age=60` to absorb rapid repeat clicks from the same browser, and you can choose to cache redirects at the CDN for a short time on links that have no analytics.

Inside the data centre, the cache does the heavy lifting. With a 7-day hot set of about 140 GB and a hit ratio above 90%, the links table sees around 10% of 350,000 reads per second, about 35,000 single-key reads a second, which a partitioned key-value store handles comfortably.

### Deep dive 3: hot links and abuse

A link shared by a celebrity can jump to tens of thousands of clicks per second, all on one key and therefore one cache node.

```mermaid
flowchart LR
    subgraph Before[Before: one hot key on one node]
      RS1[Redirect service x50]:::svc --> N1[(Cache node 3<br/>overloaded)]:::bad
    end
    subgraph After[After: local cache absorbs the spike]
      RS2[Redirect service x50<br/>local LRU, 5 s TTL]:::svc --> N2[(Cache node 3<br/>a few reads per second)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

- **Hot keys:** each redirect instance keeps a small in-process LRU cache with a short TTL (a few seconds). A hot link is then served from the memory of each instance, and the cache cluster sees one read per instance every few seconds. Because links never change after creation, the short TTL costs nothing in correctness; it only delays takedowns by seconds.
- **Scanning:** the Bloom filter returns 404 for made-up codes without touching the cache or database, and a rate limiter per IP stops scanners. Expired and deleted codes stay in the filter (it cannot delete), so they cost one cheap lookup and return 410.
- **Malicious destinations:** the `link-created` event feeds a scanner that checks the URL against threat lists and marks bad links as blocked. The redirect service then shows a warning page instead of redirecting.
- **Spam creation:** rate limits per account and IP, and CAPTCHA for anonymous creation.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x: a first version]
      A1[Client]:::client --> B1[One app server]:::svc --> C1[(One Postgres<br/>with a sequence)]:::db
    end
    subgraph X100[100x: this design]
      A2[Client]:::client --> E2[CDN and GeoDNS]:::edge --> L2[LB]:::edge --> R2[Redirect fleet]:::svc & W2[Link fleet]:::svc
      R2 --> K2[(Redis cluster)]:::cache
      R2 & W2 --> D2[(Partitioned KV store<br/>replicated in 2 regions)]:::db
      R2 -.-> Q2[Kafka analytics]:::queue
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Database read load | Around 10,000 redirects per second on one Postgres | Cache-aside Redis in front; then read replicas |
| The single sequence | Thousands of creates per second, or multiple regions | Range allocation, as above |
| Storage on one machine | Tens of terabytes | A partitioned key-value store, partitioned by code with consistent hashing |
| A hot link | One key over a cache node's limit | Local in-process cache with a short TTL |
| Click counting on the request path | Writes for every redirect | Async events to Kafka, aggregated by a stream job |
| One region | Users far away; a region outage | Active-active redirects in two or more regions. Each region has a full replica of the links table and its own ID blocks from disjoint ranges, so codes never clash |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Range-allocated counter, scrambled | Hashing the URL | No collision handling, and every create gets its own code and stats |
| Key-value store keyed by code | Sharded relational database | Single-key access, huge size, conditional writes built in |
| 302 redirects | 301 | Keeps analytics, expiry and takedowns working |
| Cache-aside with a 24-hour TTL | Write-through on create | Most new links are clicked soon, but filling on first read keeps never-clicked links out of the cache |
| Async click events | Counting in the database on each redirect | Keeps redirects fast; counts may lag by seconds, which is fine |
| Bloom filter of codes | Negative caching only | Blocks scans of random codes before they touch the cache |
| Separate redirect and link services | One service | Different scale and availability targets; a creation bug cannot take down redirects |

## 9. Senior signals

What a 5 to 6 year candidate shows that a junior one usually does not:

- Separates the read and write paths early, with different availability targets, and says why.
- Picks a code generation scheme from trade-offs (collisions, coordination, guessability, length), and explains what happens when the coordinator is down.
- Uses numbers to justify each choice: 7 characters from the key space, the cache size from the hot set, and the database read load from the hit ratio.
- Raises 301 versus 302 unprompted and ties it to analytics and takedowns.
- Makes creation idempotent and uses a conditional put for custom aliases instead of "check, then insert".
- Mentions abuse: scanning, spam, malicious destinations.
- Keeps analytics off the critical path and accepts eventual consistency for counts.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, scale, read to write ratio, expiry, custom aliases, analytics, and what is out of scope |
| 5 to 10 | Estimate QPS, storage, key space and cache size. Conclude: read-heavy key lookup |
| 10 to 15 | API and data model. Justify the key-value store |
| 15 to 25 | High-level diagram. Walk through the write path, then the read path, including failure paths |
| 25 to 38 | Deep dives: code generation, then caching and 301 versus 302, then hot links or analytics, whichever the interviewer leans into |
| 38 to 43 | Scaling to 100x and multi-region; what breaks first |
| 43 to 45 | Summarise trade-offs and what you would build next |

**Common mistakes**

- Spending 15 minutes on the hash function while never discussing the read path, which carries 99% of the traffic.
- Using MD5 of the URL without handling collisions.
- A global auto-increment counter with no plan for its single point of failure.
- Choosing 301 without noticing that it breaks analytics.
- Writing click counts to the main database on every redirect.

## 11. Self-scoring rubric

Score yourself 0 to 2 on each line after a mock interview. 14 or more out of 18 is a strong hire signal at this level.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Jumped straight to boxes | Listed features | Features, non-functional targets and explicit out-of-scope items |
| Estimation | None | Numbers with no conclusions | Numbers that drive decisions: key length, cache size, read load |
| API | Missing | Endpoints listed | Status codes, idempotency, rate limits |
| Data model and storage | "Use a database" | Schema given | Schema plus a justified store choice and access pattern |
| Code generation | One approach, no trade-offs | Two approaches compared | Chosen scheme with failure handling and guessability addressed |
| Read path performance | No cache | Cache added | Cache sized, hit ratio reasoning, hot keys handled |
| Redirect semantics | Not mentioned | 301 or 302 picked | Choice tied to analytics, expiry and takedowns |
| Reliability and abuse | Not mentioned | One of: failure paths, abuse | Failure paths and abuse both covered |
| Communication | Interviewer had to drive | Mostly structured | Led the session and checked in at each phase |

## 12. Concepts used

- [Back-of-the-envelope estimation](../../concepts/01-foundations/estimation.md)
- [Caching patterns and invalidation](../../concepts/04-performance/caching.md)
- [Bloom filter](../../concepts/08-specialised/bloom-filter.md)
- Consistent hashing and sharding (Module 3)
- Idempotency (Module 5)
- Unique ID generation (see the Arch 25 problem "Unique ID generator")
- Rate limiting (see the Arch 25 problem "Rate limiter")

## References

- MDN, "Redirections in HTTP" (301, 302, 307, 308 semantics). https://developer.mozilla.org/en-US/docs/Web/HTTP/Redirections
- Amazon DynamoDB developer guide, "Condition expressions". https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/Expressions.ConditionExpressions.html
- Twitter Engineering, "Announcing Snowflake" (64-bit ID generation), 2010. https://blog.x.com/engineering/en_us/a/2010/announcing-snowflake
