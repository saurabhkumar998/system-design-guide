# Design a photo sharing feed

> Tier: More problems · Difficulty: medium · Concepts: [CDN](../../concepts/04-performance/cdn.md), [storage types](../../concepts/07-storage/storage-types.md), [message queues](../../concepts/05-async-events/message-queues.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** an Instagram-style app where people upload photos, followers see them in a ranked feed with likes and comments, and images load fast on any phone anywhere.

<!-- anim: ps-rank -->

## 1. Clarify requirements

**Functional**

- Upload photos (and carousels) with caption, tags, location.
- Follow users; home feed of followed accounts' posts, ranked.
- Like, comment, save; profile grid of a user's posts.
- Notifications for likes, comments, follows.

**Non-functional**

- 500M daily users; 100M photos uploaded a day; feed loads 1B a day.
- Feed first page under 500 ms; images appear quickly on slow networks.
- Uploads must not be lost; media durable forever (until deleted).
- Read-heavy for media: billions of image views a day.

**Out of scope:** video reels (see [short video feed](../arch75/short-video-feed.md)), direct messages, ads.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Uploads | 100M a day | About 1.2K per second, 4K at peak |
| Original size | 3 MB | 300 TB a day of originals |
| Variants | 5 sizes in modern formats, about 1 MB total | 100 TB a day |
| Image views | 500M users × 100 images a day | 50B a day, about 600K per second, almost all from CDN |
| Feed requests | 1B a day | About 12K per second, 40K at peak |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/media/uploads      {content_type, size}  -> {upload_id, upload_url (pre-signed, resumable)}
POST /v1/posts              {upload_ids: [...], caption, location?}  -> {post_id, status: processing|ready}
GET  /v1/feed?cursor=        -> [{post_id, author, media: [{url_template, width, height, blurhash}], like_count, ...}]
POST /v1/posts/{id}/likes    (idempotent)
POST /v1/posts/{id}/comments {text}
GET  /v1/users/{id}/posts?cursor=
```

## 4. Data model

```mermaid
erDiagram
    POST {
        bigint post_id PK
        bigint author_id
        string caption
        string media_ids
        string status
        timestamp created_at
    }
    MEDIA {
        string media_id PK
        string original_key
        string variants "sizes and formats"
        string placeholder "tiny blur preview"
    }
    LIKE {
        bigint post_id PK
        bigint user_id PK
        timestamp at
    }
    COMMENT {
        bigint comment_id PK
        bigint post_id FK
        bigint author_id
        text body
    }
    FEED_CANDIDATES {
        bigint user_id PK
        string post_ids "recent posts from followed accounts"
    }
    POST ||--o{ MEDIA : contains
    POST ||--o{ LIKE : receives
    POST ||--o{ COMMENT : has
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Mobile app]:::client --> API[API gateway]:::edge
    APP -->|resumable upload| OBJ[(Object storage<br/>originals)]:::db
    OBJ --> MP[[Media queue]]:::queue --> PROC[Media processing<br/>resize, encode, scan]:::svc --> VAR[(Variants)]:::db --> CDN[CDN]:::edge --> APP
    API --> POSTS[Post service]:::svc --> PDB[(Posts DB<br/>sharded by author)]:::db
    POSTS --> EV[[Post events]]:::queue --> FAN[Feed fan-out]:::svc --> FC[(Feed candidates cache)]:::cache
    API --> FEED[Feed service<br/>candidates and ranking]:::svc --> FC
    FEED --> RANK[Ranking models]:::svc
    API --> ENG[Likes and comments]:::svc --> EDB[(Engagement store and counters)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ps-flow -->

### Loading the feed

```mermaid
sequenceDiagram
    participant A as App
    participant F as Feed service
    participant C as Candidates cache
    participant R as Ranker
    participant N as CDN
    A->>F: GET feed
    F->>C: recent posts from followed accounts
    F->>F: add a few recommended posts
    F->>R: score about 500 candidates for this user
    R-->>F: ordered list
    F-->>A: first 10 posts with media URLs and placeholders
    A->>N: images sized for the screen
```

1. The app uploads the photo straight to object storage with a pre-signed, resumable URL, then creates the post.
2. A processing pipeline makes resized, re-encoded variants and a tiny placeholder, scans for abuse, and marks the media ready.
3. Post events fan out post ids to active followers' candidate lists (celebrity posts are pulled at read time).
4. The feed service gathers candidates, ranks them with a model, removes already-seen posts and returns a page with media URLs.
5. The app shows the placeholder instantly and loads the right image size from the CDN.
6. Failure path: if processing is slow, the post stays in "processing" for the author and is not shown to others yet; if ranking is down, the feed falls back to recency order.

## 6. Deep dives

### Deep dive 1: media pipeline and delivery

- Uploads bypass app servers; resumable chunks for mobile.
- Variants by width and format (modern formats for supported clients), stored immutably; URLs include size so the CDN caches each.
- Placeholders (a tiny blurred preview embedded in the feed response) make the feed feel instant.
- Storage tiering for originals that are rarely read; deduplicate identical uploads.

<!-- anim: ip-variants -->

### Deep dive 2: feed ranking

- Candidates: posts from followed accounts in the last few days, plus some recommended posts.
- Ranking predicts probabilities of actions (like, comment, save, share, time spent) and combines them.
- Rules on top: diversity (not five posts from one account in a row), freshness, already-seen filtering.
- Cache the ranked list per user for a short time so paging is consistent.

### Deep dive 3: likes, comments and counts

- Like rows keyed by (post, user) make likes idempotent; counts are derived counters updated asynchronously and cached.
- Hot posts: shard counters or aggregate in memory before writing.
- Comments are paginated per post, ranked for very popular posts.
- Notifications are aggregated ("Asha and 52 others liked your photo").

<!-- anim: cache-stampede -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Server stores images on disk]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      A2[Apps]:::client --> O2[(Object storage)]:::db --> P2[Processing fleet]:::svc --> C2[CDN]:::edge
      A2 --> F2[Feed service + ranking]:::svc --> K2[(Candidate caches)]:::cache
      A2 --> E2[Engagement with sharded counters]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Upload bandwidth through servers | Many large photos | Direct-to-storage pre-signed uploads |
| Image delivery | Billions of views | CDN, right-sized variants, modern formats |
| Feed latency | Ranking many candidates | Candidate caches, cheap first-stage ranker |
| Hot posts | Viral photos | Sharded counters, cache |
| Storage cost | 300 TB a day | Tiering, dedup, compression |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pre-signed direct uploads | Upload through API | Bandwidth and resilience |
| Precomputed variants | Resize on the fly for every request | Predictable latency, at storage cost |
| Ranked feed | Chronological only | Engagement, though users may want a chronological option |
| Async counters | Exact counts on read | Speed at scale |

## 9. Senior signals

- Separates media path from metadata path.
- Designs variants, placeholders and CDN caching for mobile.
- Uses fan-out of candidates plus ranking with fallbacks.
- Handles hot posts and idempotent likes.
- Sizes storage and bandwidth.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features and scale |
| 5 to 10 | Estimate uploads, storage, views |
| 10 to 15 | API and data model |
| 15 to 25 | Upload and media pipeline |
| 25 to 35 | Feed candidates and ranking |
| 35 to 45 | Engagement, scaling, trade-offs |

**Common mistakes:** uploading through app servers; serving originals to phones; no placeholders; counting likes with a query on every view.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Share photos | Plus feed | Plus ranking, engagement, mobile performance |
| Estimation | None | Uploads | Storage, CDN views, feed QPS |
| Upload | Through server | Object storage | Pre-signed, resumable, async processing |
| Delivery | Originals | CDN | Variants, formats, placeholders |
| Feed | SQL query | Fan-out | Candidates, ranking, fallbacks |
| Engagement | Counter column | Like rows | Idempotent rows, sharded async counters |
| Scaling | Ignored | Replicas | Tiering, sharding, hot post handling |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Instagram Engineering, "Sharding & IDs at Instagram". https://instagram-engineering.com/sharding-ids-at-instagram-1cf5a71e5a5c
