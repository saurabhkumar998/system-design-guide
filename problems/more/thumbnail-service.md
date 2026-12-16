# Design a thumbnail service

> Tier: More problems · Difficulty: easy · Concepts: [CDN](../../concepts/04-performance/cdn.md), [caching](../../concepts/04-performance/caching.md), [storage types](../../concepts/07-storage/storage-types.md), [message queues](../../concepts/05-async-events/message-queues.md), [rate limiting via backpressure](../../concepts/06-transactions-resilience/backpressure.md)

**In one line:** turn uploaded images (and video frames) into the right size and format for every screen, either at upload or on first request, and serve them from a CDN fast and cheaply.

<!-- anim: th-lazy -->

## 1. Clarify requirements

**Functional**

- Produce thumbnails in a set of widths and formats (JPEG, WebP, AVIF) with crop modes (fit, fill, smart crop around faces).
- URL-based API: `/img/{id}?w=320&fmt=webp`.
- Thumbnails for videos from chosen frames.
- Purge on delete; new image means new id.

**Non-functional**

- 10M uploads a day; 50B thumbnail views a day, nearly all CDN hits.
- First view of a rare size under 1 second; common sizes instant.
- Resistant to abuse (requests for millions of random sizes).

**Out of scope:** the upload service itself, content moderation.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Uploads | 10M a day | About 115 per second |
| Eager variants | 115 × 12 | About 1.4K resizes per second |
| CPU per resize | About 50 to 150 ms for a 12 MP photo | About 150 cores for eager generation |
| Views | 50B a day | About 600K per second, at the CDN |
| Origin traffic | 1% miss | About 6K per second reaching the service |

<!-- anim: est-calc -->

## 3. API design

```text
GET /img/{image_id}?w=320&h=320&fit=cover&fmt=webp&q=80&sig=…   -> image bytes, Cache-Control: immutable
     (only allowed widths; signed URLs for custom sizes)
POST /internal/images/{id}/variants {presets: [...]}             (eager generation at upload)
DELETE /internal/images/{id}                                      (purge variants and CDN)
```

## 4. Data model

```mermaid
erDiagram
    IMAGE {
        string image_id PK
        string original_key
        int width
        int height
        string focal_point "for smart crop"
    }
    VARIANT {
        string image_id PK
        string spec PK "w320_cover_webp_q80"
        string object_key
        int bytes
        timestamp created_at
        timestamp last_access
    }
    IMAGE ||--o{ VARIANT : has
```

## 5. High-level design

```mermaid
flowchart TB
    U[Upload service]:::client --> ORIG[(Originals)]:::db
    U --> Q[[Eager jobs]]:::queue --> W[Resize workers]:::svc
    B[Browsers and apps]:::client --> CDN[CDN edge]:::edge --> SH[Origin shield]:::edge
    SH --> TS[Thumbnail service<br/>validate, coalesce]:::svc
    TS --> VS[(Variant store)]:::cache
    TS --> W
    W --> ORIG
    W --> VS
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: th-flow -->

### Lazy generation

```mermaid
sequenceDiagram
    participant C as CDN
    participant T as Thumbnail service
    participant V as Variant store
    participant W as Worker
    C->>T: miss for w320 webp
    T->>T: validate spec and signature
    T->>V: get variant
    V-->>T: not found
    T->>W: resize, single flight per key
    W-->>T: bytes
    T->>V: put variant
    T-->>C: bytes, immutable
```

1. At upload, a few common sizes are generated eagerly from the original.
2. Other sizes are generated on first request: the CDN and an origin shield miss, the service validates the spec, checks the variant store, and resizes if needed.
3. Concurrent requests for the same variant share one generation (single flight).
4. Variants are stored and served with immutable caching.
5. Rarely used variants can be deleted after months without access, since they can be regenerated.
6. Failure path: if workers are overloaded, serve the nearest existing size (scaled by the browser) rather than failing.

## 6. Deep dives

### Deep dive 1: eager, lazy or both

- Eager costs compute and storage for sizes nobody asks for; lazy costs latency on first view and needs abuse controls. The calculator shows the balance.
- Hybrid: eager for the sizes the app always uses, lazy for the rest.

### Deep dive 2: fast, good resizing

- Decode with downscaling hints (JPEG can decode at 1/2, 1/4, 1/8 size directly), which is much faster than decoding full size.
- Keep a mid-size master to resize from rather than the 40 MP original.
- Honour orientation, strip metadata (privacy), use correct colour profiles, sharpen lightly after downscaling.
- Choose format by client support (Accept header), with `Vary: Accept` or format in the URL.

<!-- anim: ip-variants -->

### Deep dive 3: protecting the service

- Allow-list widths or require signed URLs, otherwise attackers request endless unique sizes.
- Limit input size and pixel count (decompression bombs).
- Request coalescing and an origin shield collapse thundering herds.

<!-- anim: cache-stampede -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Resize on every request]:::svc
    end
    subgraph X100[100x]
      A2[Clients]:::client --> C2[CDN + shield]:::edge --> T2[Service with coalescing]:::svc --> V2[(Variant store)]:::cache
      T2 --> W2[Autoscaled workers]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| CPU | Resizing on every view | Store variants, CDN |
| Herds | Viral images | Single flight, shield |
| Abuse | Random sizes | Allow-list, signatures |
| Storage | Every size forever | Lazy plus expiry of unused variants |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Hybrid generation | All eager | Saves compute and storage |
| URL describes output | Opaque ids per variant | Cacheable, simple clients |
| Fixed widths | Any width | Abuse and cache hit rate |

## 9. Senior signals

- Weighs eager versus lazy with numbers.
- Protects against abuse and herds.
- Knows decoding tricks and format negotiation.
- Uses CDN, shield and immutable URLs.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify sizes, formats, traffic |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Request path and generation |
| 25 to 35 | Quality and speed |
| 35 to 45 | Abuse, scaling, trade-offs |

**Common mistakes:** resizing on every request; allowing arbitrary sizes; decoding full-size originals each time; no coalescing.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Resize | Plus formats | Plus crops, video, purge |
| Strategy | One approach | Eager or lazy | Hybrid with reasoning |
| Delivery | Origin | CDN | CDN, shield, immutable URLs |
| Performance | Ignored | Workers | Decode hints, masters, formats |
| Protection | None | Rate limits | Allow-list, signatures, pixel limits |
| Herds | Ignored | Cache | Single flight |
| Storage | Forever | Store variants | Expire unused, regenerate |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)

## References

- libvips documentation. https://www.libvips.org/
- MDN, "Responsive images". https://developer.mozilla.org/en-US/docs/Web/HTML/Responsive_images
