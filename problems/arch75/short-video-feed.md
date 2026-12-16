# Design a short video feed

> Tier: Arch 75 · Difficulty: hard · Concepts: [CDN](../../concepts/04-performance/cdn.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [vectors and ANN](../../concepts/08-specialised/vectors-ann.md), [caching](../../concepts/04-performance/caching.md), [storage types](../../concepts/07-storage/storage-types.md)

**In one line:** a full-screen, swipe-to-next video feed where every swipe starts playing instantly and the next video is chosen by a recommendation system that learns from what you watched seconds ago.

<!-- anim: sv-prefetch -->

## 1. Clarify requirements

**Functional**

- Upload short videos (up to 60 s) with captions, sounds and effects.
- A "For you" feed of recommended videos and a "Following" feed.
- Swipe to the next video with no visible loading; like, comment, share, follow.
- Creators see view counts and basic analytics.

**Non-functional**

- 500M daily users; each watches about 100 videos a day.
- Video start time under 200 ms after a swipe; no stalls.
- Recommendations react within minutes to new interests.
- New uploads processed and eligible for the feed within a few minutes.
- Bandwidth cost is the largest bill: avoid downloading what isn't watched.

**Out of scope:** live streaming (see [live streaming](live-streaming.md)), ads, the full ML training stack (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Video views | 500M × 100 | 50B views a day, about 600K per second |
| Feed requests | 10 videos per request | 60K feed requests per second |
| Uploads | 50M a day | About 600 per second, each transcoded into several bitrates |
| Egress | 50B views × average 3 MB watched | 150 PB a day, almost all from the CDN |
| Storage | 50M uploads × 4 renditions × 5 MB | 1 PB a day of new video |
| Interaction events | Several per view | Hundreds of billions per day into the event pipeline |

<!-- anim: vs-abr -->

## 3. API design

```text
GET  /feed/foryou?cursor=...&n=10             -> [{video_id, author, caption, sound, stats, manifest_url, cover_url}]
GET  /feed/following?cursor=...
POST /uploads                                  -> {upload_url}  (resumable)
POST /videos                                   {upload_id, caption, sound_id, visibility}   -> {video_id, status: processing}
POST /events                                   [{video_id, type: impression | play | watch_progress | skip | like, ms, ts}]   (batched)
```

## 4. Data model

```mermaid
erDiagram
    VIDEO {
        bigint video_id PK
        bigint author_id
        string caption
        bigint sound_id
        string renditions "240p to 1080p, codecs"
        string status
        string embedding "content vector"
    }
    VIDEO_STATS {
        bigint video_id PK
        bigint views
        float avg_watch_ratio
        int likes
        int shares
    }
    USER_PROFILE {
        bigint user_id PK
        string long_term_interests "embedding"
        string recent_interests "updated in seconds"
        string seen_filter "Bloom filter of watched ids"
    }
    INTERACTION {
        bigint user_id
        bigint video_id
        string type
        int watch_ms
        timestamp ts
    }
    VIDEO ||--|| VIDEO_STATS : has
    USER_PROFILE ||--o{ INTERACTION : produces
```

## 5. High-level design

```mermaid
flowchart TB
    APP[App: player, prefetch, event batching]:::client --> CDN[CDN: video segments, covers]:::cache
    APP --> FEED[Feed service]:::svc
    FEED --> CG[Candidate generation<br/>follows, trending, ANN on embeddings]:::svc
    CG --> VI[(Vector index of videos)]:::cache
    FEED --> RK[Ranking service<br/>predict watch time, likes]:::svc
    RK --> FS[(Online features<br/>user and video)]:::cache
    APP --> EV[[Interaction events]]:::queue
    EV --> SP[Stream jobs<br/>update features and stats]:::svc
    SP --> FS
    EV --> LK[(Data lake)]:::db
    LK --> TR[Model training]:::svc
    TR --> RK
    APP --> UP[Upload service]:::svc --> TX[Transcode and safety pipeline]:::svc --> OS[(Object storage)]:::db
    OS --> CDN
    TX --> VI
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: sv-flow -->

### Swipe to the next video

```mermaid
sequenceDiagram
    participant U as User
    participant P as Player
    participant C as CDN
    participant F as Feed service
    participant E as Events
    U->>P: swipe
    P->>P: next video already has first 2 s buffered
    P-->>U: plays instantly
    P->>C: continue fetching segments at chosen bitrate
    P->>C: prefetch start of the video after next
    P->>E: batched impression and watch events
    alt buffer of feed items below 5
        P->>F: fetch next 10 recommendations
    end
```

1. The app keeps a queue of upcoming video ids and a small buffer of each one's first seconds.
2. A swipe plays from the local buffer; the player then streams the rest with adaptive bitrate and starts prefetching further ahead.
3. When the queue runs low, the app asks the feed service for more; candidates are generated and ranked using the freshest features.
4. Events (impressions, watch time, skips, likes) flow back in batches and update online features within seconds.
5. Failure path: if the feed service is slow, the app keeps playing from its queue and a cached fallback list (trending in region); if the network is weak, the player drops to a lower bitrate rather than stalling.

## 6. Deep dives

### Deep dive 1: instant start

- Prefetch the first 1 to 2 seconds of the next 1 to 3 videos, sized to the network: aggressive on Wi-Fi, conservative on cellular.
- Short segments (about 1 s) and a low-bitrate first segment make startup fast; switch up once throughput is measured.
- Covers (first frames) load immediately so a stall shows an image, not black.
- Trade-off: every prefetched second of a skipped video is wasted bandwidth. With billions of skips a day, tuning prefetch depth is worth millions.

### Deep dive 2: recommendation pipeline

<!-- anim: ann-ivf -->

- **Candidate generation** pulls a few thousand videos from many sources: approximate nearest neighbours between the user's interest embedding and video embeddings, followed creators, trending, and fresh uploads that need exposure.
- **Ranking** scores each candidate with a model predicting watch time, completion, likes, shares, and negative feedback, combined into one value.
- **Re-ranking** enforces diversity, removes seen videos (a Bloom filter per user), and applies safety rules.
- **Freshness:** the user's recent-interest vector is updated by stream jobs within seconds, so the next request reflects the last few swipes.

### Deep dive 3: cold start and the upload pipeline

<!-- anim: vs-pipeline -->

- New videos are transcoded into several bitrates, checked for safety, and embedded (visual, audio, text) so they can be recommended before anyone has watched them.
- New videos get a small exploration budget: shown to a few hundred likely-interested users; if watch-through is strong, exposure grows in waves.
- New users get popular, diverse videos; their first few dozen swipes quickly shape their interest vector.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Server: latest videos list]:::svc --> O1[(Storage)]:::db
    end
    subgraph X100[100x]
      A2[App with prefetch]:::client --> C2[Multi-tier CDN]:::cache
      A2 --> F2[Feed service]:::svc --> R2[Candidate + ranking tiers]:::svc
      R2 --> FS2[(Online feature store)]:::cache
      A2 --> E2[[Event pipeline]]:::queue --> SJ2[Stream jobs]:::svc --> FS2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Egress cost | Billions of views | CDN, efficient codecs, prefetch tuning |
| Ranking latency | Thousands of candidates per request | Cheap first-pass model, heavy model on the top few hundred |
| Feature freshness | Batch-only features | Streaming feature updates |
| Long-tail storage | Millions of uploads a day | Tiered storage, fewer renditions for unpopular videos |
| Event volume | Hundreds of billions a day | Client batching, sampling of low-value events |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Prefetch next videos | Load on swipe | Instant start is the product |
| Multi-stage recommendation | One model over everything | Latency budget |
| Streaming feature updates | Daily batch | Interests shift within a session |
| Exploration for new uploads | Rank only by past engagement | Fresh content needs a chance |
| More renditions only for popular videos | All renditions for everything | Storage and transcode cost |

## 9. Senior signals

- Treats startup latency and prefetch waste as a quantified trade-off.
- Describes candidate generation, ranking and re-ranking with latency budgets.
- Uses real-time features from an event stream.
- Handles cold start for videos and users.
- Knows bandwidth is the main cost.
- Has fallbacks when the feed service is slow.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify feeds, start time, scale |
| 5 to 10 | Estimate views, egress, uploads |
| 10 to 15 | API and data model |
| 15 to 22 | Playback path: CDN, prefetch, ABR |
| 22 to 32 | Recommendation pipeline and features |
| 32 to 38 | Upload pipeline and cold start |
| 38 to 45 | Scaling and trade-offs |

**Common mistakes:** a chronological list of latest videos; loading each video only after the swipe; daily-batch recommendations; ignoring bandwidth cost.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show videos | Plus recommendations | Plus instant start, upload freshness, cost |
| Estimation | None | Views | Egress, uploads, events |
| Playback | Download file | CDN + ABR | Prefetch with waste trade-off, fast first segment |
| Recommendations | Popular list | One model | Candidates, ranking, re-ranking, diversity |
| Freshness | Batch | Hourly | Streaming features within seconds |
| Cold start | Ignored | Popular for new users | Exploration waves, content embeddings |
| Resilience | Ignored | Retries | Client queue, fallback lists, bitrate drops |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Vectors and approximate nearest neighbours](../../concepts/08-specialised/vectors-ann.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Storage types](../../concepts/07-storage/storage-types.md)

## References

- Liu et al., "Monolith: Real Time Recommendation System With Collisionless Embedding Table" (ByteDance). https://arxiv.org/abs/2209.07663
- Covington et al., "Deep Neural Networks for YouTube Recommendations". https://research.google/pubs/deep-neural-networks-for-youtube-recommendations/
- Apple Developer, "HTTP Live Streaming". https://developer.apple.com/streaming/
