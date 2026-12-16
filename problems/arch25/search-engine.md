# Design a web search engine

> Tier: Arch 25 · Difficulty: hard · Concepts: [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [sharding](../../concepts/03-distributing-data/sharding.md), [Bloom filter](../../concepts/08-specialised/bloom-filter.md), [distributed file systems](../../concepts/07-storage/distributed-file-systems.md), [caching](../../concepts/04-performance/caching.md)

**In one line:** crawl billions of web pages, build an inverted index over them, and answer any keyword query with the ten most relevant pages in a few hundred milliseconds.

<!-- anim: se-flow -->

## 1. Clarify requirements

**Functional**

- Crawl the web politely, keep pages fresh, skip duplicates and spam.
- Index text, titles, anchors and links.
- Answer keyword queries with ranked results, snippets and pagination.
- Optional: spelling suggestions, phrase queries, filters (language, date).

**Non-functional**

- Corpus: 10 billion pages indexed (out of far more discovered).
- Queries: 100k per second at peak; p99 under 300 ms.
- Freshness: news within minutes, popular pages daily, long tail weekly or monthly.
- Highly available: partial results are better than no results.

**Out of scope:** ads, image and video search, the full ranking model (cover the architecture of ranking, not the features list).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Raw pages | 10B × 100 KB | 1 PB of HTML (compressed about 250 TB) |
| Extracted text | 10B × 10 KB | 100 TB |
| Inverted index | About 30% of text size | About 30 TB, replicated several times |
| Crawl rate | 10B refreshed every 10 days on average | About 12k pages per second, roughly 10 Gbit/s |
| Serving shards | 30 TB ÷ 100 GB in memory per shard | About 300 shards × replicas for 100k QPS |

<!-- anim: se-tail -->

## 3. API design

```text
GET /search?q=cheap+flights+goa&page=1&lang=en
-> {results: [{url, title, snippet, rank_features?}], next_page, spelling: "…"}

# Internal
frontier.next(host_budget)        -> URLs to crawl
index.search(shard, terms, k)     -> local top-k with scores
doc.snippet(doc_id, terms)        -> highlighted text
```

## 4. Data model

```mermaid
erDiagram
    URL_RECORD {
        string url_hash PK
        string url
        float priority
        timestamp last_crawled
        timestamp next_crawl
        string content_fingerprint "SimHash"
    }
    DOCUMENT {
        bigint doc_id PK
        string url
        string title
        string text
        float page_rank
        string lang
    }
    POSTING_LIST {
        string term PK
        int shard PK
        string doc_ids "sorted, delta-encoded"
        string positions
        string term_frequencies
    }
    DOCUMENT ||--o{ POSTING_LIST : appears_in
```

The index is **partitioned by document**: each shard holds a full inverted index for its own subset of documents. Posting lists are sorted by doc id and compressed (delta plus variable-byte encoding), so intersecting lists is a fast merge.

<!-- anim: inv-index -->

## 5. High-level design

```mermaid
flowchart TB
    subgraph Crawl[Crawl and index, offline]
      FR[[URL frontier<br/>priority queues per host]]:::queue --> CR[Crawler fleet<br/>robots.txt, DNS cache]:::svc
      CR --> DS[(Document store<br/>distributed file system)]:::db
      CR -->|new links via seen filter| FR
      DS --> IX[Indexing pipeline<br/>parse, dedupe, link graph, PageRank]:::svc
      IX --> SEG[(Index segments per shard)]:::db
    end
    subgraph Serve[Serve queries, online]
      U[Users]:::client --> FE[Front end + result cache]:::cache
      FE --> AG[Aggregators]:::svc
      AG --> SH[Index shards x replicas<br/>in memory]:::svc
      AG --> RK[Re-ranking model]:::svc
      AG --> SN[Snippet servers]:::svc
    end
    SEG -.deploy new segments.-> SH
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Query path

```mermaid
sequenceDiagram
    participant U as User
    participant F as Front end
    participant A as Aggregator
    participant S as Index shards
    participant R as Re-ranker
    participant N as Snippet servers
    U->>F: q = cheap flights goa
    F->>F: result cache lookup
    F->>A: normalised query
    A->>S: scatter to every shard (one replica each)
    S-->>A: local top 100 with scores
    A->>A: merge, skip shards past deadline
    A->>R: top 1000 candidates
    R-->>A: final order
    A->>N: snippets for top 10
    N-->>A: snippets
    A-->>U: page of results
```

1. Query understanding: normalise, spell-check, expand synonyms; check the result cache (popular queries repeat a lot).
2. Scatter: the aggregator sends the query to one replica of every shard.
3. Each shard intersects posting lists, scores with a cheap function (BM25 plus static quality like PageRank) and returns its local top results.
4. Gather and re-rank: merge, then apply an expensive learned model to the top candidates; fetch snippets for the final ten.
5. Failure path: a slow or dead shard is skipped after the deadline (results are slightly incomplete); hedged requests to another replica cut tail latency.

## 6. Deep dives

### Deep dive 1: the crawler

- **Frontier:** priority (importance, change rate) plus politeness: one queue per host, a minimum delay between requests, respect `robots.txt` and crawl-delay.
- **Seen URLs:** billions of URLs; a Bloom filter or a sharded key-value set to avoid re-queueing.
- **Duplicates:** normalise URLs; near-duplicate pages caught by SimHash fingerprints.
- **Traps and spam:** cap depth and pages per host, detect infinite calendars, demote link farms.
- **Freshness:** re-crawl schedule learned per page from how often it changed before; news sites via sitemaps and feeds.

<!-- anim: bloom-play -->

### Deep dive 2: index partitioning and updates

| Partition by | Query cost | Update cost | Used for |
| --- | --- | --- | --- |
| Document | Every shard sees every query | Local to a shard | Web search engines, Elasticsearch |
| Term | Only shards for the query's terms | Each document touches many shards | Rare; posting lists for common terms are huge |

- Indexes are built as immutable segments (batch for the bulk, small real-time segments for fresh pages) and merged in the background, the same idea as an LSM tree.
- Tiering: a small, very high quality tier is searched first; the long tail tier only if needed.

### Deep dive 3: ranking in stages

- Stage 1 (per shard, cheap): term matching, BM25, static scores; returns hundreds of candidates per shard.
- Stage 2 (aggregator, expensive): learning-to-rank model with hundreds of features: click signals, freshness, location, authority.
- Static quality (PageRank over the link graph) is computed offline with iterative batch jobs.
- Result caches help a lot (query popularity is skewed), with invalidation by time.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One Elasticsearch cluster<br/>few shards]:::svc
    end
    subgraph X100[100x]
      F2[Front ends + result cache]:::cache --> A2[Aggregator tree]:::svc --> S2[Thousands of shard replicas<br/>tiered index]:::svc
      C2[Crawler fleet + frontier]:::svc --> P2[Batch + real-time indexing]:::svc --> S2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Tail latency | Hundreds of shards per query | Hedging, deadlines, multi-level aggregation |
| Query load | 100k QPS × every shard | More replicas, result caching, tiered index |
| Crawl politeness | Big sites, small servers | Per-host queues and budgets |
| Freshness | Batch rebuilds take hours | Real-time segments for new and changed pages |
| Index size | Billions of documents | Compression, tiering, pruning low-value pages |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Document-partitioned index | Term-partitioned | Balanced load, local updates |
| Two-stage ranking | One expensive model everywhere | Cost: expensive model only on top candidates |
| Partial results past deadline | Wait for every shard | Latency beats completeness |
| Immutable segments + merges | In-place index updates | Simple concurrency, compression |

## 9. Senior signals

- Separates offline crawl and index from online serving with their own scale numbers.
- Explains politeness, dedupe and freshness in the crawler.
- Chooses document partitioning and explains the scatter-gather cost.
- Talks about tail latency with fan-out and how to cut it.
- Describes staged ranking rather than one formula.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify corpus size, QPS, freshness, latency |
| 5 to 10 | Estimate storage, index size, crawl rate, shards |
| 10 to 20 | Crawler: frontier, politeness, dedupe |
| 20 to 28 | Indexing: inverted index, segments, partitioning |
| 28 to 38 | Query serving: scatter-gather, ranking stages, caching |
| 38 to 45 | Tail latency, freshness, trade-offs |

**Common mistakes:** one giant database with LIKE queries; ignoring crawl politeness; term partitioning without discussing hot terms; waiting for every shard.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Search pages | Plus crawl | Plus freshness, latency, scale |
| Estimation | None | Storage | Plus crawl rate, index size, shards |
| Crawler | Fetch loop | Queue | Politeness, seen filter, dedupe, re-crawl policy |
| Index | Ignored | Inverted index | Partitioning choice, segments, compression |
| Query serving | One server | Shards | Scatter-gather, deadlines, caching |
| Ranking | Ignored | TF-IDF | Multi-stage with static quality and learned model |
| Tail latency | Ignored | Named | Hedging, tiers, partial results |

## 12. Concepts used

- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Bloom filter](../../concepts/08-specialised/bloom-filter.md)
- [Distributed file systems](../../concepts/07-storage/distributed-file-systems.md)
- [Caching](../../concepts/04-performance/caching.md)

## References

- Brin and Page, "The Anatomy of a Large-Scale Hypertextual Web Search Engine", 1998. http://infolab.stanford.edu/~backrub/google.html
- Dean and Barroso, "The Tail at Scale", CACM 2013. https://research.google/pubs/the-tail-at-scale/
- Manning, Raghavan, Schütze, "Introduction to Information Retrieval", 2008. https://nlp.stanford.edu/IR-book/
- Manku, Jain, Das Sarma, "Detecting Near-Duplicates for Web Crawling", WWW 2007. https://research.google/pubs/detecting-near-duplicates-for-web-crawling/
