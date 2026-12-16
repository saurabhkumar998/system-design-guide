# Design mentions and tagging

> Tier: More problems · Difficulty: easy · Concepts: [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [message queues](../../concepts/05-async-events/message-queues.md), [caching](../../concepts/04-performance/caching.md), [indexing](../../concepts/02-databases/indexing.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** let people @mention users and #tag topics in posts and comments, with fast suggestions while typing, links that survive renames, notifications for the people mentioned, and pages that list everything with a given tag.

<!-- anim: mt-parse -->

## 1. Clarify requirements

**Functional**

- Typing @ shows matching people (friends first); typing # suggests popular tags.
- Mentions become links to profiles; tags become links to tag pages.
- Mentioned users get notified; they can see "posts mentioning me".
- Tag pages list recent and top posts with that tag; tag counts.
- Users can restrict who may mention or tag them; editing a post updates mentions.

**Non-functional**

- 200M posts a day, 30% with mentions or tags.
- Suggestions under 100 ms while typing.
- Notifications within seconds; no spam floods.
- Links stay correct when users rename themselves.

**Out of scope:** photo tagging of faces, trending topic detection (see [trending topics](trending-topics.md)).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Posts with entities | 200M × 30% | 60M a day, about 700 per second |
| Mention rows | 60M × 1.5 | 90M a day into the mention index |
| Typeahead requests | Users typing @ or # | Tens of thousands per second, debounced |
| Tag index | 10B posts × 1 tag × 16 bytes | About 160 GB of postings |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/suggest/mentions?q=as&context=post|comment   -> [{user_id, handle, name, avatar}]
GET  /v1/suggest/tags?q=sys                             -> [{tag, post_count}]
POST /v1/posts {text, entities: [{type: mention, start, end, user_id} | {type: hashtag, start, end, tag}]}
GET  /v1/me/mentions?cursor=
GET  /v1/tags/{tag}/posts?sort=recent|top&cursor=
```

## 4. Data model

```mermaid
erDiagram
    POST {
        bigint post_id PK
        bigint author_id
        text body
        string entities "type, start, end, user_id or tag"
    }
    MENTION {
        bigint mentioned_user_id PK
        bigint post_id PK
        timestamp created_at
    }
    TAG_POST {
        string tag PK
        bigint post_id PK
        timestamp created_at
    }
    TAG {
        string tag PK
        bigint post_count
        bool blocked
    }
    MENTION_SETTINGS {
        bigint user_id PK
        string allow "everyone, following, nobody"
    }
    POST ||--o{ MENTION : creates
    POST ||--o{ TAG_POST : creates
```

## 5. High-level design

```mermaid
flowchart TB
    C[Composer]:::client --> TA[Typeahead service]:::svc
    TA --> PI[(Per-user contact prefix index)]:::cache
    TA --> GI[(Global user and tag prefix index)]:::cache
    C --> PS[Post service<br/>parse, validate, resolve]:::svc
    PS --> PDB[(Posts)]:::db
    PS --> MI[(Mention index<br/>by mentioned user)]:::db
    PS --> TI[(Tag index<br/>by tag, time)]:::db
    PS --> EV[[Post events]]:::queue
    EV --> NT[Notification service<br/>privacy, dedupe, limits]:::svc
    EV --> CNT[Tag counters]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

<!-- anim: mt-flow -->

### Rendering a post

```mermaid
sequenceDiagram
    participant R as Reader
    participant P as Post service
    participant U as User cache
    R->>P: get post 991
    P-->>R: text and entities with user ids
    R->>U: current handles for user ids
    U-->>R: u_1001 is asha_codes
    R->>R: render links at stored positions
```

1. While typing, the typeahead service suggests people from the author's own contacts first (a small per-user prefix index), then the global index.
2. On posting, the server parses the text, checks each mention's user id against privacy settings and blocks, and stores the text with entity ranges.
3. Mention and tag rows are written to indexes keyed by mentioned user and by tag.
4. Events drive notifications (deduplicated, rate limited) and tag counters.
5. Rendering resolves user ids to current handles, so renames never break links.
6. Failure path: if notifications lag, mentions still appear in the post; if the typeahead is down, typing still works and the server resolves exact handles on submit.

## 6. Deep dives

### Deep dive 1: parsing and storing

- Store text plus entity ranges with ids (as in the visual); counting positions in Unicode code points consistently on all clients.
- Normalise tags (case, Unicode normalisation) so #SystemDesign and #systemdesign match; keep the display form.
- Edits: diff old and new entities; notify only newly mentioned users; remove index rows for removed ones.

### Deep dive 2: typeahead

- Per-user index: the people you follow and interact with, ranked by closeness; small enough to cache per user.
- Global index: a prefix trie or search index on handles and names, ranked by popularity.
- Debounce on the client and cache results for repeated prefixes.

<!-- anim: ta-trie -->

### Deep dive 3: abuse and privacy

- Respect settings (who can mention me) and blocks at submit time and again at notification time.
- Limit mentions per post and per author per hour; collapse many notifications into one.
- Tags can be blocked (harmful content) or have warnings; tag pages hide posts from private accounts.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[App]:::client --> D1[(Posts with LIKE queries for tags)]:::db
    end
    subgraph X100[100x]
      C2[Apps]:::client --> T2[Typeahead with per-user cache]:::svc
      C2 --> P2[Post service]:::svc --> I2[(Mention and tag indexes)]:::db
      P2 --> Q2[[Events]]:::queue --> N2[Notifications]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Tag queries | LIKE scans | Tag index partitioned by tag and time |
| Hot tags | Major events | Split postings by time buckets, cache first pages |
| Mention spam | Mass mentions | Limits, collapse, privacy settings |
| Typeahead load | Every keystroke | Debounce, client cache, per-user index |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Entities with ids | Raw handles in text | Survives renames, unambiguous |
| Separate indexes | Search text at read | Fast "mentions of me" and tag pages |
| Async notifications | Synchronous | Post latency |

## 9. Senior signals

- Stores ids and positions, not handles.
- Builds two-level typeahead (personal then global).
- Handles edits, privacy and spam.
- Indexes mentions and tags for fast reads.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify mentions, tags, privacy |
| 5 to 10 | Estimate |
| 10 to 15 | API and data model |
| 15 to 25 | Parse, store, index |
| 25 to 35 | Typeahead |
| 35 to 45 | Notifications, abuse, scaling |

**Common mistakes:** storing handles; searching text for tags at read time; notifying on every edit; ignoring blocks.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Links in text | Plus notify | Plus privacy, edits, tag pages |
| Storage | Raw text | Entities | Entities with ids, normalised tags |
| Indexes | None | Tag table | Mention and tag indexes by key and time |
| Typeahead | Global search | Prefix index | Personal then global, debounced |
| Notifications | Synchronous | Queue | Deduped, limited, privacy rechecked |
| Edits | Ignored | Re-notify | Diff-based |
| Scale | Ignored | Cache | Hot tag buckets, caches |

## 12. Concepts used

- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Indexing](../../concepts/02-databases/indexing.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Unicode Consortium, "UAX #15: Unicode Normalization Forms". https://unicode.org/reports/tr15/
