# Design a distributed search cluster

> Tier: Arch 75 · Difficulty: hard · Concepts: [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [sharding](../../concepts/03-distributing-data/sharding.md), [replication](../../concepts/03-distributing-data/replication.md), [storage engines](../../concepts/02-databases/storage-engines.md), [write-ahead log](../../concepts/07-storage/wal.md)

**In one line:** an Elasticsearch-like system that indexes billions of documents across many machines and answers full-text queries with ranking, filters and facets in tens of milliseconds, while new documents keep arriving.

<!-- anim: sc-tail -->

## 1. Clarify requirements

**Functional**

- Index JSON documents into named indexes with mappings (text fields analysed, keyword and numeric fields exact).
- Near-real-time search: new or updated documents searchable within about a second.
- Queries: full-text with relevance ranking, filters, sorting, aggregations (facets, counts), pagination.
- Updates and deletes by document id.
- Add capacity and rebalance without downtime.

**Non-functional**

- 5B documents, 10 TB of source data; 50K queries per second; 100K document writes per second.
- p99 query latency under 100 ms.
- No acknowledged write lost on a node failure.
- Search keeps working (possibly slower) when nodes fail.

**Out of scope:** the web crawler and ranking signals of a web search engine (see [search engine](../arch25/search-engine.md)), vector search (see [vector database](vector-database.md)).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Index size | 10 TB source, index about 1x to 1.5x | About 12 TB per copy |
| Copies | 1 primary + 2 replicas | About 36 TB on disk |
| Shard size | Keep shards 20 to 50 GB | About 300 primary shards |
| Nodes | 36 TB / 2 TB usable per node, plus headroom | About 30 data nodes |
| Query fan-out | Each query hits one copy of every shard of the index | 300 shard requests per query, unless routed |
| Shard requests | 50K queries × 300 | 15M shard-level searches per second: too many, see section 6 |

<!-- anim: est-calc -->

The last line forces design choices: fewer, larger shards per query, routing queries to a subset (by tenant or time), and caching.

## 3. API design

```text
PUT    /products                        {settings: {shards: 30, replicas: 2}, mappings: {...}}
PUT    /products/_doc/881               {title, brand, price, in_stock}      -> {result: created, version}
POST   /products/_bulk                  (newline-delimited batch of index and delete operations)
POST   /products/_search
       {query: {bool: {must: {match: {title: "wireless headphones"}}, filter: [{term: {in_stock: true}}]}},
        aggs: {brands: {terms: {field: brand}}}, size: 20, search_after: [...]}
POST   /_aliases                        (swap an alias to a new index for zero-downtime reindexing)
```

## 4. Data model

```mermaid
erDiagram
    INDEX {
        string name PK
        int primary_shards
        int replicas
        string mappings
    }
    SHARD {
        string index FK
        int shard_no PK
        string primary_node
        string replica_nodes
        string state "started, relocating, unassigned"
    }
    SEGMENT {
        string segment_id PK
        int shard_no FK
        string terms_dictionary
        string postings
        string doc_values "columnar, for sort and aggs"
        string live_docs "deletion bitmap"
    }
    CLUSTER_STATE {
        bigint version PK
        string nodes
        string routing_table
        string master_node
    }
    INDEX ||--o{ SHARD : has
    SHARD ||--o{ SEGMENT : "made of"
```

Each shard is a self-contained search engine (a Lucene index): immutable segments, each with an inverted index for text, doc values for sorting and aggregations, and a bitmap of deleted documents.

## 5. High-level design

```mermaid
flowchart TB
    C[Clients]:::client --> CO[Coordinating nodes<br/>route, scatter, merge]:::svc
    M[Master-eligible nodes x3<br/>cluster state via consensus]:::edge --> CO
    CO --> D1[(Data node 1<br/>shard 1 primary, shard 2 replica)]:::db
    CO --> D2[(Data node 2<br/>shard 2 primary, shard 3 replica)]:::db
    CO --> D3[(Data node 3<br/>shard 3 primary, shard 1 replica)]:::db
    D1 <-->|replicate| D3
    D2 <-->|replicate| D1
    M --> D1
    M --> D2
    M --> D3
    SRC[(Source of truth DB)]:::db --> ING[[CDC or ingest queue]]:::queue --> CO
    D1 -.snapshots.-> S3[(Object storage)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: sc-flow -->

### Query then fetch

```mermaid
sequenceDiagram
    participant C as Client
    participant K as Coordinator
    participant S1 as Shard 1 copy
    participant S2 as Shard 2 copy
    participant S3 as Shard 3 copy
    C->>K: search, top 20
    par query phase
        K->>S1: query, top 20 ids and scores
        K->>S2: query, top 20 ids and scores
        K->>S3: query, top 20 ids and scores
    end
    S1-->>K: 20 hits
    S2-->>K: 20 hits
    S3-->>K: 20 hits
    K->>K: merge to global top 20
    K->>S2: fetch 12 documents
    K->>S1: fetch 8 documents
    K-->>C: results and aggregations
```

1. Writes are routed to a primary shard by hashing the document id (or a routing key); the primary writes to its in-memory buffer and translog, then replicates to in-sync replicas before acknowledging.
2. Every second, a refresh makes buffered documents searchable as a new segment; background merges combine small segments and drop deleted documents.
3. Queries go to a coordinator, which sends the query phase to one copy of every relevant shard, merges the top results, then fetches the winning documents.
4. Master nodes (elected by consensus) own the cluster state: which shards live where; they reassign shards when nodes join or fail.
5. Failure path: if a data node dies, replicas are promoted to primaries and new replicas are rebuilt elsewhere from surviving copies; queries retry on other copies.

## 6. Deep dives

### Deep dive 1: segments, refresh and durability

<!-- anim: lsm-paths -->

- A shard works like an LSM tree for text: writes go to a memory buffer, are periodically written as immutable segments, and segments are merged. Immutable segments make caching easy and concurrent reads lock-free.
- Refresh (default 1 s) controls how soon writes are visible; commit (fsync of segments) is expensive and infrequent. The translog provides durability between commits and is replayed after a crash.
- Updates are delete + reinsert: the old version is marked deleted in a bitmap and purged during merges. Heavy update rates mean heavy merging.

### Deep dive 2: shard sizing, routing and the query tail

- Primary shard count is fixed at index creation (changing it means reindexing or splitting). Size shards for 20 to 50 GB; too many small shards waste memory and add fan-out, too few large ones slow recovery.
- Route by tenant or time where possible: per-tenant routing keys, or time-based indexes for logs, so a query touches only a few shards.
- A query waits for its slowest shard. Use adaptive replica selection (send to the least busy copy), hedged requests, and timeouts that return partial results with a flag.
- Deep pagination is costly (every shard returns `offset + size` results); use `search_after` cursors instead of large offsets.

### Deep dive 3: cluster management and reindexing

<!-- anim: raft -->

- Three master-eligible nodes elect a leader with a quorum; the cluster state is versioned and published to all nodes. A minority side of a network split cannot elect a master, which prevents split-brain.
- Shard allocation spreads copies across racks or zones (never two copies of a shard in one zone), balances disk use, and throttles recovery traffic.
- Mapping changes that can't be applied in place (changing an analyser) need a reindex into a new index, then an atomic alias swap so clients don't notice.
- Snapshots to object storage are the backup; the primary database (fed through CDC) remains the source of truth, so the index can always be rebuilt.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Clients]:::client --> N1[(Single node, 5 shards)]:::db
    end
    subgraph X100[100x]
      C2[Clients]:::client --> CO2[Coordinating tier]:::svc
      CO2 --> H2[(Hot data nodes, SSD)]:::db
      CO2 --> W2[(Warm data nodes, older indexes)]:::db
      M2[Dedicated masters]:::edge --> CO2
      CO2 --> RC[(Request cache)]:::cache
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Query fan-out | Hundreds of shards per query | Fewer, larger shards; routing keys; time-based indexes |
| Tail latency | Any slow node or GC pause | Adaptive replica selection, hedging, timeouts |
| Write throughput | Bulk loads, heavy updates | Bulk API, longer refresh interval, more primaries |
| Heap pressure | Huge aggregations, many shards | Doc values on disk, circuit breakers, shard limits |
| Recovery time | Large shards after node loss | Moderate shard size, throttled parallel recovery |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Document-partitioned shards | Term-partitioned index | Writes touch one shard; queries fan out but stay simple |
| Near real time (1 s refresh) | Real-time per write | Segment creation is costly; 1 s is good enough |
| Synchronous replication to in-sync copies | Async replication | No acknowledged write lost on failover |
| Search index as a derived store | Search as source of truth | Rebuildable from the database |
| Fixed primary shard count | Automatic resharding | Simpler routing; split or reindex when needed |

## 9. Senior signals

- Explains the inverted index per shard and segment lifecycle.
- Sizes shards with numbers and justifies the count.
- Describes query-then-fetch and why deep paging is expensive.
- Addresses the tail at scale with concrete techniques.
- Knows how masters prevent split-brain and how shards are allocated across zones.
- Treats the cluster as derived data with alias-based reindexing.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify data, queries, freshness, scale |
| 5 to 10 | Estimate index size, shards, fan-out |
| 10 to 15 | API and mappings |
| 15 to 23 | Shard internals: inverted index, segments, translog |
| 23 to 31 | Write path with replication, query path with scatter-gather |
| 31 to 38 | Tail latency, routing, pagination |
| 38 to 45 | Cluster management, failures, reindexing, trade-offs |

**Common mistakes:** one shard per small index (thousands of tiny shards); treating search as the source of truth; ignoring refresh vs commit; offset-based deep pagination.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Search | Plus filters, freshness | Plus aggregations, durability, rebalancing |
| Estimation | None | Data size | Shard count and fan-out math |
| Shard internals | Black box | Inverted index | Segments, refresh, translog, merges, doc values |
| Write path | Unclear | Primary writes | Routing, replication, acknowledgement rules |
| Query path | Single node | Scatter-gather | Query then fetch, pagination, ranking per shard |
| Latency | Ignored | Caching | Tail tolerance, routing, replica selection |
| Cluster | Ignored | Replicas | Masters with quorum, allocation awareness, reindex with aliases |

## 12. Concepts used

- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Storage engines](../../concepts/02-databases/storage-engines.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)

## References

- Elastic documentation, "Reading and writing documents" (replication model). https://www.elastic.co/guide/en/elasticsearch/reference/current/docs-replication.html
- Elastic documentation, "Near real-time search". https://www.elastic.co/guide/en/elasticsearch/reference/current/near-real-time.html
- Dean and Barroso, "The Tail at Scale" (Communications of the ACM). https://research.google/pubs/the-tail-at-scale/
