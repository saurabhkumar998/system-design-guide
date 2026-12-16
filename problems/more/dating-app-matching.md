# Design dating app matching

> Tier: More problems · Difficulty: medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [Bloom filter](../../concepts/08-specialised/bloom-filter.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md)

**In one line:** show each user a deck of nearby profiles that fit both people's preferences, record likes and passes at very high volume, and create a match the instant two people like each other.

<!-- anim: dm-exposure -->

## 1. Clarify requirements

**Functional**

- Profiles with photos, age, gender, preferences (who they want to see), location, distance limit.
- A deck of candidate profiles; swipe like or pass; never show the same profile twice (within a time limit).
- Mutual like creates a match; both get notified; chat opens.
- Block and report; hidden profiles never shown again.

**Non-functional**

- 50M daily users; 2B swipes per day; peaks in the evening.
- Deck loads under 200 ms; swipe acknowledgement under 100 ms.
- A match is created exactly once and both sides see it within a second or two.
- Safety and privacy: exact location never revealed, only rough distance.

**Out of scope:** chat internals (see the chat design), payments for premium features, photo moderation pipeline.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Swipes | 2B per day ÷ 86,400 | About 23K per second, 70K at peak |
| Likes stored | 30% of swipes × 90 days | About 54B small records: sharded key-value store |
| Seen sets | 50M users × 5K seen profiles | Bloom filters, a few KB each |
| Decks | 50M × 3 refreshes per day | About 2K deck builds per second |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/deck?limit=50                       -> [profile cards with rough distance]
POST /v1/swipes  {target_id, action: "like" | "pass", client_swipe_id}  -> {match: null | {match_id}}
GET  /v1/matches?cursor=...
POST /v1/blocks  {target_id}
PATCH /v1/me  {preferences, location}
```

## 4. Data model

```mermaid
erDiagram
    PROFILE {
        string user_id PK
        string gender
        int age
        string wants
        int max_distance_km
        string cell_id
        timestamp last_active
    }
    LIKE {
        string from_id PK
        string to_id PK
        timestamp at
    }
    MATCH {
        string pair_key PK "smaller id + larger id"
        timestamp at
        string state
    }
    SEEN {
        string user_id PK
        string bloom_bits
    }
    PROFILE ||--o{ LIKE : gives
    PROFILE ||--o{ MATCH : in
```

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> GW[API gateway]:::edge
    GW --> DK[Deck service]:::svc --> CI[(Candidate index by cell, gender, age)]:::cache
    DK --> RK[Ranker: mutual-interest model, exposure balancing]:::svc
    DK --> SN[(Seen filters)]:::cache
    GW --> SW[Swipe service]:::svc --> LK[(Likes store, sharded by to_id)]:::db
    SW --> MT[Match creator]:::svc --> MDB[(Matches)]:::db
    MT --> NT[[Notifications and chat setup]]:::queue
    SW --> EV[[Swipe events for training]]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: dm-flow -->

### A like that becomes a match

```mermaid
sequenceDiagram
    participant A as User A
    participant S as Swipe service
    participant L as Likes store
    participant M as Match creator
    A->>S: like B with client swipe id
    S->>L: write like A to B
    S->>L: does B like A
    L-->>S: yes, since yesterday
    S->>M: create match for pair A and B
    M-->>A: it is a match
    M-->>A: notify B by push
```

1. The deck service gathers candidates from a geo index (nearby cells) filtered by both sides' preferences, removes seen and blocked profiles, ranks and returns a batch.
2. A swipe writes the like and checks for the reverse like with a point lookup.
3. If the reverse exists, the match creator inserts the match keyed by the sorted pair, so two simultaneous likes create only one match.
4. Both users are notified; chat is set up.
5. Failure path: if the match insert fails after the like is written, a retry with the same client swipe id repeats the check safely; a periodic job also scans recent mutual likes without matches.

## 6. Deep dives

### Deep dive 1: candidate generation

- Partition the candidate index by area cell and by (gender, age band); query nearby cells for the user's distance limit.
- Apply two-way filters: A's preferences for B and B's preferences for A.
- Prefer recently active users so likes are answered.

<!-- anim: geohash-grid -->

### Deep dive 2: never show twice

- A per-user Bloom filter of seen profile ids; a false positive only hides one profile, which is acceptable.
- Rotate filters (for example monthly) so old passes can reappear if the product wants that.

<!-- anim: bloom-play -->

### Deep dive 3: the race to a match

- Both users like each other within milliseconds: both swipes see the other's like and both try to create the match.
- A unique key on the sorted pair makes the insert idempotent; the loser just reads the existing match.
- Shard likes by the target so "does B like A" is a single-shard lookup.

<!-- anim: idempotent-retry -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(SQL with likes table)]:::db
    end
    subgraph X100[100x]
      D2[Deck tier]:::svc --> C2[(Candidate index, in memory)]:::cache
      S2[Swipe tier]:::svc --> K2[(Sharded likes KV)]:::db
      S2 --> Q2[[Swipe events]]:::queue
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Likes table size | Billions of rows | Sharded KV with TTL on old likes |
| Popular profiles flooded | Ranking by popularity | Exposure balancing, cap impressions per profile |
| Deck build latency | Dense cities | Precompute decks in the background, refill as user swipes |
| Duplicate matches | Simultaneous likes | Unique pair key |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Bloom filter for seen | Exact set | Tiny memory; rare false positive is harmless |
| Precomputed decks | Build per request | Fast loads; slightly stale |
| Balanced exposure | Pure popularity | More two-way matches, healthier marketplace |

## 9. Senior signals

- Applies two-way preference filters and geo cells.
- Treats the match as an idempotent write on a pair key.
- Notices the popularity concentration problem.
- Sizes swipe and likes volume and picks storage accordingly.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify deck, swipes, matches, safety |
| 5 to 10 | Estimate swipes and likes |
| 10 to 15 | API and data |
| 15 to 25 | Deck generation and ranking |
| 25 to 35 | Swipe and match path |
| 35 to 45 | Seen filters, scaling, trade-offs |

**Common mistakes:** one-way filters; scanning all likes to detect a match; duplicate matches; ignoring that a few profiles get most likes.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Swipe | Plus matches | Plus safety, privacy, never-repeat |
| Candidates | All users | Geo filter | Geo cells plus two-way filters, activity |
| Ranking | Random | Popularity | Mutual interest with exposure balancing |
| Seen | Ignored | Exact set | Bloom filter with rotation |
| Match | Scan | Reverse lookup | Reverse lookup plus idempotent pair key |
| Storage | One DB | Sharded | Likes sharded by target, TTL |
| Scale | Ignored | Cache | Precomputed decks, events for training |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Bloom filter](../../concepts/08-specialised/bloom-filter.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
