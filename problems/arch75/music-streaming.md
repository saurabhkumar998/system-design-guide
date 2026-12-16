# Design a music streaming service

> Tier: Arch 75 · Difficulty: medium · Concepts: [CDN](../../concepts/04-performance/cdn.md), [caching](../../concepts/04-performance/caching.md), [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md), [Kafka](../../concepts/05-async-events/kafka.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** let hundreds of millions of people search a catalogue of 100M tracks, play any song instantly, download for offline listening, and pay rights holders accurately for every play.

<!-- anim: ms-cache -->

## 1. Clarify requirements

**Functional**

- Search and browse the catalogue (artists, albums, tracks, playlists).
- Play a track with gapless playback, seek, shuffle, and queue.
- Playlists (personal and shared), library, follow artists.
- Offline downloads for premium users.
- Recommendations (daily mixes, radio) and recently played.
- Royalty reporting: count plays per track per country for rights holders.

**Non-functional**

- 600M monthly users, 100M concurrent at peak.
- Playback start under 300 ms; no gaps between tracks.
- Rights rules: tracks available only in licensed countries and plans.
- Play counts for royalties must be exact and auditable.

**Out of scope:** podcasts and video, artist upload tools (mention ingestion from labels).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Catalogue | 100M tracks × 4 encodings (quality levels) × 4 MB | About 1.6 PB of audio |
| Concurrent streams | 100M at 160 kbit/s | 16 Tbit/s of audio at peak, almost all from CDN and device caches |
| Plays | 600M users × 25 plays a day | 15B plays a day, about 175K per second |
| Popularity | Top 1% of tracks get most plays | Edge caches hit very often |
| Play events | 15B a day × a few events | Tens of billions of events a day |
| Metadata reads | Search, browse, playlists | Hundreds of thousands per second, cacheable |

<!-- anim: cdn-hit -->

## 3. API design

```text
GET  /search?q=...&type=track,artist&market=IN
GET  /tracks/{id}                                   (metadata, cached)
POST /playback/{track_id}/start   {device_id, quality}
     -> {cdn_urls (signed, short-lived), key_id, gain, next_prefetch_hint}
GET  /me/playlists   POST /playlists/{id}/tracks   {uris, position, snapshot_id}
POST /offline/{track_id}          -> license for device (expires unless renewed)
POST /events                      [{event_id, type: play_start | play_30s | play_end | skip, track_id, ms, ts, offline}]
```

`snapshot_id` on playlists lets concurrent edits detect conflicts.

## 4. Data model

```mermaid
erDiagram
    TRACK {
        string track_id PK
        string isrc "industry recording id"
        string album_id
        int duration_ms
        string files "per quality, encrypted"
    }
    LICENSE {
        string track_id PK
        string country PK
        date available_from
        date available_until
        string rights_holders
    }
    PLAYLIST {
        string playlist_id PK
        string owner_id
        string snapshot_id
        bool collaborative
    }
    PLAYLIST_ITEM {
        string playlist_id PK
        int position PK
        string track_id
        string added_by
    }
    PLAY_EVENT {
        string event_id PK
        string user_id
        string track_id
        string country
        int ms_played
        timestamp ts
    }
    TRACK ||--o{ LICENSE : "licensed via"
    PLAYLIST ||--o{ PLAYLIST_ITEM : contains
    TRACK ||--o{ PLAY_EVENT : counted
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Apps: player, cache, offline store]:::client --> CDN[Audio CDN<br/>encrypted files]:::cache
    APP --> GW[API gateway]:::edge
    GW --> PB[Playback service<br/>rights, entitlement, keys]:::svc
    GW --> MD[Metadata and search]:::svc
    GW --> PL[Playlist service]:::svc
    PB --> RT[(Rights and licenses)]:::db
    MD --> SI[(Search index)]:::cache
    PL --> PDB[(Playlists DB)]:::db
    APP --> EV[[Play events]]:::queue
    EV --> RS[Recommendations<br/>features, mixes]:::svc
    EV --> LK[(Data lake)]:::db
    LK --> RY[Royalty pipeline<br/>exact, batch]:::svc
    LBL[Label deliveries]:::client --> ING[Ingestion: encode, encrypt, publish]:::svc --> OS[(Audio origin storage)]:::db
    OS --> CDN
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ms-flow -->

### Gapless next track

```mermaid
sequenceDiagram
    participant P as Player
    participant S as Playback service
    participant C as CDN
    participant E as Events
    P->>S: start track A
    S-->>P: signed URLs and key
    P->>C: fetch A
    Note over P: 20 s before A ends
    P->>S: start track B (queued next)
    S-->>P: signed URLs and key
    P->>C: fetch beginning of B
    P->>P: decode B ahead, crossfade or gapless join
    P->>E: A ended, B started
```

1. The app checks its local cache first; favourites and recently played often play without network.
2. Otherwise the playback service checks rights (country, plan) and returns short-lived signed CDN URLs plus the decryption key reference.
3. The player streams the first chunk, starts playback, and fetches the rest; before the current track ends, it prepares the next one for gapless transitions.
4. Play events are batched (and queued while offline) and feed recommendations and the royalty pipeline.
5. Failure path: if the playback service is unreachable, cached and downloaded tracks still play (licenses on the device stay valid for a period); if a CDN edge fails, the client retries another CDN.

## 6. Deep dives

### Deep dive 1: delivery and caching

- Audio files are small and immutable, and popularity is very skewed, so CDN edges hit most of the time; long-tail tracks come from regional caches or origin.
- Several quality encodings per track; the client picks by plan and network, and can switch between tracks rather than within (unlike video ABR, tracks are short).
- Device caches matter: people replay favourites, so a few hundred MB of cache removes a large share of network plays.
- Offline downloads are encrypted, with licenses that expire unless the app checks in (for example every 30 days).

### Deep dive 2: rights and entitlements

<!-- anim: auth-flow -->

- Every playback request checks: is the track licensed in the user's country today, and does the plan allow this quality and offline use?
- Rights data changes daily (new releases at midnight local time, takedowns). It is cached with short TTLs and invalidated on change.
- Encryption with per-track keys and device-bound licenses satisfies label requirements; keys are served only after the entitlement check.

### Deep dive 3: counting plays for royalties

<!-- anim: exactly-once -->

- Play events carry a unique id generated on the device; the pipeline de-duplicates (retries, offline replays) and applies the counting rule (30 seconds or more).
- Real-time counts (for "plays this week" in the app) come from streaming aggregation; royalty counts come from a batch job over the raw events, reproducible and auditable.
- Fraud filtering (bot farms streaming to inflate counts) runs before royalties are computed.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Server streams files from disk]:::svc
    end
    subgraph X100[100x]
      A2[App with cache]:::client --> E2[CDN edges]:::cache --> R2[Regional caches]:::cache --> O2[(Origin storage)]:::db
      A2 --> P2[Playback service]:::svc --> RT2[(Rights cache)]:::cache
      A2 --> V2[[Events]]:::queue --> B2[Batch royalty jobs]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Origin bandwidth | Popular releases | Multi-tier CDN, pre-warm big releases |
| Playback API | 175K starts per second | Stateless, cached rights, regional deployment |
| Midnight release spikes | Global album drops | Pre-position files, stagger by time zone |
| Event volume | Tens of billions a day | Client batching, Kafka, partitioned lake |
| Search load | Typeahead on every keystroke | Dedicated search cluster, edge caching of popular queries |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Whole-file per quality | Segmented ABR like video | Tracks are short; simpler caching |
| Device cache + offline licenses | Always stream | Fewer network plays, works offline |
| Batch royalty counting | Stream counts used for payment | Exact, reproducible, auditable |
| Short-lived signed URLs | Public file URLs | Rights enforcement |
| Prefetch next track | Fetch on track end | Gapless playback |

## 9. Senior signals

- Uses popularity skew to justify the caching strategy, with numbers.
- Includes rights and entitlement checks in the play path.
- Designs gapless playback with prefetch.
- Separates approximate live counts from exact royalty counts.
- Handles offline play and its licensing.
- Plans for midnight release spikes.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify playback, offline, rights, royalties |
| 5 to 10 | Estimate catalogue size, bandwidth, plays |
| 10 to 15 | API and data model |
| 15 to 25 | Playback path: rights, CDN, device cache, gapless |
| 25 to 32 | Playlists, search, recommendations briefly |
| 32 to 40 | Play events and royalties |
| 40 to 45 | Spikes, failures, trade-offs |

**Common mistakes:** streaming from app servers; forgetting licensing per country; using real-time counters for payments; no offline story.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Play songs | Plus playlists | Plus offline, rights, royalties |
| Estimation | None | Storage | Bandwidth, plays, popularity skew |
| Delivery | App servers | CDN | CDN tiers, device cache, encodings |
| Playback | Fetch file | Streaming | Rights check, signed URLs, gapless prefetch |
| Rights | Ignored | Country check | Plans, dates, keys, takedowns |
| Counting | Counter | Event stream | Dedup, 30 s rule, batch royalties, fraud |
| Resilience | Ignored | Retries | Offline licenses, multi-CDN, release spikes |

## 12. Concepts used

- [CDN](../../concepts/04-performance/cdn.md)
- [Caching](../../concepts/04-performance/caching.md)
- [OLTP vs OLAP](../../concepts/02-databases/oltp-vs-olap.md)
- [Kafka](../../concepts/05-async-events/kafka.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Kreitz and Niemelä, "Spotify — Large Scale, Low Latency, P2P Music-on-Demand Streaming". https://ieeexplore.ieee.org/document/5569963
- Spotify Engineering, "Spotify's Event Delivery: The Road to the Cloud". https://engineering.atspotify.com/2016/02/spotifys-event-delivery-the-road-to-the-cloud-part-i
- Apple Developer, "FairPlay Streaming". https://developer.apple.com/streaming/fps/
