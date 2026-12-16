# Geospatial indexing: geohash, quadtree, S2

> Module 8: Specialised systems and operations · Depth: standard · Used in: ride sharing (nearby drivers), proximity service (Yelp-style), food delivery, maps, location-based ads, friends nearby

**In one line:** to find things near a point quickly, map two-dimensional locations onto cells that a normal index can search: geohash and S2 turn a location into a sortable string or number, and a quadtree splits space more finely where points are dense.

<!-- anim: geohash-grid -->

## 1. The problem it solves

"Find drivers within 2 km of me" sounds simple. A naive query (`WHERE lat BETWEEN … AND lng BETWEEN …`) can use an index on only one column well, so it scans a long strip of the map, and computing distances to millions of points per request is far too slow. A ride-sharing app has hundreds of thousands of drivers updating their location every few seconds and many thousands of searches per second. We need an index where "near in space" becomes "near in the index".

## 2. Intuition

Postal codes. The country is divided into regions, each region into districts, each district into neighbourhoods, and the code gets one character more specific each time. Two addresses whose codes share a long prefix are close. To find shops near you, look up your code and its neighbours, not the whole country. A quadtree is the same idea but smarter: crowded cities get many small districts, while an empty desert stays one big district.

## 3. How it works

### Geohash

- Alternately split longitude and latitude in half, writing 1 for the upper half and 0 for the lower. Interleave the bits and encode each 5 bits as a base-32 character.
- Each extra character makes the cell 32 times smaller. 5 characters is about 4.9 km × 4.9 km; 6 is about 1.2 km × 0.6 km; 7 is about 150 m.
- Points sharing a prefix are in the same cell, so a normal B-tree or a key-value store can search by prefix: `WHERE geohash LIKE 'tdr1v%'`.
- **Edge problem:** two points a few metres apart can be on opposite sides of a cell boundary with completely different prefixes. Always query the cell **plus its 8 neighbours**, then filter by exact distance.

### Quadtree

- Start with one square covering the area. When a cell holds more than N points, split it into four quadrants. Repeat.
- Dense areas get deep, small cells; sparse areas stay shallow. Usually held in memory (a few hundred MB for millions of points) and rebuilt or updated as points move.
- To search, find the leaf containing the point, then expand to neighbouring leaves until you have enough candidates.

<!-- anim: quadtree -->

### S2 and H3

- **S2 (Google):** projects the sphere onto the six faces of a cube and orders cells along a Hilbert curve, giving 64-bit cell ids at 30 levels. Cells are close to square everywhere on Earth, a region can be covered by a set of cell ranges, and neighbours are cheap to compute. Used by Google Maps, Foursquare and MongoDB.
- **H3 (Uber):** a hierarchical grid of hexagons. Every neighbour of a hexagon is the same distance away, which is ideal for surge pricing, demand heat maps and smoothing.

### Diagram: nearby drivers

```mermaid
flowchart TB
    D[Driver apps<br/>location every 4 s]:::client --> LS[Location service]:::svc
    LS --> R[(Redis GEO or in-memory grid<br/>cell id to drivers)]:::cache
    LS -.history.-> K[Kafka: location stream]:::queue --> TS[(Trip history store)]:::db
    RIDER[Rider app]:::client --> MS[Matching service]:::svc
    MS -->|cells around rider: own + 8 neighbours| R
    R -->|candidate drivers| MS
    MS --> ETA[ETA service<br/>road network]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Workflow: find the 5 nearest drivers

1. Compute the rider's cell at a precision near the search radius (for 2 km, geohash length 5 or an S2 level around 13).
2. Collect drivers in that cell and its 8 neighbours.
3. If fewer than 5 candidates, widen to a coarser level and repeat.
4. Compute the exact (haversine) distance to each candidate and keep the closest, then ask the ETA service for road travel times, since straight-line distance across a river is misleading.
5. Drivers' locations update every few seconds: delete from the old cell and add to the new one, or simply let entries expire with a TTL.

## 4. Variants and trade-offs

| Approach | Strengths | Weaknesses | Typical use |
| --- | --- | --- | --- |
| Geohash | Simple string, works in any database with prefix queries | Cells distorted near the poles; edge cases need neighbour queries | Proximity search in Redis (GEO commands use geohash), DynamoDB, Elasticsearch |
| Quadtree | Adapts to density | In-memory structure, needs rebuilding or careful updates | Yelp-style business search, game maps |
| S2 | Uniform cells, region coverings, 64-bit ids | More complex library | Large-scale maps and geo databases |
| H3 | Equal-distance neighbours, nice aggregation | Hexagons don't nest perfectly | Surge pricing, demand forecasting |
| R-tree (PostGIS) | Indexes shapes (polygons, lines), not just points | Heavier writes | Delivery zones, geofencing |

## 5. In the interview

**When to bring it up:** any "near me" feature. Pick an approach, say how the index is stored, and how you handle cell edges and fast-moving points.

**30-second explanation:** "Drivers send locations every 4 seconds to a location service that keeps an in-memory map from geohash-6 cells to driver ids, sharded by city. A rider's search reads their cell and the 8 neighbours, widens if there are too few, ranks by exact distance and then road ETA. Location history goes to Kafka for analytics, not to the hot path."

**Follow-ups interviewers ask:**

- Why include neighbour cells? (Close points can fall in different cells.)
- How do you handle 500k drivers updating every 4 seconds? (125k writes per second into memory, sharded by region; TTL to drop stale drivers.)
- Geohash or quadtree for restaurants? (Restaurants rarely move, so a quadtree or a static geohash index both work; quadtree adapts better to dense downtown areas.)

## 6. Practice

<details><summary>Q1. A Yelp-like app has 200 million businesses and 5,000 searches per second, and businesses rarely change. Design the index.</summary>

Since the data is mostly static, precompute. Store businesses in a database with a geohash (or S2 cell id) column and a B-tree index, and build an in-memory quadtree (or cell map) per region in a stateless "nearby" service, loaded at startup and refreshed nightly or from a change stream. At about 100 bytes of index per business, 200 million is roughly 20 GB, which fits on a few large machines; replicate for throughput. A search finds the rider's leaf or cell plus neighbours, gets candidate ids, then fetches details (rating, hours) from a cache.

</details>

<details><summary>Q2. A rider stands right on the border of geohash cell `tdr1v` and the nearest driver is 50 m away in `tdr1y`, but the search returned nothing. Why?</summary>

The search only looked inside the rider's own cell. Adjacent cells can have very different strings, so a prefix search on `tdr1v` never sees `tdr1y`. Always search the cell and its 8 neighbours (computed by the geohash library), then filter by exact distance. Also widen to a coarser precision if the result is empty.

</details>

## 7. Related

- Concepts: [Indexing](../02-databases/indexing.md), [Redis patterns](../04-performance/redis-patterns.md), [Sharding](../03-distributing-data/sharding.md), [Stream processing](../05-async-events/stream-processing.md)
- Problems: ride sharing, proximity service, food delivery, friends nearby

## References

- Niemeyer, geohash.org (original geohash description), 2008. http://geohash.org/
- Google, "S2 Geometry Library". https://s2geometry.io/
- Uber Engineering, "H3: Uber's Hexagonal Hierarchical Spatial Index". https://www.uber.com/blog/h3/
- Redis documentation, "Geospatial indexes". https://redis.io/docs/latest/develop/data-types/geospatial/
- Finkel and Bentley, "Quad Trees: A Data Structure for Retrieval on Composite Keys", Acta Informatica, 1974.
