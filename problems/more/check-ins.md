# Design a location check-in app

> Tier: More problems · Difficulty: easy to medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [message queues](../../concepts/05-async-events/message-queues.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [sharding](../../concepts/03-distributing-data/sharding.md), [idempotency](../../concepts/05-async-events/idempotency.md)

**In one line:** let people check in at venues near them, share it with friends, and earn streaks, badges and venue rankings, while keeping check-ins honest and history fast to read.

<!-- anim: chk-verify -->

## 1. Clarify requirements

**Functional**

- Show likely venues near the user; search by name.
- Check in with optional text, photo, and friends tagged; privacy setting per check-in.
- Friends see check-ins in a feed; the user sees their history and a map of places visited.
- Points, streaks, badges and "most check-ins at this venue" rankings.
- Venue pages show recent visitors (friends only) and counts.

**Non-functional**

- 20M daily users, 1 to 3 check-ins each per day; peaks on Friday evenings.
- Check-in confirmation under 300 ms; side effects within seconds.
- Fair rewards: spoofed or impossible check-ins earn nothing.

**Out of scope:** venue data acquisition, ads, reviews.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Check-ins | 40M per day ÷ 86,400 | About 500 per second, 3K at peak |
| Storage | 40M × 300 bytes × 365 | About 4.4 TB per year |
| Venue lookups | 3 per check-in | 1.5K to 10K per second |
| Feed fan-out | 40M × 150 friends (opted in share) | Pull for big audiences, push for small |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/venues/nearby?lat=...&lng=...&accuracy_m=30&limit=10
POST /v1/checkins  {venue_id, lat, lng, accuracy_m, text, visibility, client_id}  (Idempotency-Key)
GET  /v1/users/{id}/checkins?cursor=...
GET  /v1/feed?cursor=...
GET  /v1/venues/{id}  -> counts, top visitors, friends here recently
```

## 4. Data model

```mermaid
erDiagram
    VENUE {
        string venue_id PK
        string name
        float lat
        float lng
        string cell_id
        bigint checkin_count
    }
    CHECKIN {
        string user_id PK
        bigint checkin_id PK "time-ordered id"
        string venue_id FK
        string visibility
        bool rewarded
        string flags
    }
    VENUE_VISIT {
        string venue_id PK
        bigint checkin_id PK
        string user_id
    }
    USER_STATS {
        string user_id PK
        int streak_days
        int points
        string badges
    }
    VENUE ||--o{ CHECKIN : at
    VENUE ||--o{ VENUE_VISIT : indexed
```

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> GW[API gateway]:::edge
    GW --> VS[Venue search]:::svc --> VI[(Venue geo index)]:::cache
    GW --> CS[Check-in service]:::svc --> CDB[(Check-ins by user<br/>sharded by user id)]:::db
    CS --> Q[[CheckedIn events]]:::queue
    Q --> VV[(Visits by venue)]:::db
    Q --> FD[Feed service]:::svc
    Q --> GM[Rewards: points, streaks, badges]:::svc --> ST[(User stats, venue counters)]:::cache
    Q --> AF[Anti-fraud scoring]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: chk-flow -->

### Checking in

```mermaid
sequenceDiagram
    participant A as App
    participant V as Venue search
    participant C as Check-in service
    participant D as Check-ins DB
    participant Q as Events
    A->>V: venues near me
    V-->>A: 10 likely venues
    A->>C: check in at venue with idempotency key
    C->>C: plausibility checks
    C->>D: insert check-in
    C->>Q: CheckedIn event
    C-->>A: done, points pending
```

1. The app asks for nearby venues with its location and accuracy; results rank by distance and the user's past visits.
2. The check-in service runs quick plausibility checks (distance versus accuracy, travel speed since last check-in, rate per hour).
3. It writes to the user's partition (history reads are by user) and emits an event.
4. Consumers write the by-venue table, update feeds, counters, streaks and badges, and run deeper fraud scoring.
5. Failure path: if a consumer is down, events wait in the queue; the user's check-in is already saved, and rewards appear when the consumer catches up. Retries are safe because consumers deduplicate by check-in id.

## 6. Deep dives

### Deep dive 1: honest check-ins

- Inline rules: distance allowed grows with reported accuracy; impossible travel speed; too many in an hour.
- Asynchronous scoring with device and account signals; can revoke rewards later.
- Always keep the check-in for the user's own history; only rewards depend on trust.

### Deep dive 2: counters and rankings

- Venue counts and "top visitors in the last 60 days" are hot for popular venues; use atomic increments, sharded counters for the busiest.
- Rankings per venue as sorted sets updated from events, rebuilt nightly from the source of truth.

<!-- anim: redis-leaderboard -->

### Deep dive 3: feeds and privacy

- Fan-out on write to friends who opted in, except for users with very many followers (pull instead).
- Visibility per check-in (private, friends, public) checked at write and read time.
- Deleting a check-in removes it from feeds and venue lists via a delete event.

<!-- anim: nf-fanout -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(One DB)]:::db
    end
    subgraph X100[100x]
      C2[Check-in service]:::svc --> D2[(Sharded by user)]:::db
      C2 --> Q2[[Events]]:::queue --> W2[Consumers: venue, feed, rewards]:::svc --> R2[(Counters and rankings)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Synchronous side effects | Check-in latency grows | Events and consumers |
| Hot venue counters | Stadium, airport | Sharded counters |
| Two access patterns | History by user, visitors by venue | Two tables, written from one event |
| Spoofing | Rewards worth money | Inline rules plus async scoring |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Shard by user, separate venue table | One table with two indexes across shards | Each read hits one shard |
| Async rewards | Compute inline | Fast check-in; rewards may lag seconds |
| Keep flagged check-ins | Reject outright | Honest users with bad GPS are not punished |

## 9. Senior signals

- Separates the user's record from rewards that need trust.
- Writes once and fans out to venue, feed and rewards views.
- Handles hot venues and privacy.
- Uses idempotency so retries do not double-count.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features and rewards |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Check-in path and nearby venues |
| 25 to 35 | Side effects: venue views, feeds, rewards |
| 35 to 45 | Fraud, hot venues, scaling, trade-offs |

**Common mistakes:** one table for both access patterns; synchronous fan-out; no spoofing defence; double counting on retries.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Check in | Plus feed | Plus rewards, privacy, venue pages |
| Venue lookup | Name search | Geo query | Geo index ranked by distance and history |
| Data model | One table | Indexed | By user and by venue, written from events |
| Side effects | Inline | Queue | Events with idempotent consumers |
| Fraud | None | Distance check | Inline rules plus async scoring, rewards revocable |
| Counters | Count query | Increment | Sharded counters, ranked sets |
| Scale | Ignored | Replicas | Sharded by user, async fan-out |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
