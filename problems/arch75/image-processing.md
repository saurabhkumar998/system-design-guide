# Design an image processing service

> Tier: Arch 75 · Difficulty: medium · Concepts: [storage types](../../concepts/07-storage/storage-types.md), [CDN](../../concepts/04-performance/cdn.md), [message queues](../../concepts/05-async-events/message-queues.md), [idempotency](../../concepts/05-async-events/idempotency.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** accept billions of photo uploads, make the right sizes and formats for every device, strip private metadata, check them for safety, and serve them fast from a CDN at low cost.

<!-- anim: ip-variants -->

## 1. Clarify requirements

**Functional**

- Upload images (JPEG, PNG, HEIC, WebP), up to 50 MB.
- Generate variants: thumbnails, feed size, full size; modern formats (WebP, AVIF) for capable browsers.
- Strip location metadata, fix orientation, optionally compress and watermark.
- Safety checks (nudity, illegal content hash match) before public display.
- Serve variants by URL with cropping and resizing parameters.

**Non-functional**

- 20M uploads a day; 50B image views a day.
- Upload acknowledged quickly; essential variants ready within a few seconds.
- Views served under 100 ms from the CDN.
- Never lose an original; variants can be regenerated.
- Protected against image-based attacks (decompression bombs, malformed files).

**Out of scope:** video (see [video transcoding](video-transcoding.md)), photo editing features.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Uploads | 20M a day | About 230 per second, peaks of 1,000 |
| Originals | 20M × 3 MB | 60 TB a day, 22 PB a year |
| Essential variants | 3 per image × 80 KB | About 5 TB a day |
| Processing | 3 resizes at about 80 ms CPU each | About 1,300 CPU-hours a day, peaks need about 250 cores |
| Views | 50B a day | About 600K per second, CDN hit rate must be very high |
| Long tail | Most images viewed a few times then never | Cheap storage classes after 30 days |

<!-- anim: est-calc -->

## 3. API design

```text
POST /uploads                    {content_type, size}        -> {upload_id, url (pre-signed), parts}
POST /images                     {upload_id, purpose: post | avatar}   -> {image_id, status: processing}
GET  /images/{id}/status         -> {status: ready | rejected, variants: [...]}
GET  https://img.example.com/{image_id}/{variant}.{fmt}          (fixed variants: thumb, feed, full)
GET  https://img.example.com/{image_id}?w=640&h=640&fit=cover&fmt=auto&sig=...   (signed custom variants)
```

`fmt=auto` lets the edge choose AVIF or WebP from the browser's Accept header.

## 4. Data model

```mermaid
erDiagram
    IMAGE {
        string image_id PK
        bigint owner_id
        string original_key "object storage"
        string content_hash "dedupe and hash matching"
        int width
        int height
        string status "uploaded, processing, ready, rejected"
    }
    VARIANT {
        string image_id PK
        string spec PK "w640_cover_avif"
        string key
        int bytes
        timestamp created_at
    }
    JOB {
        string job_id PK
        string image_id FK
        string type "essential, safety, backfill"
        int attempts
        string state
    }
    IMAGE ||--o{ VARIANT : has
    IMAGE ||--o{ JOB : processed_by
```

## 5. High-level design

```mermaid
flowchart TB
    C[Apps and browsers]:::client --> API[Upload API<br/>quotas, pre-signed URLs]:::svc
    C --> OS[(Object storage<br/>originals)]:::db
    OS --> EVT[[Object-created events]]:::queue
    EVT --> W[Processing workers<br/>sandboxed decoders]:::svc
    W --> SAFE[Safety checks<br/>hash match, classifiers]:::svc
    W --> VS[(Variant storage)]:::db
    W --> MDB[(Image metadata DB)]:::db
    C --> CDN[CDN]:::cache
    CDN --> PX[Image proxy<br/>resize on demand]:::svc
    PX --> VS
    PX --> OS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: ip-flow -->

### Upload to ready

```mermaid
sequenceDiagram
    participant A as App
    participant U as Upload API
    participant S as Object storage
    participant Q as Queue
    participant W as Worker
    participant M as Metadata DB
    A->>U: request upload
    U-->>A: pre-signed URL
    A->>S: PUT original
    S->>Q: object created
    Q->>W: process image 5512
    W->>W: validate, strip EXIF, rotate, safety check
    W->>S: write thumb and feed variants
    W->>M: status ready, dimensions, hash
    A->>U: poll or receive push, ready
```

1. The client gets a pre-signed URL and uploads the original directly to object storage (multipart and resumable for large files).
2. A storage event queues a processing job.
3. A worker validates the file in a sandbox, strips private metadata, normalises orientation and colour, runs safety checks, and writes the essential variants.
4. The metadata record is marked ready and the client is notified; other sizes are produced on demand by the image proxy behind the CDN.
5. Failure path: jobs retry with backoff and are idempotent (output keys derived from image id and spec); images that repeatedly crash a decoder go to a dead-letter queue and are rejected safely.

## 6. Deep dives

### Deep dive 1: eager vs on-demand variants

- Eager generation at upload is simple and gives instant first views, but wastes work and storage on sizes nobody requests, and adding a new size means backfilling billions of images.
- On-demand generation through an image proxy (behind the CDN) produces only what is requested; the CDN and a variant store cache the result.
- Common practice is a hybrid: eagerly make the two or three sizes every image needs, everything else on demand.
- Limit allowed transformations (fixed size list or signed URLs) so attackers can't request millions of unique variants and exhaust CPU and cache.

### Deep dive 2: safety and security

- Decoding untrusted images is a classic attack surface: run decoders in sandboxes with memory and time limits, reject decompression bombs (tiny files that expand to gigapixels), and keep libraries patched.
- Strip EXIF location data by default; users often don't know photos carry GPS coordinates.
- Hash-match against known illegal content and run classifiers before public visibility; quarantine uncertain images for review.

### Deep dive 3: storage cost and lifecycle

<!-- anim: storage-kinds -->

- Originals are kept forever in durable object storage, moved to infrequent-access classes after 30 days and archive classes later; variants are cache-like and can be deleted and regenerated.
- Content hashes detect duplicate uploads (memes reposted millions of times) and store one copy.
- Modern formats (AVIF, WebP) cut bytes 30 to 50% versus JPEG, which matters more than anything else at 50B views a day.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App server]:::svc -->|resize in request| D1[(Disk)]:::db
    end
    subgraph X100[100x]
      C2[Clients]:::client --> O2[(Object storage)]:::db --> Q2[[Queue]]:::queue --> W2[Autoscaled workers]:::svc
      C2 --> CDN2[CDN]:::cache --> P2[Image proxy fleet]:::svc --> O2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Uploads through app servers | Large files, many users | Direct-to-storage pre-signed uploads |
| Resizing in the request path | Upload spikes | Queue and autoscaled workers |
| Variant explosion | Many sizes × formats | On-demand variants, fixed size list |
| CDN misses on new sizes | New client release | Pre-warm common sizes, regional proxy caches |
| Storage cost | Petabytes of originals | Lifecycle tiers, dedupe, efficient formats |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Pre-signed direct uploads | Proxy uploads through API | Offloads bandwidth, resumable |
| Async processing | Process during upload request | Spikes don't slow uploads |
| Hybrid eager + on-demand | All eager | Less waste, no backfills |
| Sandboxed decoders | Trust image libraries | Untrusted input |
| Keep originals forever | Keep only variants | Variants can always be regenerated |

## 9. Senior signals

- Uploads go direct to storage with pre-signed URLs.
- Uses events and a queue for processing, with idempotent jobs.
- Discusses eager vs on-demand variants with numbers.
- Treats image decoding as a security risk.
- Plans storage tiers and modern formats for cost.
- Limits transformation parameters.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify formats, variants, safety, scale |
| 5 to 10 | Estimate uploads, storage, views |
| 10 to 15 | API and data model |
| 15 to 25 | Upload and processing pipeline |
| 25 to 33 | Serving: CDN, proxy, variants strategy |
| 33 to 40 | Security and safety |
| 40 to 45 | Cost and trade-offs |

**Common mistakes:** resizing inside the upload request; generating every variant for every image; unlimited resize parameters; leaving GPS metadata in public images.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store images | Plus sizes | Plus formats, safety, metadata stripping |
| Estimation | None | Storage | Plus processing CPU and views |
| Upload | Through app | Object storage | Pre-signed, multipart, resumable |
| Processing | Inline | Queue | Idempotent jobs, retries, dead letters |
| Serving | Origin | CDN | CDN + proxy, format negotiation, signed params |
| Security | Ignored | Validation | Sandboxing, bombs, EXIF, hash matching |
| Cost | Ignored | Compression | Lifecycle tiers, dedupe, modern formats |

## 12. Concepts used

- [Storage types](../../concepts/07-storage/storage-types.md)
- [CDN](../../concepts/04-performance/cdn.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- AWS documentation, "Uploading objects with presigned URLs". https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html
- Cloudflare documentation, "Transform images". https://developers.cloudflare.com/images/transform-images/
- web.dev, "Serve images in modern formats". https://developer.chrome.com/docs/lighthouse/performance/uses-webp-images
