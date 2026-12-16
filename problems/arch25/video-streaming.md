# Design a video streaming platform

> Tier: Arch 25 · Difficulty: medium · Concepts: [CDN](../../concepts/04-performance/cdn.md), [storage types](../../concepts/07-storage/storage-types.md), [message queues](../../concepts/05-async-events/message-queues.md), [caching](../../concepts/04-performance/caching.md), [estimation](../../concepts/01-foundations/estimation.md)

**In one line:** build YouTube or Netflix: creators upload videos, the platform transcodes them into many formats, and hundreds of millions of viewers stream them smoothly on any network, starting in under two seconds.

<!-- anim: vs-pipeline -->

## 1. Clarify requirements

**Functional**

- Upload videos (up to a few GB) with title and description; see processing status.
- Stream on web, mobile and TV with adaptive quality; seek; resume where you left off.
- Basic metadata: views, likes, video page. Search and recommendations are separate systems (mention them).

**Non-functional**

- Scale: 500 hours of video uploaded per minute; 1 billion hours watched per day.
- Playback starts in under 2 seconds; rebuffering under 1% of watch time.
- Uploads are never lost; processing can take minutes.
- Cost is a first-class requirement: bandwidth and storage dominate the bill.

**Out of scope:** live streaming (mention the differences), DRM details, ads, comments.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Upload volume | 500 h per minute × 60 × 24 | 720k hours per day |
| Stored per hour of video | Original 5 GB + renditions 5 GB | About 10 GB |
| New storage | 720k × 10 GB | About 7 PB per day |
| Watch bandwidth | 1B h ÷ 24 h × 5 Mbit/s average | About 200 Tbit/s at average, more at peak |
| Transcode compute | 720k h × 6 renditions × 1 CPU-hour each | About 4M CPU-hours per day |

Bandwidth on that scale only works with CDNs, including servers placed inside internet providers' networks (Netflix Open Connect, Google Global Cache).

<!-- anim: vs-abr -->

## 3. API design

```text
POST /v1/uploads                    {filename, size, title}  -> {video_id, upload_url (resumable)}
PUT  {upload_url} chunks            (Content-Range, resumable)
POST /v1/uploads/{video_id}/complete
GET  /v1/videos/{id}                -> {title, status, duration, manifest_url (signed), thumbnails}
GET  {manifest_url}                 -> HLS master playlist / DASH MPD
GET  {segment_url}                  -> 2 to 6 s media segment (from CDN)
POST /v1/videos/{id}/progress       {position_s}   (watch history, resume)
```

Playback is plain HTTP GETs of small files, which is what makes CDNs and caching work so well.

## 4. Data model

```mermaid
erDiagram
    VIDEO {
        bigint video_id PK
        bigint owner_id
        string title
        string status "uploading, processing, ready, failed"
        int duration_s
        string raw_object_key
        timestamp created_at
    }
    RENDITION {
        bigint video_id PK
        string profile PK "1080p h264, 720p av1, …"
        int bitrate_kbps
        string manifest_key
        int segment_count
    }
    TRANSCODE_TASK {
        string task_id PK
        bigint video_id FK
        int chunk_no
        string profile
        string state
        int attempts
    }
    WATCH_PROGRESS {
        bigint user_id PK
        bigint video_id PK
        int position_s
        timestamp updated_at
    }
    VIDEO ||--o{ RENDITION : has
    VIDEO ||--o{ TRANSCODE_TASK : needs
```

Video bytes live in object storage (originals in a cheaper cold tier after processing); metadata in a sharded SQL or wide-column store; watch progress in a high-write key-value store.

## 5. High-level design

```mermaid
flowchart TB
    CR[Creators]:::client --> UP[Upload service<br/>signed resumable URLs]:::svc
    UP --> RAW[(Raw object storage)]:::db
    UP --> MD[(Video metadata)]:::db
    RAW --> Q[[Transcode job queue<br/>chunk x profile tasks]]:::queue
    Q --> TW[Transcode workers<br/>spot and GPU fleets]:::svc
    TW --> ENC[(Encoded segments + manifests)]:::db
    TW --> MD
    ENC --> SH[Origin shield]:::cache
    SH --> CDN[CDN and ISP-embedded caches]:::cache
    V[Viewers: adaptive players]:::client --> CDN
    V --> API[Playback API<br/>signed URLs, DRM licence]:::svc
    API --> MD
    V -.QoE beacons.-> AN[[Analytics stream]]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Playback start

```mermaid
sequenceDiagram
    participant P as Player
    participant A as Playback API
    participant C as CDN edge
    participant O as Origin shield
    P->>A: GET video 77
    A-->>P: signed manifest URL, start position
    P->>C: GET master manifest
    C-->>P: renditions list
    P->>C: GET first segments at a safe low bitrate
    alt edge miss
        C->>O: fetch segment
        O-->>C: segment
    end
    C-->>P: segments
    P->>P: measure throughput, step up quality
```

1. Upload: the client uploads directly to object storage in resumable chunks, then marks the upload complete.
2. Processing: the video is split into chunks; a job graph transcodes every chunk into every profile in parallel, then packages segments and manifests, thumbnails and captions; status becomes "ready".
3. Playback: the API returns a signed manifest URL; the player fetches segments from the nearest CDN edge and adapts bitrate as it goes.
4. Popular content is pushed to edges ahead of demand (overnight fill); the long tail is pulled through an origin shield on first request.
5. Failure path: a failed transcode task is retried on another worker; a CDN edge failure moves players to another edge (they just re-request the next segment); a failed upload resumes from the last acknowledged chunk.

## 6. Deep dives

### Deep dive 1: the transcoding pipeline

- Split at keyframes into chunks; encode chunks independently so a 2-hour film finishes in minutes and a failed chunk retries alone.
- The bitrate ladder: a set of resolutions and bitrates; per-title (or per-shot) encoding picks the ladder by content complexity, saving 20 to 50% bandwidth for simple content.
- Codecs: H.264 for compatibility, VP9 or AV1 for bandwidth savings on supported devices; encode expensive codecs only for popular videos.
- Run on spot or preemptible machines: tasks are idempotent and short, so losing a machine costs little.

<!-- anim: mq-ack -->

### Deep dive 2: delivery and the CDN

<!-- anim: cdn-hit -->

- Segments are immutable, so they cache forever; manifests are small.
- Popularity is extremely skewed: a small set of titles gives most views, so edge caches have very high hit ratios; the long tail is served from regional caches or origin.
- ISP-embedded caches cut transit cost and latency; they are filled off-peak with predicted popular titles.
- Signed URLs with expiry stop hotlinking; DRM licences are issued by the playback API for premium content.

### Deep dive 3: adaptive bitrate and quality of experience

- HLS and DASH split video into 2 to 6 second segments at every rendition; the player picks the rendition per segment based on measured throughput and buffer level.
- Start low for a fast first frame, then step up; drop quality before the buffer empties.
- Players send quality beacons (startup time, rebuffers, bitrate) that feed dashboards and CDN steering decisions.
- Live streaming differs: segments are produced in real time, latency matters (low-latency HLS, chunked transfer), and there's no time to pre-position content.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Upload]:::client --> S1[ffmpeg on one server]:::svc --> O1[(Object storage + one CDN)]:::db
    end
    subgraph X100[100x]
      U2[Resumable uploads]:::client --> T2[Chunked transcode DAG on spot fleet]:::svc --> O2[(Tiered storage)]:::db
      O2 --> C2[Multi-CDN + ISP caches, pre-positioned]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Bandwidth cost | Hundreds of Tbit/s | CDNs, ISP caches, better codecs, per-title encoding |
| Transcode backlog | Upload spikes | Chunk parallelism, autoscaled spot fleets, priority for popular creators |
| Storage growth | PB per day | Cold tiers for originals and long-tail renditions |
| Viral video | Sudden millions of viewers | Pre-warm edges, request coalescing at shields |
| Metadata hot rows | View counters on viral videos | Sharded counters, batch aggregation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pre-transcode all renditions | Transcode on demand | Playback must start instantly; compute is cheaper than latency |
| Segmented HTTP streaming | Custom streaming protocol | Works with every CDN and cache |
| Chunked parallel encoding | Encode whole file on one machine | Minutes instead of hours; fine-grained retries |
| Expensive codecs only for popular videos | AV1 for everything | Compute cost only where bandwidth savings pay back |
| Client-driven bitrate | Server-driven | The client sees its own network best |

## 9. Senior signals

- Estimates bandwidth and storage and shows they dominate cost.
- Separates upload and processing from playback, with very different scaling needs.
- Explains chunked transcoding and the bitrate ladder.
- Explains adaptive bitrate and why segments make CDNs effective.
- Brings up pre-positioning, ISP caches and quality-of-experience metrics.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify upload and playback scope, scale, latency |
| 5 to 10 | Estimate storage, bandwidth, compute |
| 10 to 15 | APIs and data model |
| 15 to 25 | Upload and transcoding pipeline |
| 25 to 35 | Delivery: manifests, segments, CDN, ABR |
| 35 to 42 | Cost, popularity skew, viral videos |
| 42 to 45 | Live streaming differences, trade-offs |

**Common mistakes:** streaming from your own servers; transcoding on the fly per viewer; one big file instead of segments; ignoring cost.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Upload and play | Plus quality levels | Plus latency, rebuffering, cost |
| Estimation | None | Storage | Storage, bandwidth, compute |
| Upload | Through app servers | Direct to storage | Resumable, signed, status tracking |
| Transcoding | One job | Queue of jobs | Chunked DAG, ladder, codecs, spot |
| Delivery | Origin servers | CDN | Shield, pre-positioning, ISP caches |
| Playback | Download file | Streaming | HLS/DASH segments, ABR logic, QoE |
| Scaling and cost | Ignored | Named | Concrete levers per cost driver |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Estimation](../../concepts/01-foundations/estimation.md)

## References

- Netflix Technology Blog, "Per-Title Encode Optimization", 2015. https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2
- Netflix, "Open Connect overview". https://openconnect.netflix.com/en/
- Apple, "HTTP Live Streaming (HLS)", RFC 8216. https://datatracker.ietf.org/doc/html/rfc8216
- Huang et al., "A Buffer-Based Approach to Rate Adaptation", SIGCOMM 2014. https://dl.acm.org/doi/10.1145/2619239.2626296
