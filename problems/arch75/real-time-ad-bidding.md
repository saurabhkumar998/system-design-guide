# Design a real-time ad bidding system

> Tier: Arch 75 · Difficulty: hard · Concepts: [latency numbers](../../concepts/01-foundations/estimation.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [stream processing](../../concepts/05-async-events/stream-processing.md), [load balancing](../../concepts/04-performance/load-balancing.md), [multi-region](../../concepts/08-specialised/multi-region.md)

**In one line:** a demand-side platform (DSP) that receives millions of ad auction requests per second from exchanges, decides in a few milliseconds whether and how much to bid for each, and spends advertisers' budgets evenly without overspending.

<!-- anim: rtb-timeout -->

## 1. Clarify requirements

**Functional**

- Receive bid requests (OpenRTB) from ad exchanges: slot, page or app, device, location, user id.
- Choose eligible campaigns by targeting (audience segments, geography, time, device), frequency caps and budgets.
- Predict the value of the impression (click and conversion probability) and return a bid price and creative.
- Process win notices, impressions, clicks and conversions; report and bill.
- Pace budgets evenly through the day; stop campaigns when budgets run out.

**Non-functional**

- 2M bid requests per second at peak, globally.
- Respond within the exchange timeout (often 100 ms total including network); our processing budget about 10 to 20 ms.
- Overspend bounded to a small percentage of budget.
- Highly available: every second down is lost revenue; errors must fail fast (no bid) rather than slow.

**Out of scope:** the exchange's auction itself, ad creative review, the advertiser UI (mention).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Bid requests | 2M per second × 1 KB | 2 GB/s inbound, mostly answered "no bid" |
| Bids sent | 10% of requests | 200K per second |
| Wins | 10% of bids | 20K impressions per second |
| User profile lookups | 2M per second | In-memory store in each region, sub-millisecond |
| Campaigns | 100K active | Indexed by targeting attributes in memory |
| Events | Wins, impressions, clicks | Hundreds of thousands per second into stream processing |

<!-- anim: latency-ladder -->

## 3. API design

```text
Inbound (from exchange):
POST /openrtb/bid   {id, imp: [{id, banner: {w, h}, bidfloor}], site | app, device, user: {id}, tmax: 100}
     -> 200 {seatbid: [{bid: [{impid, price, crid, adm | nurl}]}]}   or  204 no bid
GET  /win?auction_id&price=${AUCTION_PRICE}       (win notice, price macro filled by exchange)
GET  /imp?…  /click?…                             (tracking pixels and redirects)
Advertiser side:
POST /campaigns  {targeting, budget_daily, bid_strategy, creatives}
```

## 4. Data model

```mermaid
erDiagram
    CAMPAIGN {
        string campaign_id PK
        string targeting "segments, geo, device, daypart"
        bigint daily_budget_minor
        string bid_strategy "target CPA, max CPM"
        string status
    }
    CREATIVE {
        string creative_id PK
        string campaign_id FK
        string size
        string markup_url
    }
    USER_PROFILE {
        string user_key PK "device or cookie id"
        string segments
        string recent_frequency "campaign to count"
        timestamp updated_at
    }
    SPEND {
        string campaign_id PK
        timestamp minute PK
        bigint spend_minor
        int impressions
    }
    BUDGET_SLICE {
        string campaign_id PK
        string bidder_host PK
        bigint remaining_minor
        timestamp expires_at
    }
    CAMPAIGN ||--o{ CREATIVE : has
    CAMPAIGN ||--o{ SPEND : accrues
    CAMPAIGN ||--o{ BUDGET_SLICE : "split into"
```

## 5. High-level design

```mermaid
flowchart TB
    EX[Ad exchanges]:::client --> LB[Regional load balancers<br/>near exchange data centres]:::edge
    LB --> BD[Bidder servers<br/>campaign index in memory]:::svc
    BD --> UP[(User profile store<br/>in-memory KV)]:::cache
    BD --> ML[Model scoring<br/>CTR and CVR, in process]:::svc
    BD --> BS[(Local budget slices)]:::cache
    BS <--> BUD[Budget and pacing service]:::svc
    EX --> EVT[Win, impression and click trackers]:::svc
    EVT --> K[[Event stream]]:::queue
    K --> SP[Stream jobs<br/>spend, frequency, reporting]:::svc
    SP --> BUD
    SP --> UP
    K --> LK[(Data lake)]:::db
    LK --> TRN[Model training]:::svc
    TRN --> ML
    CM[Campaign management]:::client --> CDB[(Campaign DB)]:::db
    CDB --> BD
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: rtb-flow -->

### Inside the bidder (about 10 ms)

```mermaid
sequenceDiagram
    participant E as Exchange
    participant B as Bidder
    participant U as Profile store
    participant M as Model
    participant S as Budget slice
    E->>B: bid request, tmax 100 ms
    B->>U: segments and frequency for user (1 ms)
    B->>B: campaign index lookup by targeting (1 ms)
    B->>M: score top candidates (3 ms)
    B->>S: reserve spend from local slice (in memory)
    B-->>E: bid 42 CPM, creative 77
    E-)B: win notice with clearing price
```

1. Bidders run in the same regions as the exchanges they serve, because network time eats most of the budget.
2. Each bidder keeps the campaign index and models in memory; per-request work is a profile lookup, candidate filtering, model scoring and a budget check.
3. Budgets are split into local slices per bidder host, refreshed every few seconds by a central pacing service; bids draw from the local slice without network calls.
4. Win, impression and click events flow through a stream to update spend, frequency counts and reports.
5. Failure path: anything slow becomes "no bid" (hard internal deadlines); if the pacing service is down, bidders keep spending their current slices and then stop, which bounds overspend.

## 6. Deep dives

### Deep dive 1: the latency budget

- Of a 100 ms exchange timeout, network round trips take 20 to 60 ms depending on distance, so bidders must be co-located with exchanges and answer in about 10 ms.
- Everything per request is in memory: campaign index (inverted index from targeting attributes to campaigns), models compiled for fast scoring, user profiles in a local KV cluster.
- Hard deadlines inside the bidder: if the profile lookup is slow, bid without it or don't bid. Tail latency matters more than averages.

### Deep dive 2: budgets and pacing

<!-- anim: rl-algos -->

- Central counting for every bid would be far too slow. Instead, a budget service hands each bidder a small slice of each campaign's budget; bidders spend locally and report spend.
- Overspend is bounded by the total of outstanding slices plus in-flight wins (wins arrive after bids).
- Pacing spreads spend through the day: a controller adjusts each campaign's bid probability or bid price so actual spend follows a target curve (often matching traffic patterns).
- Frequency caps (show this ad at most 3 times a day per user) are stored with the user profile and updated from impression events, accepting a little lag.

### Deep dive 3: valuing an impression

- Bid price = predicted value × probability of the action: for a cost-per-click goal, bid ≈ target CPC × predicted click-through rate × 1,000 (for CPM).
- Models are trained on billions of impressions, with features from user, context, creative and time; served in-process for speed.
- First-price auctions require bid shading: bid below value, estimating the minimum price needed to win from past win/loss data.
- Feedback loops: wins and clicks train the next model; exploration keeps learning about new inventory.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      E1[Exchange]:::client --> B1[Bidder]:::svc --> D1[(Central DB for budgets and users)]:::db
    end
    subgraph X100[100x]
      E2[Exchanges in many regions]:::client --> B2[Regional bidder fleets]:::svc
      B2 --> U2[(Regional profile KV)]:::cache
      B2 --> S2[(Local budget slices)]:::cache
      B2 --> K2[[Event streams]]:::queue --> P2[Pacing + spend aggregation]:::svc --> S2
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Network latency | Bidders far from exchanges | Co-locate in exchange regions |
| Central budget checks | Millions of bids per second | Local budget slices with pacing |
| Profile lookups | Every request | In-memory regional KV, replicated |
| Traffic spikes | Exchanges send more than capacity | Shed by sampling requests early (no-bid fast) |
| Event volume | Billions of events a day | Streaming aggregation, compact logs |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Local budget slices | Central atomic budget per bid | Latency; overspend bounded by slice size |
| No bid on any slowness | Wait for slow dependencies | Late bids are worthless |
| In-process models | Remote model service | Saves milliseconds |
| Eventually consistent frequency caps | Synchronous counting | A rare extra impression is acceptable |
| Regional independence | Global state | Each region keeps working alone |

## 9. Senior signals

- Starts from the latency budget and places bidders near exchanges.
- Keeps the hot path in memory with hard internal deadlines.
- Designs budget slices and pacing with bounded overspend.
- Explains how bid price is computed and why bid shading exists.
- Uses streams for spend, frequency and training feedback.
- Sheds load by fast no-bids.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify role (DSP), traffic, latency, budgets |
| 5 to 10 | Estimate requests, bids, wins, events |
| 10 to 15 | API (OpenRTB) and data model |
| 15 to 25 | Bidder internals and latency budget |
| 25 to 33 | Budgets, pacing, frequency caps |
| 33 to 40 | Pricing, models, feedback loop |
| 40 to 45 | Scaling, failures, trade-offs |

**Common mistakes:** a central database call per bid; ignoring network distance; synchronous budget decrements; no overspend bound.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show ads | Plus bidding | Plus targeting, pacing, caps, reporting |
| Latency | Ignored | Fast servers | Budget breakdown, co-location, hard deadlines |
| Hot path | DB lookups | Caches | In-memory index, profiles, models |
| Budgets | Central counter | Periodic checks | Local slices, pacing controller, bounded overspend |
| Pricing | Fixed | Model value | Value × probability, bid shading |
| Data pipeline | Ignored | Logs | Streams for spend, caps, training |
| Resilience | Ignored | Retries | Fast no-bid, regional independence |

## 12. Concepts used

- [Back-of-envelope estimation and latency numbers](../../concepts/01-foundations/estimation.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)

## References

- IAB Tech Lab, "OpenRTB specification". https://iabtechlab.com/standards/openrtb/
- McMahan et al., "Ad Click Prediction: a View from the Trenches" (Google). https://research.google/pubs/ad-click-prediction-a-view-from-the-trenches/
- Agarwal et al., "Budget Pacing for Targeted Online Advertisements at LinkedIn" (KDD 2014). https://dl.acm.org/doi/10.1145/2623330.2623366
