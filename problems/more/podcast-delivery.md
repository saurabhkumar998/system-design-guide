# Design podcast delivery

> Tier: More problems · Difficulty: medium · Concepts: [CDN](../../concepts/04-performance/cdn.md), [message queues](../../concepts/05-async-events/message-queues.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [network protocols](../../concepts/01-foundations/network-protocols.md), [stream processing](../../concepts/05-async-events/stream-processing.md)

**In one line:** a podcast app and directory that discovers millions of shows from open RSS feeds, tells subscribers about new episodes within minutes, streams and downloads audio reliably, and counts listens.

<!-- anim: pod-poll -->

## 1. Clarify requirements

**Functional**

- Index shows from RSS feeds (any host); search and browse.
- Subscribe; new episodes appear and optionally auto-download.
- Stream with seeking; download for offline; sync playback position across devices.
- Download and listen analytics for creators.

**Non-functional**

- 4M feeds, 100M listeners, 1B episode downloads a month.
- New episodes visible within minutes for popular shows.
- Playback starts within 1 to 2 seconds; resumable downloads.
- Be polite to hosts: do not overload their servers.

**Out of scope:** hosting creators' audio (mention), ad sales.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Feed checks | 4M feeds every hour | About 1.1K requests per second |
| Feed bandwidth | Mostly 304 with conditional GET | Tiny; without it about 2.7 Gbit/s |
| Downloads | 1B a month × 50 MB | 50 PB a month, about 150 Gbit/s average, served by host CDNs |
| Position sync | 100M users × a few updates per session | Thousands of writes per second |

<!-- anim: est-calc -->

## 3. API design

```text
Crawler -> host: GET {feed_url} with If-None-Match / If-Modified-Since
Host -> us: WebSub ping to our hub callback
App API:
GET  /v1/search?q=
POST /v1/subscriptions {show_id}
GET  /v1/subscriptions/updates?since=     -> new episodes
PUT  /v1/episodes/{id}/position {seconds, device_id, at}
Audio: GET {enclosure_url} with Range headers (from host or our cache)
```

## 4. Data model

```mermaid
erDiagram
    SHOW {
        string show_id PK
        string feed_url
        string etag
        timestamp last_modified
        timestamp next_check
        float update_rate
    }
    EPISODE {
        string episode_id PK
        string show_id FK
        string guid
        string audio_url
        int duration_s
        timestamp published_at
    }
    SUBSCRIPTION {
        string user_id PK
        string show_id PK
    }
    PLAY_STATE {
        string user_id PK
        string episode_id PK
        int position_s
        timestamp updated_at
    }
    SHOW ||--o{ EPISODE : has
    SHOW ||--o{ SUBSCRIPTION : "followed by"
```

## 5. High-level design

```mermaid
flowchart TB
    HOST[Podcast hosts]:::edge -->|WebSub ping| HUB[Push receiver]:::svc
    SCH[Crawl scheduler<br/>adaptive per feed]:::svc --> FQ[[Fetch queue]]:::queue --> FE[Fetchers<br/>conditional GET, per-host limits]:::svc
    HUB --> FQ
    FE --> HOST
    FE --> PARSE[Parser and differ]:::svc --> CAT[(Catalog)]:::db
    CAT --> SRCH[(Search index)]:::db
    PARSE --> EV[[New episode events]]:::queue --> NOTIF[Push to subscribers]:::svc --> APP[Apps]:::client
    APP --> API[App API]:::svc --> PS[(Play state)]:::db
    APP -->|range requests| AUD[Host CDN or our audio cache]:::edge
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: pod-flow -->

### Checking one feed

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant F as Fetcher
    participant H as Host
    participant P as Parser
    S->>F: feed 77 is due
    F->>H: GET feed with If-None-Match etag
    alt not changed
        H-->>F: 304
        F->>S: back off next check
    else changed
        H-->>F: 200 with feed
        F->>P: parse and diff by guid
        P->>S: new episode, check sooner
    end
```

1. A scheduler decides when to check each feed, based on how often it changes and how many subscribers it has; push pings trigger immediate checks.
2. Fetchers use conditional requests and per-host rate limits.
3. The parser diffs episodes by guid, updates the catalog and search, and emits new-episode events.
4. Subscribers get a push; apps download in the background, using range requests to resume.
5. Playback position syncs with last-writer-wins by timestamp.
6. Failure path: broken or slow feeds back off exponentially; a host outage only delays that show.

## 6. Deep dives

### Deep dive 1: adaptive crawling

- Estimate each feed's update rate; check popular, frequently updated feeds every few minutes and dead feeds weekly.
- Honour ETag and Last-Modified; respect per-host limits.
- Prefer push (WebSub or podping-style notifications) when available.

<!-- anim: wc-frontier -->

### Deep dive 2: audio delivery

- Audio usually stays on the host's CDN; apps download directly.
- Range requests allow seek and resume; downloads happen on Wi-Fi by default.
- Some platforms cache audio themselves for reliability, or insert ads dynamically per listener (which makes files unique per request).

### Deep dive 3: analytics

- Downloads are counted from server logs with filtering (bots, duplicate range requests from one listener within 24 hours).
- Listens come from app play events; aggregate in a stream and store per episode per day.

<!-- anim: stream-windows -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Cron polling all feeds]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      S2[Adaptive scheduler]:::svc --> Q2[[Fetch queue]]:::queue --> F2[Fetchers with host limits]:::svc
      P2[Push receiver]:::svc --> Q2
      F2 --> C2[(Catalog and search)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Feed bandwidth | Full downloads | Conditional GET |
| Freshness | Fixed slow polling | Adaptive schedule, push |
| Hosts overloaded | Many feeds on one host | Per-host limits |
| Messy feeds | Invalid XML | Lenient parsing, guid-based diff |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Adaptive polling + push | Fixed interval | Fresh where it matters, polite elsewhere |
| Audio from host CDN | Re-host all audio | Cost; optional caching |
| Last-writer-wins positions | Merging | Simple, good enough |

## 9. Senior signals

- Uses conditional GET and adaptive schedules with numbers.
- Respects hosts with per-host limits.
- Uses range requests for audio.
- Knows download counting rules.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scope |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Crawling |
| 25 to 35 | Notification and delivery |
| 35 to 45 | Analytics, scaling, trade-offs |

**Common mistakes:** polling every feed every few minutes with full downloads; ignoring guids; downloading audio through app servers.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Play podcasts | Plus subscribe | Plus discovery, sync, analytics |
| Crawling | Cron | Queue | Adaptive, conditional, push, host limits |
| Parsing | Ignored | Parse | Lenient, guid diff |
| Notify | Polling apps | Push | Push plus background download |
| Delivery | App servers | CDN | Range requests, resume |
| Analytics | None | Logs | Filtered downloads plus listens |
| Scale | Ignored | More workers | Scheduler and fetcher fleet |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)

## References

- W3C, "WebSub". https://www.w3.org/TR/websub/
- MDN, "HTTP range requests". https://developer.mozilla.org/en-US/docs/Web/HTTP/Range_requests
