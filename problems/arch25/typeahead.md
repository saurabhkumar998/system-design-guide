# Design search typeahead (autocomplete)

> Tier: Arch 25 · Difficulty: medium · Concepts: [caching](../../concepts/04-performance/caching.md), [CDN](../../concepts/04-performance/cdn.md), [sharding](../../concepts/03-distributing-data/sharding.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

**In one line:** as a user types, show the ten most likely completions in under 100 ms, ranked by popularity and freshness, for billions of keystrokes a day.

<!-- anim: ta-trie -->

## 1. Clarify requirements

**Functional**

- Given a prefix, return the top k (5 to 10) query suggestions.
- Ranking by popularity, with recent trends rising quickly.
- Optional: personalisation (my past searches), multiple languages and regions, spelling tolerance.
- Filter offensive, illegal or private queries.

**Non-functional**

- Latency: under 100 ms end to end, so about 10 to 20 ms on the server.
- Scale: 500M daily users, about 10 searches each, several keystrokes per search.
- Highly available; suggestions can be minutes to an hour stale.

**Out of scope:** the search results page itself, spelling correction internals.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Searches | 500M × 10 | 5B per day |
| Suggest requests | 5B × 4 requests per search after debouncing | 20B per day, about 230k per second, 700k at peak |
| Distinct queries kept | Top 100M queries × 30 B | 3 GB of strings |
| Trie with top-10 lists | Prefix nodes × 10 ids | Tens of GB: shard or compress |
| Log volume | 5B × 100 B | 500 GB per day for the builder |

Most of the 700k per second should never reach the servers: short, popular prefixes are cached in the browser and at the CDN.

## 3. API design

```text
GET /v1/suggest?q=sys&lang=en&region=IN&limit=10
-> 200 Cache-Control: public, max-age=300
   {"q": "sys", "suggestions": ["system design", "system of a down", …], "version": 128}
```

The response for a prefix is the same for everyone in a language and region, so it is cacheable. Personalised suggestions come from a separate small call (or are merged on the client) so they don't break caching.

## 4. Data model

```mermaid
erDiagram
    QUERY_STATS {
        string query PK
        string lang_region PK
        double score "decayed count"
        timestamp last_seen
        bool blocked
    }
    TRIE_NODE {
        string prefix PK
        string top_k "query ids sorted by score"
        string children
    }
    TRIE_SNAPSHOT {
        int version PK
        string shard
        string object_url
    }
    QUERY_STATS ||--o{ TRIE_NODE : feeds
```

The serving structure is a trie (or a sorted array of prefixes with binary search, or a finite-state transducer) where **every node stores its precomputed top-k list**, so a lookup never searches a subtree. It is built offline and shipped as immutable snapshots.

## 5. High-level design

```mermaid
flowchart TB
    U[Browser or app<br/>debounce, local cache]:::client --> CDN[CDN edge cache<br/>popular prefixes]:::cache
    CDN --> LB[Load balancer]:::edge
    LB --> S1[Suggest servers<br/>trie snapshot in memory,<br/>sharded by prefix]:::svc
    U -.completed searches.-> LOG[[Query log stream]]:::queue
    LOG --> AGG[Aggregator<br/>windowed counts, decay, filters]:::svc
    AGG --> QS[(Query stats)]:::db
    QS --> BLD[Trie builder]:::svc
    BLD --> SNAP[(Snapshot store)]:::db
    SNAP -.load new version.-> S1
    TR[Trending detector]:::svc -.hot patches.-> S1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ta-flow -->

### Keystroke path

```mermaid
sequenceDiagram
    participant U as Client
    participant C as CDN
    participant S as Suggest server
    U->>U: typed sys, wait 50 ms, cancel older request
    U->>C: GET suggest q=sys
    alt cached at edge
        C-->>U: suggestions
    else miss
        C->>S: GET suggest q=sys
        S->>S: walk trie to sys, read top 10
        S-->>C: suggestions, max-age 300
        C-->>U: suggestions
    end
```

1. The client debounces keystrokes, cancels stale requests, and caches answers locally (typing backspace re-uses them).
2. The CDN answers popular prefixes; misses go to suggest servers, sharded by prefix range and replicated.
3. A server walks its in-memory trie and returns the stored top-k list in microseconds.
4. Offline, completed searches are counted with time decay and filtered; a builder produces a new trie snapshot every hour or so; servers swap it in atomically.
5. Failure path: if a suggest shard is down, the client simply shows nothing or cached results; typeahead degrades gracefully rather than blocking search.

## 6. Deep dives

### Deep dive 1: the data structure

| Option | Lookup | Memory | Notes |
| --- | --- | --- | --- |
| Trie with top-k at each node | O(prefix length) | High; compress single-child chains | The classic answer |
| Sorted prefixes + binary search | O(log n) | Compact | Easy to shard by range |
| Finite-state transducer (Lucene) | O(prefix length) | Very compact | Used by Elasticsearch completion suggester |
| Database `LIKE 'sys%'` | Index range scan | N/A | Fine at small scale, too slow per keystroke at large scale |

Storing top-k at each node trades memory and build time for constant query time. Updates happen only at build time, so concurrency is simple: immutable snapshots.

### Deep dive 2: ranking and freshness

- Score = decayed count: `score = Σ count × e^(−age/τ)`, recomputed per window. A small τ makes trends rise quickly.
- A streaming job (sliding windows) detects sudden spikes ("earthquake chennai") and patches them into servers between full builds.

<!-- anim: stream-windows -->

- Personalisation: blend the global list with the user's own recent queries on the client or in a thin service.
- Safety: blocklists and classifiers before anything enters the trie; never suggest a query seen from only a handful of users (privacy).

### Deep dive 3: scaling the serving tier

- Sharding by prefix: by first letter is skewed (many "s"), so shard by ranges chosen from the actual distribution of traffic, or by hash of a 2-character prefix.
- Replicate each shard for read throughput and availability.
- Caching layers: browser, CDN (short max-age), and server-side for the hottest prefixes. Very short prefixes (one or two characters) can be shipped inside the app.

<!-- anim: cache-sim -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Client]:::client --> D1[(SQL with LIKE prefix index)]:::db
    end
    subgraph X100[100x]
      U2[Client with debounce]:::client --> C2[CDN]:::cache --> S2[Sharded trie servers]:::svc
      L2[[Query logs]]:::queue --> B2[Hourly builder + trend patches]:::svc --> S2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Request rate | Every keystroke | Debounce, client cache, CDN |
| Trie memory | Hundreds of millions of queries | Prune rare queries, compress, shard |
| Skewed shards | First-letter sharding | Traffic-based ranges |
| Stale trends | Hourly builds | Streaming trend patches |
| Bad suggestions | Offensive or private queries | Filters, minimum user counts |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Precomputed top-k per node | Search subtree at query time | Constant, tiny query time |
| Offline snapshots | Update trie on every search | Simple, immutable, cache-friendly |
| Global cacheable response + separate personal call | Fully personalised response | Keeps CDN hit ratio high |
| Hourly builds + trend patches | Real-time counts only | Cheap with acceptable freshness |

## 9. Senior signals

- Reduces load before scaling servers: debounce, client cache, CDN.
- Stores top-k at each node and explains why.
- Separates the offline build pipeline from the online serving path.
- Handles freshness with decay and trend detection.
- Mentions safety and privacy filtering.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify k, latency, freshness, personalisation |
| 5 to 10 | Estimate requests per second and trie size |
| 10 to 15 | API and cacheability |
| 15 to 25 | Data structure: trie with top-k |
| 25 to 33 | Offline pipeline: logs, aggregation, build, swap |
| 33 to 40 | Sharding, replication, caching layers |
| 40 to 45 | Trends, personalisation, filtering |

**Common mistakes:** querying the database per keystroke; searching the subtree at request time; updating the trie online with locks; ignoring caching.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Prefix match | Plus ranking | Plus latency, freshness, filtering |
| Estimation | None | Requests per second | Plus trie size and log volume |
| Data structure | SQL LIKE | Trie | Trie with precomputed top-k, compression |
| Build pipeline | Ignored | Batch counts | Decay, filters, snapshots, atomic swap |
| Serving | One server | Replicas | Traffic-based shards, replicas |
| Load reduction | Ignored | Server cache | Debounce, client cache, CDN |
| Freshness | Ignored | Rebuild often | Streaming trend patches |

## 12. Concepts used

- [Caching](../../concepts/04-performance/caching.md)
- [CDN](../../concepts/04-performance/cdn.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

## References

- Elasticsearch documentation, "Completion suggester". https://www.elastic.co/guide/en/elasticsearch/reference/current/search-suggesters.html
- McCandless, "Using Finite State Transducers in Lucene", 2010. https://blog.mikemccandless.com/2010/12/using-finite-state-transducers-in.html
- LinkedIn Engineering, "Cleo: the open source technology behind LinkedIn's typeahead search". https://engineering.linkedin.com/open-source/cleo-open-source-technology-behind-linkedins-typeahead-search
