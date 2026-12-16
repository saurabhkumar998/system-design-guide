# Design a Q&A site

> Tier: More problems · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [indexing](../../concepts/02-databases/indexing.md), [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [Kafka](../../concepts/05-async-events/kafka.md)

**In one line:** a Stack Overflow-style site where people ask questions, others answer, votes rank answers, reputation unlocks privileges, and most traffic is anonymous readers arriving from search engines.

<!-- anim: qa-rank -->

## 1. Clarify requirements

**Functional**

- Ask questions with title, body (Markdown), tags; answer; comment; edit with history.
- Vote up or down on questions and answers; accept an answer.
- Reputation from votes; privileges unlock at thresholds (comment, edit, moderate).
- Browse by tag, newest, active, unanswered; search; duplicate detection and closing.
- Notifications for answers, comments and mentions.

**Non-functional**

- 50M page views a day, 99% reads, mostly anonymous from search engines.
- 10K questions, 15K answers and 500K votes a day.
- Question pages load under 200 ms; good SEO (server-rendered, stable URLs).
- Content is long-lived and must never be lost; edits are versioned.

**Out of scope:** ads, jobs, chat rooms.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Page views | 50M a day | About 600 per second, 2K at peak |
| Votes | 500K a day | About 6 per second: small |
| Posts | 25M questions and answers over years × 5 KB | About 125 GB of text, fits in one well-indexed DB with replicas |
| Cache hit rate | Anonymous views of popular questions | Over 90% from page cache or CDN |

A single primary database with read replicas and strong caching handles this; the famous real-world example ran on a small number of servers.

<!-- anim: scale-journey -->

## 3. API design

```text
GET  /questions/{id}/{slug}                      -> server-rendered page (cached for anonymous users)
POST /api/questions        {title, body, tags}
POST /api/questions/{id}/answers {body}
POST /api/posts/{id}/votes {value: +1|-1|0}      (idempotent per user and post)
POST /api/questions/{id}/accept {answer_id}
PUT  /api/posts/{id}       {body, edit_summary}  -> new revision
GET  /api/search?q=&tags=&sort=relevance|votes|newest
GET  /api/questions?tag=python&sort=active&page=
```

## 4. Data model

```mermaid
erDiagram
    USER {
        string user_id PK
        int reputation
        string display_name
    }
    POST {
        string post_id PK
        string type "question or answer"
        string parent_id "question for answers"
        string author_id FK
        int score
        string accepted_answer_id
        timestamp last_activity
    }
    REVISION {
        string post_id PK
        int rev PK
        text body
        string editor_id
    }
    VOTE {
        string post_id PK
        string user_id PK
        int value
    }
    TAG {
        string name PK
        int question_count
    }
    USER ||--o{ POST : writes
    POST ||--o{ REVISION : "has history"
    POST ||--o{ VOTE : receives
    POST }o--o{ TAG : tagged
```

## 5. High-level design

```mermaid
flowchart TB
    V[Visitors and search crawlers]:::client --> CDN[CDN<br/>static assets, anonymous pages]:::edge
    CDN --> WEB[Web servers<br/>server-side rendering]:::svc
    WEB --> PC[(Page and object cache)]:::cache
    WEB --> DB[(Primary SQL DB)]:::db
    DB --> RR[(Read replicas)]:::db
    WEB --> RR
    WEB --> SE[Search service]:::svc
    WEB --> EV[[Event stream]]:::queue
    EV --> WK[Workers<br/>reputation, notifications, indexing, badges]:::svc
    WK --> DB
    WK --> SE
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: qa-flow -->

### Viewing a question

```mermaid
sequenceDiagram
    participant V as Visitor
    participant C as CDN
    participant W as Web server
    participant K as Cache
    participant R as Read replica
    V->>C: GET question page
    alt anonymous and cached
        C-->>V: cached HTML
    else miss or signed in
        C->>W: request
        W->>K: question bundle
        K-->>W: miss
        W->>R: question, answers sorted, comments, users
        W->>K: store bundle for 60 s
        W-->>V: render page with user specific bits
    end
```

1. Anonymous page views are served from the CDN or page cache; signed-in users get the cached question bundle plus their own vote state.
2. Writes (posts, votes, edits) go to the primary database; cache entries for the question are invalidated or naturally expire within a minute.
3. Events from writes drive reputation, badges, notifications and search indexing asynchronously.
4. Search handles free text and tag filters; tag and list pages come from indexed queries on replicas.
5. Failure path: if the primary is down, the site goes read-only and keeps serving cached and replica reads; queued events catch up afterwards.

## 6. Deep dives

### Deep dive 1: ranking answers and questions

- Answers: accepted answer pinned (optionally), then by score; the visual above shows why confidence-adjusted ranking can beat raw score for some uses.
- "Active" and "hot" question lists use time-decayed scores (votes, answers, views) recomputed periodically.
- Store score as a column updated from votes so lists can be indexed by score.

### Deep dive 2: votes and reputation integrity

- A vote is a row keyed by (user, post); re-voting changes the row, so it is idempotent.
- Score and reputation are derived counters, updated asynchronously and recomputed periodically from vote rows to fix drift.
- Fraud: detect voting rings and serial voting (many votes from one user to another), reverse them in batch jobs; rate limit votes per user per day.
- Privileges check reputation at action time.

<!-- anim: idempotent-retry -->

### Deep dive 3: search and duplicates

- Full-text search over titles, bodies and tags with an inverted index; boost by score and answer count.
- Duplicate suggestion while typing the title: search titles (text plus embedding similarity) and show likely matches.
- Closing as duplicate links questions; the duplicate redirects readers to the canonical one, which helps SEO too.

<!-- anim: inv-index -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> W1[Web]:::svc --> D1[(SQL)]:::db
    end
    subgraph X100[100x]
      U2[Users and crawlers]:::client --> C2[CDN and page cache]:::edge --> W2[Web fleet]:::svc
      W2 --> K2[(Object cache)]:::cache
      W2 --> R2[(Replicas)]:::db
      W2 --> P2[(Primary)]:::db
      W2 --> S2[Search cluster]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Read load | Search-engine traffic | CDN, page cache, replicas |
| Hot question | Viral link | Cache with short TTL, request coalescing |
| Counters | Many votes on one post | Async counter updates |
| Search | Full-text on SQL | Dedicated search cluster |
| Write primary | Much larger scale | Shard by question id, but rarely needed |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Monolith with SQL and caches | Many microservices | The scale fits; simpler and faster |
| Server-side rendering | Client-only app | SEO and fast first paint |
| Derived counters | Recount on read | Fast pages, periodic correction |
| Short cache TTL | Exact invalidation everywhere | Simple; a minute of staleness is fine for readers |

## 9. Senior signals

- Recognises the read-heavy anonymous traffic and designs caching first.
- Right-sizes: shows a single primary with replicas is enough.
- Makes votes idempotent and counters derived with repair jobs.
- Handles ranking, duplicates and fraud.
- Uses events for reputation, notifications and indexing.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify features, traffic shape, SEO |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model |
| 15 to 25 | Read path and caching |
| 25 to 35 | Votes, reputation, ranking |
| 35 to 45 | Search, duplicates, scaling, trade-offs |

**Common mistakes:** over-engineering with sharding from day one; counting votes on every page view; no idempotency on votes; ignoring crawlers and SEO.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Questions and answers | Plus votes | Plus reputation, privileges, search, SEO |
| Estimation | None | QPS | QPS, data size, right-sizing conclusion |
| Read path | DB per view | Cache | CDN, page cache, replicas, signed-in split |
| Votes | Counter increment | Vote rows | Idempotent rows, derived counters, fraud jobs |
| Ranking | Newest | Score | Score, time decay, confidence |
| Search | SQL LIKE | Search engine | Plus duplicate detection |
| Scaling | Ignored | Replicas | Clear path to shard only when needed |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Indexing](../../concepts/02-databases/indexing.md)
- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Kafka](../../concepts/05-async-events/kafka.md)

## References

- Evan Miller, "How Not To Sort By Average Rating". https://www.evanmiller.org/how-not-to-sort-by-average-rating.html
- Nick Craver, "Stack Overflow: The Architecture - 2016 Edition". https://nickcraver.com/blog/2016/02/17/stack-overflow-the-architecture-2016-edition/
