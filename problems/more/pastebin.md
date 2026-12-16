# Design Pastebin

> Tier: More problems · Difficulty: easy · Concepts: [estimation](../../concepts/01-foundations/estimation.md), [storage types](../../concepts/07-storage/storage-types.md), [CDN](../../concepts/04-performance/cdn.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** a service where anyone can paste text, get a short link, and share it; pastes can expire, be unlisted or private, and popular ones are read millions of times.

<!-- anim: pb-store -->

## 1. Clarify requirements

**Functional**

- Create a paste (text up to 10 MB) with optional title, syntax language, expiry and visibility (public, unlisted, private).
- Read a paste by its short key; raw view and highlighted view.
- Pastes are immutable; delete by owner; optional custom alias for signed-in users.
- Expired pastes stop being readable and are eventually deleted.

**Non-functional**

- 1M new pastes a day, 100M reads a day (read heavy, 100:1).
- Read p99 under 100 ms; highly available reads.
- Keys unguessable for unlisted pastes.
- Durable until expiry.

**Out of scope:** full-text search across pastes, comments, abuse review tooling (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Writes | 1M a day | About 12 per second, 50 at peak |
| Reads | 100M a day | About 1,200 per second, 5K at peak, mostly CDN hits |
| Average size | Most a few KB, long tail to MB | About 10 KB average |
| Storage | 1M × 10 KB × 365 | About 3.6 TB a year before expiry |
| Keys | 62^8 | 218 trillion, collisions negligible |

<!-- anim: est-calc -->

## 3. API design

```text
POST   /api/pastes     {content, language?, expires_in?: 10m|1d|30d|never, visibility}  -> {key, url}
GET    /{key}          -> HTML view
GET    /raw/{key}      -> text/plain
DELETE /api/pastes/{key}   (owner only)
```

## 4. Data model

```mermaid
erDiagram
    PASTE {
        string paste_key PK "8 chars base62"
        string owner_id
        string visibility
        string language
        int size_bytes
        text content "inline if small"
        string content_ref "object key if large"
        timestamp created_at
        timestamp expires_at
    }
    USER {
        string user_id PK
        string email
    }
    USER ||--o{ PASTE : owns
```

## 5. High-level design

```mermaid
flowchart TB
    B[Browser or CLI]:::client --> CDN[CDN<br/>caches public and unlisted reads]:::edge
    CDN --> LB[Load balancer]:::edge --> API[Paste service]:::svc
    API --> RC[(Read cache)]:::cache
    API --> DB[(Metadata DB<br/>sharded by key)]:::db
    API --> OBJ[(Object storage<br/>large pastes)]:::db
    CL[Expiry cleaner]:::svc --> DB
    CL --> OBJ
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: pb-flow -->

### Reading a paste

```mermaid
sequenceDiagram
    participant B as Browser
    participant C as CDN
    participant S as Paste service
    participant D as Metadata DB
    participant O as Object storage
    B->>C: GET /aZ3kP9qT
    C->>S: miss
    S->>D: get by key
    D-->>S: row, expires_at, small content inline
    alt large paste
        S->>O: get content_ref
    end
    S-->>C: 200, cache until min of 1 day and expiry
    C-->>B: paste
```

1. On create, the service generates a random 8-character key, stores the row (content inline when small, otherwise in object storage) and returns the URL.
2. Reads go through the CDN; misses hit the service, which reads the row and, for large pastes, the object.
3. Responses carry cache lifetimes no longer than the paste's expiry.
4. Expired pastes are rejected on read immediately (the service checks `expires_at`) and removed later by a background cleaner.
5. Failure path: if the DB shard is down, cached pastes keep being served; creates fail fast with a retry message.

## 6. Deep dives

### Deep dive 1: keys

- Random base62 keys: unguessable, no coordination; insert with "if not exists" and retry on a rare collision.
- Counter plus base62 is shorter but guessable, which leaks unlisted pastes. If used, encrypt or shuffle the counter.
- Custom aliases share the same key space; reserve words and validate characters.

<!-- anim: id-approaches -->

### Deep dive 2: storage and expiry

- Inline small content (most pastes) keeps reads to one lookup; large content goes to object storage, keeping the DB small.
- Expiry: check on read for correctness; delete lazily in the background. Partitioning rows by expiry day lets the cleaner drop whole partitions instead of deleting row by row.
- Object storage lifecycle rules can delete large blobs by prefix and date.
- Deduplicate identical content by hash if storage cost matters.

### Deep dive 3: caching and abuse

- Pastes are immutable, so caching is simple; only deletion needs a CDN purge.
- Viral pastes: the CDN absorbs them; request coalescing prevents a thundering herd on the origin.
- Abuse: rate limits per IP, size limits, scanning for leaked credentials and malware, and a report button; private pastes require auth and are never cached publicly.

<!-- anim: cdn-hit -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      B1[Users]:::client --> A1[App]:::svc --> D1[(One SQL DB)]:::db
    end
    subgraph X100[100x]
      B2[Users]:::client --> C2[CDN]:::edge --> A2[Stateless app fleet]:::svc
      A2 --> D2[(Sharded KV by key)]:::db
      A2 --> O2[(Object storage)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| DB size | Years of pastes | Expiry, large content to object storage |
| Hot pastes | Viral links | CDN, request coalescing |
| Deletes of expired rows | Millions a day | Partition by expiry date, drop partitions |
| Abuse | Spam and malware | Rate limits, scanning, reporting |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Random keys | Sequential ids | Unguessable unlisted pastes |
| Inline small, object store large | All in DB or all in object store | One hop for most, small DB |
| Immutable pastes | Editable | Perfect caching |
| Lazy deletion | Exact-time deletion | Cheap; reads still enforce expiry |

## 9. Senior signals

- Estimates and notices the read-heavy, long-tail size profile.
- Picks a key scheme with the privacy implication in mind.
- Separates metadata from large content.
- Handles expiry correctly on read and cheaply in storage.
- Uses immutability for caching and plans for abuse.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, sizes, visibility, expiry |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model |
| 15 to 25 | Write and read paths |
| 25 to 35 | Keys, storage, expiry |
| 35 to 45 | Caching, abuse, scaling, trade-offs |

**Common mistakes:** sequential keys for unlisted content; storing 10 MB blobs in the relational DB; deleting expired rows one by one with a full scan; forgetting cache lifetime must respect expiry.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Save text | Plus expiry | Plus visibility, sizes, read/write ratio |
| Estimation | None | Rough | Sizes, QPS, storage per year |
| Keys | Auto-increment | Random | Random with collision handling, privacy reasoning |
| Storage | One table | Blob store | Inline vs object split by size |
| Expiry | Ignored | Cron delete | Read-time check, partitioned cleanup |
| Caching | None | App cache | CDN with expiry-aware headers |
| Abuse and scale | Ignored | Rate limits | Scanning, coalescing, sharding |

## 12. Concepts used

- [Back-of-envelope estimation](../../concepts/01-foundations/estimation.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [CDN](../../concepts/04-performance/cdn.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- AWS, "Amazon S3 lifecycle configuration". https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lifecycle-mgmt.html
