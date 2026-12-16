# Design maps and navigation

> Tier: Arch 75 · Difficulty: hard · Concepts: [geospatial indexing](../../concepts/08-specialised/geospatial.md), [CDN](../../concepts/04-performance/cdn.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [caching](../../concepts/04-performance/caching.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** show a zoomable map of the world, search for places, compute the fastest route with live traffic, give an accurate arrival time, and guide drivers turn by turn.

<!-- anim: mn-search -->

## 1. Clarify requirements

**Functional**

- Render maps at any zoom level (roads, labels, buildings) on web and phones, including offline areas.
- Search places and addresses (geocoding) and nearby points of interest.
- Routing for car, bike, walking; alternatives; avoid tolls or highways.
- ETA with live traffic; rerouting during navigation.
- Collect anonymised GPS traces to estimate traffic.

**Non-functional**

- 1B monthly users; 100K route requests per second at peak.
- Route computation under 200 ms for continental distances.
- Map tiles load instantly when panning (served from CDN and device cache).
- Traffic reflected in routes within a couple of minutes.
- Privacy: location traces anonymised and aggregated.

**Out of scope:** street-level imagery, map editing tools for the base map data (mention data pipeline), ride-hailing dispatch (see [ride hailing](../arch25/ride-hailing.md)).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Road graph | World: about 1B road segments (edges), 500M intersections | Hundreds of GB in memory with attributes; partitioned by region |
| Tiles | Zoom 0 to 16 vector tiles | Billions of tiles, but only a few % ever requested; generated in batch |
| Tile requests | 1B users, panning | Millions per second, almost all CDN or device cache hits |
| Routes | 100K per second at peak | Must be near-constant time per query |
| GPS probes | 50M active navigators × 1 point per 5 s | 10M points per second into the traffic pipeline |
| Traffic segments | Speeds for 100M segments updated each minute | Small: a few GB of live data |

<!-- anim: geohash-grid -->

## 3. API design

```text
GET  /tiles/{z}/{x}/{y}.mvt                         (vector tile, immutable per data version, CDN cached)
GET  /geocode?q=MG Road Bengaluru&near=lat,lng       -> [{place_id, name, lat, lng}]
GET  /places/nearby?lat&lng&type=fuel&radius=2km
POST /routes   {origin, destination, mode: car, avoid: [tolls], depart_at: now, alternatives: 3}
     -> [{polyline, distance_m, eta_s, traffic_delay_s, steps: [...]}]
POST /probes   [{session_token, lat, lng, speed, heading, ts}]   (batched, anonymised)
```

## 4. Data model

```mermaid
erDiagram
    NODE {
        bigint node_id PK
        float lat
        float lng
        int level "contraction hierarchy rank"
    }
    EDGE {
        bigint edge_id PK
        bigint from_node FK
        bigint to_node FK
        int length_m
        string road_class
        int free_flow_speed
        string restrictions "turns, tolls, one-way"
    }
    TRAFFIC_SPEED {
        bigint edge_id PK
        timestamp minute PK
        int speed_kmh
        int sample_count
    }
    PLACE {
        string place_id PK
        string name
        float lat
        float lng
        string category
        string geohash "for nearby queries"
    }
    TILE {
        string zxy PK
        string data_version PK
        string object_key
    }
    NODE ||--o{ EDGE : connects
    EDGE ||--o{ TRAFFIC_SPEED : measured
```

## 5. High-level design

```mermaid
flowchart TB
    APP[Apps]:::client --> CDN[Tile CDN]:::cache
    CDN --> TS[(Tile storage<br/>prebuilt per data version)]:::db
    APP --> API[API gateway]:::edge
    API --> GEO[Geocoding and places search]:::svc
    API --> RT[Routing service<br/>graph partitions in memory]:::svc
    RT --> TR[(Live traffic speeds)]:::cache
    RT --> ETA[ETA model]:::svc
    APP --> PR[[GPS probe stream]]:::queue
    PR --> MM[Map matching and speed estimation]:::svc
    MM --> TR
    MM --> HIST[(Historical speeds by hour and weekday)]:::db
    HIST --> ETA
    SRC[Map data sources and edits]:::client --> BUILD[Map build pipeline<br/>graph, tiles, search index]:::svc
    BUILD --> TS
    BUILD --> RT
    BUILD --> GEO
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: mn-flow -->

### Navigation with rerouting

```mermaid
sequenceDiagram
    participant A as App
    participant R as Routing
    participant T as Traffic
    participant P as Probe pipeline
    A->>R: route home to office
    R->>T: live speeds on candidate edges
    R-->>A: route, ETA 27 min
    loop every few seconds
        A->>P: GPS point (anonymised)
    end
    P->>T: jam on the expressway
    A->>R: periodic check with current position
    R-->>A: faster route found, saves 6 min
```

1. Map tiles are prebuilt from each map data version, stored as objects and served from CDNs; the app caches them and can download whole regions for offline use.
2. Search queries go to a geocoding and places index (text plus geospatial filtering).
3. Route requests go to routing servers holding a preprocessed road graph in memory, with edge weights from live and historical traffic.
4. During navigation the app follows the route locally, sends anonymised GPS points, and periodically asks for a better route.
5. Failure path: if the routing service is unreachable mid-trip, the app keeps guiding along the current route using on-device data; offline maps support basic routing on the device.

## 6. Deep dives

### Deep dive 1: fast shortest paths

- Plain Dijkstra on a continental graph explores millions of nodes: too slow. A* with a straight-line heuristic helps somewhat.
- **Contraction hierarchies** preprocess the graph by ranking nodes by importance and adding shortcut edges; queries search upward from both ends and meet at important roads, visiting only hundreds of nodes, in about a millisecond.
- Live traffic changes weights constantly. Customisable variants split preprocessing into a slow structural phase (done when the map changes) and a fast weight phase (redone every few minutes with traffic).
- Partition the world into regions served by different routing clusters, with overlap at borders; very long routes use a coarse highway-level graph between regions.

### Deep dive 2: traffic and ETA

<!-- anim: stream-windows -->

- GPS points are noisy; map matching (a hidden Markov model over nearby roads) decides which road each point is on.
- Speeds per segment are aggregated per minute from many vehicles, with outlier removal and minimum sample counts for privacy.
- When live data is sparse, use historical speeds for that hour and weekday.
- ETA is predicted by a model trained on actual trip times, which captures traffic lights, turns and congestion growth better than summing segment speeds.

### Deep dive 3: tiles and search

<!-- anim: cdn-hit -->

- Vector tiles carry geometry and labels; the phone renders them, so one tile set serves every style and language. Tiles are immutable per data version, which makes CDN caching easy.
- Prebuild popular zoom levels and areas; generate rare tiles on demand and cache them.
- Place search combines a text index (names, addresses in many languages) with geospatial ranking (distance, popularity); geohash or S2 cells index nearby queries.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> S1[Server: Dijkstra on whole graph]:::svc --> D1[(Road DB)]:::db
    end
    subgraph X100[100x]
      A2[App with tile cache]:::client --> C2[CDN tiles]:::cache
      A2 --> R2[Regional routing clusters<br/>CH graph in memory]:::svc --> T2[(Live speeds)]:::cache
      A2 --> P2[[Probes]]:::queue --> M2[Map matching stream]:::svc --> T2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Route latency | Continental queries | Contraction hierarchies, bidirectional search |
| Graph size | Whole world on one server | Partition by region, highway overlay |
| Traffic freshness | Weights change every minute | Customisable preprocessing |
| Tile traffic | Panning everywhere | Vector tiles, CDN, device cache, offline packs |
| Probe volume | Millions of points per second | Batching, streaming aggregation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Preprocessed graph | Search raw graph per request | Milliseconds instead of seconds |
| Vector tiles rendered on device | Raster images | Smaller, styleable, rotatable |
| Learned ETA | Sum of segment times | More accurate |
| Anonymised aggregated probes | Store identifiable traces | Privacy |
| Regional partitions | One global graph per server | Memory and failure isolation |

## 9. Senior signals

- Explains why plain Dijkstra is too slow and what preprocessing buys.
- Handles live traffic with customisable weights.
- Describes map matching and traffic aggregation.
- Separates tiles (static, CDN) from routing (compute) and search.
- Uses device caching and offline modes.
- Considers privacy of location data.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify maps, search, routing, traffic |
| 5 to 10 | Estimate graph, tiles, routes, probes |
| 10 to 15 | APIs and data model |
| 15 to 25 | Routing algorithms and serving |
| 25 to 33 | Traffic pipeline and ETA |
| 33 to 40 | Tiles and search |
| 40 to 45 | Offline, failures, trade-offs |

**Common mistakes:** Dijkstra over the whole world per request; mixing tile serving with routing servers; no traffic freshness plan; ignoring location privacy.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show map | Plus routing | Plus traffic, ETA, search, offline |
| Estimation | None | Graph size | Tiles, routes, probe rates |
| Routing | BFS | Dijkstra or A* | Preprocessing (CH), bidirectional, partitions |
| Traffic | Ignored | Live speeds | Map matching, aggregation, historical fallback |
| ETA | Distance / speed | Segment sums | Learned model |
| Tiles | Server-rendered | CDN | Vector tiles, versions, device cache |
| Resilience | Ignored | Retries | On-device guidance and offline routing |

## 12. Concepts used

- [Geospatial indexing](../../concepts/08-specialised/geospatial.md)
- [CDN](../../concepts/04-performance/cdn.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)

## References

- Geisberger et al., "Contraction Hierarchies: Faster and Simpler Hierarchical Routing in Road Networks". https://algo2.iti.kit.edu/schultes/hwy/contract.pdf
- Newson and Krumm, "Hidden Markov Map Matching Through Noise and Sparseness" (Microsoft Research). https://www.microsoft.com/en-us/research/publication/hidden-markov-map-matching-noise-sparseness/
- Mapbox, "Vector tiles specification". https://github.com/mapbox/vector-tile-spec
