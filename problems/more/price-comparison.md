# Design a price comparison site

> Tier: More problems · Difficulty: medium · Concepts: [search and inverted index](../../concepts/08-specialised/search-inverted-index.md), [vector search and ANN](../../concepts/08-specialised/vectors-ann.md), [message queues](../../concepts/05-async-events/message-queues.md), [caching](../../concepts/04-performance/caching.md), [stream processing](../../concepts/05-async-events/stream-processing.md)

**In one line:** collect prices from thousands of online shops, work out which listings are the same product, and show shoppers the cheapest fresh offers, with price history and alerts.

<!-- anim: pc-crawl -->

## 1. Clarify requirements

**Functional**

- Ingest offers from merchant feeds, APIs and crawling.
- Match offers to a canonical product catalog.
- Search products; product page lists offers sorted by total price (with shipping).
- Price history charts; price drop alerts.
- Click-out to the shop (with affiliate tracking).

**Non-functional**

- 5,000 shops, 200M offers, 50M products.
- Popular offers fresh within an hour; page loads under 300 ms.
- Polite crawling (robots rules, rate limits per shop).
- Accurate matching: wrong matches mislead shoppers.

**Out of scope:** buying on our site, reviews.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Offers | 200M × 500 bytes | 100 GB current state |
| Price history | 200M × 1 change a week × 52 × 16 bytes | About 170 GB a year |
| Refreshes | 100M fetches a day budget | About 1.2K per second |
| Searches | 20M a day | About 230 per second, peaks during sales |

<!-- anim: est-calc -->

## 3. API design

```text
GET  /v1/search?q=&filters=           -> products with lowest price
GET  /v1/products/{id}/offers?sort=total_price
GET  /v1/products/{id}/price-history?range=1y
POST /v1/alerts {product_id, target_price}
GET  /v1/out/{offer_id}               -> verify, log click, redirect to shop
Merchant side: feed URL registration, API pushes {sku, gtin, price, stock, url}
```

## 4. Data model

```mermaid
erDiagram
    PRODUCT {
        bigint product_id PK
        string gtin
        string brand
        string model
        string attributes
    }
    OFFER {
        bigint offer_id PK
        bigint product_id FK
        string shop_id
        int price_minor
        int shipping_minor
        bool in_stock
        timestamp last_seen
    }
    PRICE_POINT {
        bigint offer_id PK
        timestamp at PK
        int price_minor
    }
    ALERT {
        bigint alert_id PK
        bigint product_id
        string user_id
        int target_minor
    }
    PRODUCT ||--o{ OFFER : has
    OFFER ||--o{ PRICE_POINT : history
```

## 5. High-level design

```mermaid
flowchart TB
    SH[Shops: feeds, APIs, pages]:::edge --> ING[Ingestion<br/>feed loaders and crawler]:::svc
    SCH[Refresh scheduler<br/>popularity and volatility]:::svc --> ING
    ING --> NORM[Normalise<br/>currency, tax, shipping]:::svc --> MATCH[Product matcher]:::svc
    MATCH --> CAT[(Catalog and offers)]:::db
    CAT --> SRCH[(Search index)]:::db
    CAT --> HIST[(Price history)]:::db
    CAT --> EV[[Price change events]]:::queue --> AL[Alert matcher]:::svc
    U[Shoppers]:::client --> API[Site API]:::svc --> SRCH
    API --> CACHE[(Product page cache)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: pc-flow -->

### Price drop alert

```mermaid
sequenceDiagram
    participant I as Ingestion
    participant C as Catalog
    participant E as Events
    participant A as Alert matcher
    participant U as User
    I->>C: offer 9 price 24990
    C->>C: changed from 26990, append history
    C->>E: price changed for product 4412
    E->>A: lowest price now 24990
    A->>A: find alerts with target at or above 24990
    A->>U: push and email
```

1. Feeds and APIs are loaded on schedule; pages are crawled within a per-shop budget prioritised by popularity and price volatility.
2. Offers are normalised and matched to products (identifiers first, then text and attribute similarity).
3. Changes update offers and history and emit events; alerts trigger on new lowest prices.
4. Search and product pages read from an index and cache, with freshness labels.
5. Click-outs verify recent prices before redirecting.
6. Failure path: a broken shop feed marks its offers stale after a deadline instead of showing wrong prices.

## 6. Deep dives

### Deep dive 1: product matching

- GTIN/EAN/UPC when present; otherwise brand + model number extraction.
- Embedding similarity of titles and specs to find candidates, then a classifier decides same or different.
- Variants (colour, storage size) must not be merged; human review for uncertain, high-traffic matches.

<!-- anim: ann-ivf -->

### Deep dive 2: freshness

- The scheduler spends the crawl budget by expected value: views × probability the price changed since last check.
- Merchant push APIs and feeds beat crawling; offer timestamps let the UI show "checked 20 min ago".

### Deep dive 3: history and alerts

- Store only changes (not every observation) in a time-series layout per offer.
- Alerts indexed by product with target prices sorted, so a price change finds matching alerts with a range query.

<!-- anim: ts-compress -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      C1[Nightly crawl all]:::svc --> D1[(DB)]:::db
    end
    subgraph X100[100x]
      S2[Prioritised scheduler]:::svc --> F2[Fetchers per shop]:::svc --> M2[Matcher]:::svc --> D2[(Offers + index)]:::db
      D2 --> E2[[Change events]]:::queue
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Stale prices | Uniform crawling | Prioritised refresh, feeds, live check on click |
| Bad matches | Fuzzy titles | Identifiers, classifier, review |
| Shop blocks | Aggressive crawling | Rate limits, feeds and partnerships |
| Sale traffic | Big sale days | Page caches, index replicas |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Budgeted refresh | Refresh everything equally | Most views on few offers |
| Conservative matching | Aggressive merging | Wrong matches mislead |
| History as changes | Every observation | Storage |

## 9. Senior signals

- Explains matching as the core hard problem.
- Allocates crawl budget by value.
- Labels freshness and verifies on click.
- Designs alerts as an event-driven range match.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Ingestion and matching |
| 25 to 35 | Freshness and search |
| 35 to 45 | History, alerts, trade-offs |

**Common mistakes:** ignoring matching; crawling everything at the same rate; showing stale prices without labels.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Show prices | Plus search | Plus history, alerts, click-out |
| Ingestion | Crawl | Feeds + crawl | Prioritised, polite, budgeted |
| Matching | Title equality | Identifiers | Identifiers, embeddings, classifier, review |
| Freshness | Ignored | Timestamps | Labels, verify on click, stale hiding |
| Search | SQL | Index | Index with filters and lowest price |
| Alerts | Polling | Events | Event-driven range matching |
| Scale | Ignored | Caching | Caching plus partitioned pipeline |

## 12. Concepts used

- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)
- [Vector search and ANN](../../concepts/08-specialised/vectors-ann.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Caching](../../concepts/04-performance/caching.md)
- [Stream processing](../../concepts/05-async-events/stream-processing.md)

## References

- GS1, "Global Trade Item Number (GTIN)". https://www.gs1.org/standards/id-keys/gtin
- Google, "Introduction to robots.txt". https://developers.google.com/search/docs/crawling-indexing/robots/intro
