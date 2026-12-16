# Design a vector database

> Tier: Arch 75 · Difficulty: hard · Concepts: [vector search and ANN](../../concepts/08-specialised/vectors-ann.md), [storage engines](../../concepts/02-databases/storage-engines.md), [sharding](../../concepts/03-distributing-data/sharding.md), [write-ahead log](../../concepts/07-storage/wal.md), [replication](../../concepts/03-distributing-data/replication.md)

**In one line:** a database that stores billions of embedding vectors with metadata and returns the k most similar to a query vector in milliseconds, with filters, fresh writes, deletes and multi-tenancy.

<!-- anim: vdb-filter -->

## 1. Clarify requirements

**Functional**

- Collections with a fixed dimension and distance metric (cosine, dot product, L2).
- Upsert and delete vectors by id, with metadata (tenant, language, date, tags).
- Query: top k nearest to a vector, with metadata filters; optionally hybrid with keyword scores.
- Tunable recall versus latency per query.

**Non-functional**

- 1B vectors of 768 dimensions; 10K queries per second; p99 under 50 ms at recall@10 of 0.95 or better.
- Writes searchable within a few seconds; 5K upserts per second.
- Durable, replicated, horizontally scalable; cost matters (memory is the main expense).

**Out of scope:** producing embeddings (callers bring vectors), full-text engine internals.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Raw vectors | 1B × 768 × 4 bytes (float32) | About 3 TB |
| HNSW graph links | 1B × 32 links × 4 bytes | About 128 GB |
| With product quantisation | 768 dims → 96 bytes per vector | About 100 GB, fits in RAM across a few nodes |
| Brute force per query | 1B × 768 multiply-adds | About 0.8 trillion operations: far too slow, so an index is required |
| Shards | 50M vectors per shard | 20 shards × 2 or 3 replicas |

<!-- anim: ann-ivf -->

## 3. API design

```text
PUT    /collections/{c}            {dim: 768, metric: cosine, index: {type: hnsw, m: 16}}
POST   /collections/{c}/upsert     {points: [{id, vector, metadata}]}
POST   /collections/{c}/delete     {ids | filter}
POST   /collections/{c}/query      {vector, k: 10, filter: {tenant: "acme", lang: "en"}, ef: 128}
       -> [{id, score, metadata}]
GET    /collections/{c}/stats
```

## 4. Data model

```mermaid
erDiagram
    COLLECTION {
        string name PK
        int dim
        string metric
        string index_params
    }
    SEGMENT {
        string segment_id PK
        string collection FK
        int shard
        string state "growing, sealed, compacting"
        string index_file
        int vector_count
    }
    POINT {
        string id PK
        string segment_id FK
        blob vector
        string metadata
        bool deleted "tombstone"
    }
    COLLECTION ||--o{ SEGMENT : contains
    SEGMENT ||--o{ POINT : holds
```

## 5. High-level design

```mermaid
flowchart TB
    CL[Clients]:::client --> RT[Query routers<br/>fan out and merge]:::edge
    RT --> META[(Metadata service<br/>collections, shard map)]:::db
    RT --> Q1[Query nodes shard 1<br/>HNSW in memory]:::svc
    RT --> Q2[Query nodes shard 2]:::svc
    CL --> WR[Write path]:::edge --> LOG[[WAL per shard]]:::queue
    LOG --> Q1
    LOG --> IB[Index builders<br/>seal and build segments]:::svc
    IB --> OS[(Object storage<br/>segments and indexes)]:::db
    OS --> Q1
    OS --> Q2
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: vdb-flow -->

### A query across shards

```mermaid
sequenceDiagram
    participant C as Client
    participant R as Router
    participant S1 as Shard 1
    participant S2 as Shard 2
    C->>R: query vector, k 10, filter tenant acme
    par fan out
        R->>S1: search k 10, ef 128
        R->>S2: search k 10, ef 128
    end
    S1-->>R: 10 candidates with distances
    S2-->>R: 10 candidates with distances
    R->>R: merge, apply tombstones, take best 10
    R-->>C: ids, scores, metadata
```

1. Writes go to a per-shard WAL, then into a small growing segment that is searched by brute force.
2. When a segment fills, index builders seal it, build an HNSW (or IVF-PQ) index and upload it to object storage; query nodes load it.
3. Queries fan out to shards; each searches its sealed segments with the index and its growing segment exactly, then the router merges the top k.
4. Deletes are tombstones applied at query time and removed during compaction, which merges small segments and rebuilds indexes.
5. Failure path: replicas of each shard serve queries; if a query node dies, another replica loads the same segments from object storage and replays the WAL tail.

## 6. Deep dives

### Deep dive 1: choosing the index

- HNSW: a layered proximity graph. High recall and low latency, but memory-heavy and slower to build; supports incremental inserts.
- IVF: cluster vectors into lists; search only the nearest lists (nprobe). Cheaper memory, needs training, recall depends on nprobe.
- Product quantisation compresses vectors (for example 3 KB to 96 bytes) at some accuracy cost; re-rank the top candidates with full vectors from SSD.
- Disk-based graph indexes (DiskANN style) keep the graph on SSD and compressed vectors in RAM for billion-scale at lower cost.
- Tune per query: higher ef or nprobe gives better recall and more latency.

### Deep dive 2: filters

- Post-filtering (search, then drop non-matching) returns too few results when the filter is selective.
- Pre-filtering (filter, then exact search) is perfect for small matching sets but slow for large ones.
- Filter-aware search (skip non-matching nodes during the graph walk, keep going until k matches) plus a planner that picks brute force when few rows match is the practical answer.
- Multi-tenancy: partition by tenant so a tenant's queries touch only its data; small tenants share segments with a tenant filter.

### Deep dive 3: freshness, deletes and updates

- Indexes like HNSW degrade with many deletes; tombstones plus periodic rebuilds keep recall up.
- Updates are delete plus insert.
- Read-your-writes: a query can include a sequence number to make the shard wait until its WAL has applied that write.
- Embedding model changes require re-embedding everything into a new collection and switching over, since vectors from different models are not comparable.

<!-- anim: lsm-paths -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[App]:::client --> P1[(Postgres with vector extension)]:::db
    end
    subgraph X100[100x]
      C2[Apps]:::client --> R2[Routers]:::edge --> S2[Sharded query nodes, replicas]:::svc
      W2[[WAL]]:::queue --> B2[Index builders]:::svc --> O2[(Object storage segments)]:::db --> S2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Memory | Billions of float32 vectors | Quantisation, disk-based graphs, re-rank from SSD |
| Fan-out tail latency | Many shards | Replicas, hedged requests, tenant-based routing |
| Index build time | Large segments | Separate builders, build off the query path |
| Selective filters | Small matching sets | Filter-aware search, query planner |
| Deletes | Heavy churn | Tombstones and compaction |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Approximate search | Exact search | Exact is too slow at this scale; recall 0.95 is acceptable |
| Segments plus WAL | One mutable index | Fast writes, immutable indexes, simple recovery |
| Storage and compute separated | Data only on query nodes | Fast node replacement and scaling |
| Quantised vectors in RAM | Full vectors in RAM | Cost; re-rank restores accuracy |
| Planner for filters | Single filter strategy | No one strategy works for all selectivities |

## 9. Senior signals

- Sizes memory and shows why an index and compression are needed.
- Compares HNSW, IVF and PQ and names the recall-latency knob.
- Explains the filtering problem and offers a planner.
- Designs writes with WAL, segments and background index builds.
- Handles deletes, compaction and embedding model migrations.
- Measures recall against brute force on samples, not just latency.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scale, dimension, recall target, filters, freshness |
| 5 to 10 | Estimate memory and compute |
| 10 to 15 | API and data model |
| 15 to 25 | Index choice and segment architecture |
| 25 to 33 | Filters and multi-tenancy |
| 33 to 40 | Writes, deletes, freshness |
| 40 to 45 | Scaling and trade-offs |

**Common mistakes:** brute force at a billion; ignoring memory cost; post-filter only; forgetting deletes degrade graphs; no recall measurement.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store vectors | Plus top-k | Plus filters, freshness, recall target |
| Estimation | None | Data size | Memory with index and quantisation, shards |
| Index | Brute force | Names one ANN | Compares, tunes recall, re-ranks |
| Write path | Direct inserts | Batched | WAL, segments, background builds, compaction |
| Filters | Ignored | Post-filter | Planner with filter-aware search |
| Distribution | One node | Shards | Fan-out merge, replicas, tenant routing |
| Operations | Ignored | Backups | Recall monitoring, model migration |

## 12. Concepts used

- [Vector search and ANN](../../concepts/08-specialised/vectors-ann.md)
- [Storage engines](../../concepts/02-databases/storage-engines.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Replication](../../concepts/03-distributing-data/replication.md)

## References

- Malkov and Yashunin, "Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs". https://arxiv.org/abs/1603.09320
- Meta AI, "Faiss: a library for efficient similarity search". https://github.com/facebookresearch/faiss
