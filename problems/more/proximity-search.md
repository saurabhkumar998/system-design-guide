# Design a proximity search service (places near me)

> Tier: More problems · Difficulty: medium · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [caching](../../concepts/04-performance/caching.md), [replication](../../concepts/03-distributing-data/replication.md), [sharding](../../concepts/03-distributing-data/sharding.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

**In one line:** given a user's location and a query like "coffee", return the best nearby places in under 100 ms, from a catalogue of hundreds of millions of places that changes slowly.

<!-- anim: ps-rings -->

## 1. Clarify requirements

**Functional**

- Search by location plus category or keywords; filters such as open now, price, rating.
- Either "within radius R" or "best K nearby"; results ranked by distance and quality.
- Place pages with details, photos, reviews.
- Owners add and edit places; changes visible within minutes.

**Non-functional**

- Reads dominate (search 100K per second at peak); writes are rare (a few per second).
- p99 under 100 ms; highly available; slightly stale results are fine.
- Works in dense cities and empty countryside.

**Out of scope:** routing and ETAs, reviews system details, ads.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Places | 200M | Index entry (id, lat, lng, cell, category) about 40 bytes → 8 GB |
| Place details | 200M × 2 KB | 400 GB in a sharded DB with a cache |
| Searches | 100K per second peak | Many in-memory index replicas |
| Edits | 5 per second | Index updated by events, no hurry |

<!-- anim: est-calc -->

## 3. API design

```text
GET /v1/search?lat=12.97&lng=77.59&q=coffee&radius_m=2000&open_now=true&limit=20&cursor=...
GET /v1/places/{id}
POST /v1/places  {name, lat, lng, categories, hours}      (owners)
PATCH /v1/places/{id}
```

## 4. Data model

```mermaid
erDiagram
    PLACE {
        string place_id PK
        string name
        float lat
        float lng
        string categories
        float rating
        int review_count
        string hours
        timestamp updated_at
    }
    GEO_INDEX {
        string cell_id PK
        string place_id PK
        string category
    }
    PLACE ||--o{ GEO_INDEX : indexed_in
```

## 5. High-level design

```mermaid
flowchart TB
    U[Apps]:::client --> LB[Load balancer]:::edge --> S[Search service]:::svc
    S --> GI[(Geo index replicas<br/>cell to place ids, in memory)]:::cache
    S --> PC[(Place details cache)]:::cache --> PDB[(Places DB, sharded by place id)]:::db
    O[Owner tools]:::client --> W[Places write service]:::svc --> PDB
    PDB --> CDC[[Change events]]:::queue --> IB[Index builder]:::svc --> GI
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ps-flow -->

### A search request

```mermaid
sequenceDiagram
    participant U as App
    participant S as Search service
    participant G as Geo index
    participant P as Details cache
    U->>S: coffee near 12.97, 77.59
    S->>G: place ids in own cell and neighbours with category coffee
    G-->>S: 140 ids, expand rings if too few
    S->>P: batch details
    S->>S: exact distance, filters, rank
    S-->>U: top 20 with cursor
```

1. The search service converts the location into a cell id (geohash, S2 or H3) at a precision chosen for the radius.
2. It reads the cell and its neighbours from the in-memory geo index; if too few results, it expands outward ring by ring.
3. It fetches details for candidates from a cache, computes exact distances, applies filters and ranks.
4. Edits go to the places DB; change events update the geo index replicas within seconds to minutes.
5. Failure path: index replicas are stateless copies; if one dies, the load balancer routes around it and a new one loads the latest snapshot plus recent changes.

## 6. Deep dives

### Deep dive 1: choosing the index

- Geohash: string prefixes, easy in any key-value store or database index; cells are rectangles of varying real size.
- Quadtree: adapts to density, good in memory; rebuilt or updated incrementally.
- S2 or H3: hierarchical cells on the sphere with good neighbour and covering functions.
- With 8 GB of index, a full copy in memory per replica is simplest; shard by region only if it outgrows memory.

<!-- anim: geohash-grid -->

### Deep dive 2: dense and sparse areas

- Fixed radius returns thousands in a city and nothing in a village; "best K, expanding rings" handles both.
- Dense cells: keep per-cell lists sorted by quality, or a quadtree that splits busy areas.
- Combine with category: key the index by (cell, category) for common categories.

<!-- anim: quadtree -->

### Deep dive 3: ranking and text

- Score = mix of distance decay, rating (with review count), open now, personal signals.
- Keyword queries ("vegan bakery") use a text index filtered by geo cells, or a search engine with geo filters.
- Cache popular (cell, query) results for a minute; most traffic repeats.

<!-- anim: inv-index -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::svc --> D1[(SQL with geo index)]:::db
    end
    subgraph X100[100x]
      S2[Search tier]:::svc --> G2[(Replicated in-memory geo index)]:::cache
      S2 --> C2[(Details cache)]:::cache --> D2[(Sharded places DB)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| DB geo queries | Read load grows | In-memory index replicas |
| Huge result sets in cities | Dense areas | K nearest with ring expansion, per-cell top lists |
| Empty results in countryside | Sparse areas | Expand until K found |
| Hot queries | Lunch time downtown | Short result caching per (cell, query) |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Full index copy per replica | Shard by region | Fits in memory; simpler, no cross-shard queries |
| Eventual index updates | Synchronous | Edits are rare and not urgent |
| K nearest | Fixed radius only | Works in every density |

## 9. Senior signals

- Separates the small geo index from the large details store.
- Handles cell edges with neighbours and density with ring expansion.
- Chooses replication over sharding for a read-heavy, small index.
- Ranks with more than distance.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify radius versus K, filters, freshness |
| 5 to 10 | Estimate index size and QPS |
| 10 to 15 | API and data |
| 15 to 25 | Geo index choice and query |
| 25 to 35 | Density, ranking, text |
| 35 to 45 | Updates, scaling, trade-offs |

**Common mistakes:** scanning lat and lng ranges with two separate indexes; forgetting neighbour cells; sharding before checking that the index fits in memory.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Nearby | Plus filters | Plus K versus radius, freshness, density |
| Estimates | None | QPS | Index size versus details size |
| Index | Lat/lng columns | Geohash | Geohash, quadtree or S2 with trade-offs |
| Edges and density | Ignored | Neighbours | Neighbours plus ring expansion |
| Ranking | Distance | Plus rating | Score with decay, quality, open now |
| Updates | Ignored | Rebuild | Change events to replicas |
| Scale | Ignored | Cache | Replicated in-memory index, result caching |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

## References

- S2 Geometry. https://s2geometry.io/
- H3 documentation. https://h3geo.org/docs/
