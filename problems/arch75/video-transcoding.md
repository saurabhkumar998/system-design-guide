# Design a video transcoding pipeline

> Tier: Arch 75 · Difficulty: medium to hard · Concepts: [message queues](../../concepts/05-async-events/message-queues.md), [storage types](../../concepts/07-storage/storage-types.md), [idempotency](../../concepts/05-async-events/idempotency.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md), [CDN](../../concepts/04-performance/cdn.md)

**In one line:** turn every uploaded video, from phone clips to 4K films, into a ladder of streamable renditions quickly and cheaply, by splitting the work into thousands of small parallel tasks.

<!-- anim: vt-chunks -->

## 1. Clarify requirements

**Functional**

- Accept uploaded videos in many containers and codecs (MP4, MOV, MKV; H.264, HEVC, ProRes).
- Produce an adaptive bitrate ladder (for example 240p to 2160p) in one or more codecs (H.264, VP9, AV1), plus audio renditions.
- Package for streaming (HLS and DASH), generate thumbnails, previews and captions tracks.
- Report progress; publish when ready; allow re-encoding the whole library with new settings.

**Non-functional**

- 500K uploads a day, average 8 minutes; peak 3x.
- A typical video is watchable (at least low renditions) within a few minutes of upload.
- Cost efficiency: compute is the main expense; use cheap interruptible machines where possible.
- No lost uploads; any task can fail and be retried.
- Quality: consistent visual quality across renditions; no audio drift.

**Out of scope:** live video (see [live streaming](live-streaming.md)), the player.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Input | 500K videos × 8 min | 4M minutes of video a day |
| Renditions | 6 video + 2 audio | About 30M rendition-minutes a day |
| Encode speed | About 1 minute of CPU per minute of HD per rendition (higher for 4K and AV1) | Roughly 40M CPU-minutes a day: about 30K cores busy all day |
| Peak | 3x average | Elastic capacity to about 90K cores |
| Storage | Renditions about 1.5x the original size in total | Petabytes a month |
| Tasks | 10 s chunks: 48 per 8-minute video × 8 renditions | About 20M tasks a day |

<!-- anim: est-calc -->

## 3. API design

```text
POST /uploads                            -> {upload_url (resumable)}
POST /jobs   {source_key, profile: "standard_abr", priority: normal | high, callback_url}   -> {job_id}
GET  /jobs/{id}                          -> {state, progress: {chunks_done, chunks_total}, outputs: [...]}
POST /jobs/{id}/cancel
Events: job.renditions_ready {job_id, renditions: ["240p", "480p"]}, job.completed, job.failed
```

## 4. Data model

```mermaid
erDiagram
    JOB {
        string job_id PK
        string source_key
        string profile
        string priority
        string state "probing, splitting, encoding, packaging, done, failed"
    }
    TASK {
        string task_id PK
        string job_id FK
        string type "encode, stitch, package, thumbnail"
        int chunk_index
        string rendition
        string depends_on
        string state
        int attempts
        timestamp lease_expires
    }
    OUTPUT {
        string job_id FK
        string rendition PK
        string manifest_key
        int bitrate
        float vmaf "quality score"
    }
    JOB ||--o{ TASK : contains
    JOB ||--o{ OUTPUT : produces
```

## 5. High-level design

```mermaid
flowchart TB
    UP[Uploader]:::client --> ST[(Object storage<br/>originals)]:::db
    ST --> API[Job API]:::svc
    API --> SC[DAG scheduler<br/>task state, leases, priorities]:::svc
    SC --> Q[[Task queues by type and priority]]:::queue
    Q --> W1[Encode workers<br/>spot CPU or GPU]:::svc
    Q --> W2[Stitch, package, thumbnails]:::svc
    W1 --> TMP[(Chunk outputs)]:::db
    W2 --> OUT[(Rendition storage)]:::db
    OUT --> CDN[CDN]:::cache
    SC --> EV[[Job events]]:::queue
    EV --> APP[Video platform<br/>publish when ready]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: vt-flow -->

### A job's task graph

```mermaid
sequenceDiagram
    participant S as Scheduler
    participant P as Probe and split
    participant E as Encode workers
    participant J as Stitch
    participant K as Packager
    S->>P: probe source, find keyframes
    P-->>S: 48 chunks, audio track
    S->>E: 48 chunks x 6 renditions (288 tasks)
    E-->>S: chunk done (each task reports)
    S->>J: all 240p chunks done, stitch 240p
    J-->>S: 240p ready
    S->>K: package 240p and 480p first
    K-->>S: playable, emit renditions ready
    S->>K: package remaining renditions as they finish
```

1. The original is uploaded to object storage; a job is created with a profile (which ladder and codecs).
2. A probe reads the source; the splitter cuts it at keyframes into chunks (re-encoding the source to a mezzanine first if keyframes are sparse).
3. The scheduler expands a task graph: encode tasks per chunk per rendition, then stitch per rendition, then packaging, thumbnails and quality checks.
4. Workers pull tasks from queues, holding a lease; outputs go to deterministic keys.
5. Failure path: a lost worker's lease expires and the task is retried elsewhere; a task that fails repeatedly (corrupt input) fails the job with a clear error rather than looping forever.

## 6. Deep dives

### Deep dive 1: chunked parallel encoding

- Splitting at keyframes lets each chunk be encoded independently, turning a 1-hour encode into a few minutes of wall-clock time on many machines.
- Chunk length trades parallelism against overhead and quality: very short chunks add per-task startup cost and hurt rate control at boundaries; 10 to 30 seconds is typical.
- Encode low renditions first and publish early; high renditions and expensive codecs (AV1) follow. Popular videos can be re-encoded later with slower, better settings.
- Per-title (or per-shot) encoding chooses bitrates based on content complexity: a cartoon needs far fewer bits than a sports match at the same quality.

### Deep dive 2: scheduling, priorities and cheap compute

<!-- anim: wq-fair -->

- Separate queues by task type and priority: a creator's fresh upload beats a back-catalogue re-encode.
- Fair sharing between tenants or upload sources stops one bulk import from starving everyone.
- Spot or preemptible machines cut cost a lot; small, idempotent tasks make preemption cheap. Keep a smaller on-demand pool for high-priority work.
- Backpressure: if queues grow beyond capacity, slow bulk ingestion first, and autoscale on queue depth and age.

### Deep dive 3: correctness and quality

<!-- anim: idempotent-retry -->

- Idempotent outputs (key = job + chunk + rendition + settings hash) make retries and duplicate deliveries harmless.
- Validate every output: duration matches, audio and video stay in sync, no black frames at chunk joins.
- Measure quality automatically (VMAF or similar) and flag renditions below a threshold.
- Keep the original forever; renditions are derived and can always be regenerated with better encoders.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Upload]:::client --> E1[One server runs ffmpeg for the whole file]:::svc --> S1[(Disk)]:::db
    end
    subgraph X100[100x]
      U2[Uploads]:::client --> O2[(Object storage)]:::db --> D2[DAG scheduler]:::svc
      D2 --> Q2[[Priority queues]]:::queue --> W2[Autoscaled spot fleet]:::svc
      W2 --> R2[(Renditions)]:::db --> C2[CDN]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Whole-file encodes | Long videos | Chunk at keyframes, encode in parallel |
| Compute cost | Millions of minutes a day | Spot fleets, per-title encoding, encode expensive codecs only for popular videos |
| Upload spikes | Events, holidays | Priority queues, autoscaling on queue age |
| Scheduler state | Millions of tasks | Partition jobs across scheduler shards |
| Storage | Renditions for everything forever | Drop unused high renditions for long-tail videos |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Chunked parallel encoding | One encode per file | Minutes instead of hours |
| Publish low renditions first | Wait for everything | Faster availability |
| Spot machines | Only on-demand | Large cost savings; small tasks tolerate preemption |
| Per-title ladders | Fixed bitrate ladder | Same quality with fewer bits |
| Keep originals | Keep only renditions | Future re-encodes with better codecs |

## 9. Senior signals

- Splits at keyframes and explains why.
- Builds a task DAG with leases, retries and idempotent outputs.
- Uses priority and fairness across workloads.
- Brings in cost: spot capacity, per-title encoding, codec choices by popularity.
- Publishes progressively.
- Validates quality automatically.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify inputs, ladder, speed, cost |
| 5 to 10 | Estimate compute and storage |
| 10 to 15 | API and job model |
| 15 to 25 | Pipeline: probe, split, encode, stitch, package |
| 25 to 33 | Scheduling, priorities, spot capacity |
| 33 to 40 | Failures, idempotency, validation |
| 40 to 45 | Cost and trade-offs |

**Common mistakes:** encoding whole files on one machine; splitting at arbitrary times rather than keyframes; non-idempotent outputs; no priority between fresh uploads and backfills.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Convert video | Plus ladder | Plus packaging, speed target, cost |
| Estimation | None | Volume | CPU cores and task counts |
| Pipeline | Single encode | Queue of jobs | Task DAG with chunking and stitching |
| Parallelism | None | Per rendition | Per chunk per rendition, keyframe aligned |
| Reliability | Ignored | Retries | Leases, idempotent outputs, poison jobs |
| Scheduling | FIFO | Priorities | Priorities, fairness, autoscaling, spot |
| Quality and cost | Ignored | Compression | Per-title encoding, VMAF checks, codec by popularity |

## 12. Concepts used

- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)
- [CDN](../../concepts/04-performance/cdn.md)

## References

- Netflix Technology Blog, "Per-Title Encode Optimization". https://netflixtechblog.com/per-title-encode-optimization-7e99442b62a2
- Netflix Technology Blog, "The Netflix Cosmos Platform". https://netflixtechblog.com/the-netflix-cosmos-platform-35c14d9351ad
- FFmpeg documentation. https://ffmpeg.org/documentation.html
