# Design Stories (24-hour posts)

> Tier: More problems · Difficulty: medium · Concepts: [CDN](../../concepts/04-performance/cdn.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [caching](../../concepts/04-performance/caching.md), [message queues](../../concepts/05-async-events/message-queues.md), [storage types](../../concepts/07-storage/storage-types.md)

**In one line:** let people post photos and short videos that their followers can tap through for 24 hours, shown in a tray ordered by who matters most, with "seen" state and viewer lists, then vanish.

<!-- anim: st-life -->

## 1. Clarify requirements

**Functional**

- Post a story (photo or video up to 60 seconds) with stickers and text; visible to followers (or close friends) for 24 hours.
- Tray of people with active stories, unseen first; tap through stories in order; auto-advance.
- Seen state per viewer; the author sees the list of viewers.
- Reply to a story (goes to direct messages); archive for the owner after expiry.

**Non-functional**

- 500M daily story viewers; 1B stories posted a day.
- Tray loads under 300 ms; next story plays instantly (prefetch).
- Expiry on time; expired stories not served anywhere, including caches.
- Seen-state writes are huge in volume and only needed for 24 to 48 hours.

**Out of scope:** stickers and filters rendering, ads between stories.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Stories | 1B a day × 2 MB | 2 PB a day of media (most expires) |
| Story views | 500M viewers × 50 stories | 25B views a day, about 300K per second |
| Seen writes | 25B a day | Batched from clients; TTL storage |
| Tray loads | 500M × 10 a day | About 60K per second |
| Active stories at any moment | 1B a day × 1 day | About 1B live stories |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/stories           {media_upload_id, audience: followers|close_friends, overlays}  -> {story_id, expires_at}
GET  /v1/stories/tray      -> [{author, has_unseen, story_ids, first_media_urls}]
GET  /v1/users/{id}/stories -> active stories in order with media URLs
POST /v1/stories/seen      {story_ids: [...]}            (batched)
GET  /v1/stories/{id}/viewers?cursor=                    (author only)
POST /v1/stories/{id}/reply {text}
```

## 4. Data model

```mermaid
erDiagram
    STORY {
        bigint story_id PK
        bigint author_id
        string media_ref
        string audience
        timestamp created_at
        timestamp expires_at
    }
    ACTIVE_BY_AUTHOR {
        bigint author_id PK
        string story_ids "TTL 24 h each"
    }
    SEEN {
        bigint viewer_id PK
        string seen_story_ids "TTL 48 h"
    }
    VIEWERS {
        bigint story_id PK
        bigint viewer_id PK
        timestamp at
    }
    ARCHIVE {
        bigint author_id PK
        bigint story_id PK
        string media_ref
    }
    STORY ||--o{ VIEWERS : "seen by"
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Apps]:::client --> API[Stories API]:::svc
    APP -->|upload| OBJ[(Object storage<br/>lifecycle rules)]:::db
    OBJ --> PROC[Media processing]:::svc --> CDN[CDN, short max-age]:::edge --> APP
    API --> SDB[(Stories DB<br/>TTL rows)]:::db
    API --> ACT[(Active stories index<br/>author to ids, TTL)]:::cache
    API --> TRAY[Tray service]:::svc
    TRAY --> ACT
    TRAY --> SEEN[(Seen sets per viewer, TTL)]:::cache
    TRAY --> AFF[(Closeness scores)]:::cache
    APP -->|batched seen| SQ[[Seen events]]:::queue --> SW[Seen writers]:::svc
    SW --> SEEN
    SW --> VW[(Viewer lists per story)]:::db
    EXP[Expiry and archive job]:::svc --> SDB
    EXP --> OBJ
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: st-flow -->

### Watching stories

```mermaid
sequenceDiagram
    participant A as App
    participant T as Tray service
    participant N as CDN
    participant Q as Seen events
    A->>T: GET tray
    T-->>A: authors ordered, first media URLs
    A->>N: prefetch first story of top 3 authors
    A->>A: play, auto-advance, prefetch next
    A->>Q: seen story ids, batched every few seconds
    Q-)T: update seen sets and viewer lists
```

1. Posting uploads media, processes it (sizes, short video encodes), writes a story row with an expiry, and adds the id to the author's active-stories index with a 24-hour TTL.
2. The tray is built on read: for the accounts you follow, find who has active stories (pull works because the active set is small and short-lived), check your seen set, rank by closeness, and return authors with the first media URLs.
3. The app prefetches the next stories so taps feel instant.
4. Seen events are batched from the app and written asynchronously to the viewer's seen set and the story's viewer list.
5. At expiry, stories disappear from the index automatically (TTL); a job moves media to the owner's private archive or deletes it, and CDN cache lifetimes never exceed the remaining story life.
6. Failure path: if the seen pipeline lags, the tray may show a story as unseen for a moment; if the tray ranking service fails, return authors by recency.

## 6. Deep dives

### Deep dive 1: pull for the tray

- Fan-out on write would push 1B stories a day to hundreds of followers each; but stories expire and most are never opened by most followers.
- Pull at read: for each followed account, check the active index (a multi-get on a sharded in-memory store), which is cheap when batched.
- Cache the tray per user for a minute.
- Celebrities' active stories are hot keys: replicate them in the cache.

### Deep dive 2: seen state and viewer lists

- Seen state is per viewer, small, and only useful while stories live: store as a set of recent story ids with TTL.
- Viewer lists per story can be huge for celebrities; store paginated, and show counts plus the first pages.
- Batching seen events on the client cuts requests by 10x or more.
- Use idempotent writes: the same seen event twice changes nothing.

### Deep dive 3: expiry everywhere

- TTLs on index entries, seen sets and story rows; lifecycle rules on media.
- CDN: cache lifetime set to the remaining time, plus signed URLs that expire, so expired media cannot be fetched from old links.
- Archive is a separate private store with its own access rules.
- Privacy changes (blocking someone) must hide stories immediately: check audience at tray build and media URL signing.

<!-- anim: cdn-purge -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[Apps]:::client --> S1[Server with SQL query for active stories]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      A2[Apps with prefetch and batching]:::client --> T2[Tray service]:::svc --> I2[(Sharded active index with TTL)]:::cache
      T2 --> S2[(Seen sets with TTL)]:::cache
      A2 --> C2[CDN with signed short-lived URLs]:::edge
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Seen writes | 25B a day | Client batching, TTL sets, async writers |
| Tray latency | Following thousands | Batched multi-get, tray cache |
| Hot celebrity stories | Millions of viewers | CDN, replicated hot keys |
| Media cost | 2 PB a day | Lifecycle deletion, archive only on request |
| Expired content leaks | Cached URLs | Signed URLs and capped max-age |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pull-based tray | Fan-out on write | Short-lived content, low open rates |
| TTL everywhere | Cleanup jobs only | Automatic and cheap expiry |
| Batched seen events | One request per view | Load and battery |
| Signed expiring URLs | Plain CDN URLs | Expiry and privacy enforcement |

## 9. Senior signals

- Chooses pull for the tray with reasoning about expiry and open rates.
- Treats seen state as high-volume, short-lived data with TTLs.
- Enforces expiry and privacy across caches and CDN.
- Prefetches for instant playback.
- Handles celebrity hot keys and viewer lists.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, audience, expiry |
| 5 to 10 | Estimate views and seen writes |
| 10 to 15 | API and data model |
| 15 to 25 | Posting and tray read path |
| 25 to 35 | Seen state and viewer lists |
| 35 to 45 | Expiry, privacy, scaling, trade-offs |

**Common mistakes:** fan-out on write for ephemeral content; a durable row per view forever; forgetting CDN expiry; no prefetching.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Post stories | Plus tray | Plus seen, viewers, expiry, privacy |
| Estimation | None | Posts | Views and seen writes |
| Tray | SQL query | Cache | Pull with batched multi-get, ranking, cache |
| Seen state | Ignored | DB rows | TTL sets, batching, idempotency |
| Media | Server storage | CDN | Prefetch, lifecycle, signed URLs |
| Expiry | Cron delete | TTL | TTL everywhere including CDN and archive |
| Scaling | Ignored | More servers | Hot keys, sharding, async writers |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Storage types](../../concepts/07-storage/storage-types.md)

## References

- Redis documentation, "EXPIRE". https://redis.io/docs/latest/commands/expire/
- AWS, "Sharing objects with presigned URLs" (Amazon S3). https://docs.aws.amazon.com/AmazonS3/latest/userguide/ShareObjectPreSignedURL.html
