# Design a real-time gaming leaderboard

> Tier: More problems · Difficulty: medium · Concepts: [Redis patterns](../../concepts/04-performance/redis-patterns.md), [sharding](../../concepts/03-distributing-data/sharding.md), [caching](../../concepts/04-performance/caching.md), [replication](../../concepts/03-distributing-data/replication.md), [stream processing](../../concepts/05-async-events/stream-processing.md)

**In one line:** keep live rankings for a game with 100M players (global, per country, per week, among friends), update them within a second of each match, show the top 100 to everyone and "your rank" to each player.

<!-- anim: lb-rank -->

## 1. Clarify requirements

**Functional**

- Submit a score at the end of a match (best score or cumulative points per season).
- Top N for a board; rank and neighbours (players just above and below) for a player.
- Boards: global, country, weekly and seasonal resets, friends.
- Ties broken by who reached the score first.

**Non-functional**

- 100M players, 10M daily; 50K score updates per second at peak.
- Rank reads 200K per second; top-100 reads heavily cached.
- Update visible within a second or two; exact ranks for the top, approximate is fine far down.
- Rebuildable from a durable source of truth; resistant to cheating.

**Out of scope:** anti-cheat internals, matchmaking.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Sorted set entry | About 80 bytes with overhead | 100M players → about 8 GB per global board |
| Updates | 50K per second | One sorted set handles this; shard for headroom |
| Boards | Global + 200 countries + weekly copies | Country boards are much smaller |
| Score history | 10M players × 20 matches × 50 bytes per day | 10 GB per day in the scores DB |

<!-- anim: est-calc -->

## 3. API design

```text
POST /v1/scores  {match_id, player_id, score}            (from game servers, signed)
GET  /v1/boards/{board}/top?limit=100
GET  /v1/boards/{board}/players/{id}  -> {rank, score, percentile, neighbours: [...]}
GET  /v1/boards/friends/{player_id}
```

## 4. Data model

```mermaid
erDiagram
    PLAYER {
        string player_id PK
        string country
        string display_name
    }
    SCORE {
        string player_id PK
        string season PK
        bigint best_score
        timestamp reached_at
    }
    MATCH_RESULT {
        string match_id PK
        string player_id PK
        int score
        timestamp at
    }
    SCORE_BUCKET {
        string board PK
        int bucket_start PK
        bigint players
    }
    PLAYER ||--o{ SCORE : holds
    PLAYER ||--o{ MATCH_RESULT : plays
```

## 5. High-level design

```mermaid
flowchart TB
    GS[Game servers]:::client --> SS[Score service]:::svc --> DB[(Scores DB, source of truth)]:::db
    SS --> K[[Score events]]:::queue
    K --> LB[Board updaters]:::svc --> Z[(Sorted sets per board<br/>sharded by score range for huge boards)]:::cache
    LB --> BK[(Score buckets)]:::cache
    P[Player apps]:::client --> RA[Rank API]:::svc --> Z
    RA --> BK
    RA --> TC[(Top-100 cache)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: lb-flow -->

### Reading my rank

```mermaid
sequenceDiagram
    participant P as Player
    participant R as Rank API
    participant Z as Sorted set
    participant B as Buckets
    P->>R: my rank on global board
    R->>Z: score and rank for player
    alt in the top 10000
        Z-->>R: exact rank 4211
    else further down
        R->>B: players in higher buckets
        B-->>R: about 3118000
    end
    R-->>P: rank and neighbours
```

1. Game servers report results (clients never report their own scores).
2. The score service writes the durable record, then emits an event.
3. Board updaters apply the event to every relevant board (global, country, weekly) and to score buckets.
4. Top-N reads come from a short-lived cache; rank reads use the sorted set for the top and buckets for the rest.
5. Seasonal resets create new board keys; old ones are archived.
6. Failure path: if a sorted set node is lost, a replica takes over; if both are lost, rebuild the board from the scores DB (bulk load is minutes, not hours).

## 6. Deep dives

### Deep dive 1: sorted sets and ties

- ZADD and ZREVRANK are O(log n); top N is ZREVRANGE.
- Tie-breaking by time: encode score and an inverted timestamp into one number (score × 2^32 + (max_time − reached_at)).
- Only update if the new score is better (for best-score boards).

<!-- anim: redis-leaderboard -->

### Deep dive 2: very large boards

- One sorted set with 100M members is big but workable; to spread load, shard by score range (each shard knows how many players are in higher shards).
- Approximate ranks via buckets for most players; exact only near the top.
- Score ranges are not evenly filled: choose range boundaries from the score distribution, not equal widths, or some shards get most players.

<!-- anim: shard-skew -->

### Deep dive 3: friends and neighbours

- Friends boards are small: fetch friends' scores (cached) and sort on read.
- Neighbours: ZREVRANGE around the player's rank.
- Country boards are separate keys updated from the same event.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[API]:::svc --> D1[(SQL ORDER BY score)]:::db
    end
    subgraph X100[100x]
      K2[[Score events]]:::queue --> U2[Updaters]:::svc --> Z2[(Range-sharded sorted sets + replicas)]:::cache
      R2[Rank API]:::svc --> C2[(Top-N cache)]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| SQL rank queries | Millions of players | Sorted sets in memory |
| Top-100 read load | Everyone opens the board | Cache for a second or two |
| One huge board | 100M members | Range shards, buckets for approximate rank |
| Season reset spike | Everyone starts at zero | New keys; lazy creation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Approximate ranks far down | Exact for all | Memory and speed; nobody needs #3,118,442 exactly |
| Events to updaters | Write boards inline | Many boards per update; retryable |
| Durable DB plus in-memory boards | In-memory only | Rebuild after loss |

## 9. Senior signals

- Uses sorted sets with a tie-break encoding.
- Splits exact (top) from approximate (everyone else).
- Keeps a source of truth and can rebuild boards.
- Handles friends and multiple boards from one event.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify boards, ties, freshness |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Sorted sets and updates |
| 25 to 35 | Rank reads, approximate ranks, friends |
| 35 to 45 | Resets, failure, scaling, trade-offs |

**Common mistakes:** ORDER BY on every request; client-reported scores; no tie rule; no way to rebuild.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Top 10 | Plus my rank | Plus boards, ties, resets, friends |
| Data structure | SQL sort | Sorted set | Sorted set with tie encoding |
| Large boards | Ignored | Bigger machine | Range shards, bucket ranks |
| Updates | Inline | Queue | Events fan out to all boards |
| Reads | Direct | Cache | Cached top N, exact versus approximate |
| Durability | None | Snapshots | Source of truth DB, rebuild |
| Trust | Client scores | Validation | Server-reported, signed results |

## 12. Concepts used

- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)

## References

- Redis documentation, "ZADD". https://redis.io/docs/latest/commands/zadd/
