# Design a web crawler

> Tier: Arch 50 · Difficulty: hard · Concepts: [Bloom filter](../../concepts/08-specialised/bloom-filter.md), [message queues](../../concepts/05-async-events/message-queues.md), [consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md), [storage types](../../concepts/07-storage/storage-types.md), [backpressure](../../concepts/06-transactions-resilience/backpressure.md)

**In one line:** download billions of web pages for a search index, keep them fresh, and do it without hammering any website or getting lost in infinite URL spaces.

<!-- anim: wc-frontier -->

## 1. Clarify requirements

**Functional**

- Start from seed URLs, fetch pages, extract links, and keep crawling new links.
- Store raw HTML and metadata for the indexer.
- Re-crawl pages on a schedule that depends on how often they change and how important they are.
- Obey robots.txt and per-site crawl rates.

**Non-functional**

- Scale: 1 billion pages a month for a general web crawl.
- Politeness: never send more than about one request at a time to a host.
- Robust against traps, malformed HTML, slow servers and huge files.
- Extensible: new content types (PDF, images) and new processing steps.
- Horizontally scalable and restartable without losing the frontier.

**Out of scope:** indexing and ranking (see [search engine](../arch25/search-engine.md)), rendering JavaScript-heavy pages (mention as an extension), logged-in content.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Fetch rate | 1B pages / 30 days / 86,400 s | About 400 pages per second, plan for 1,000 at peak |
| Page size | 100 KB average HTML (compressed about 20 KB) | 40 MB/s download, about 320 Mbit/s |
| Storage | 1B × 100 KB per month | 100 TB raw per month, about 20 TB compressed |
| URLs known | 10 links per page, many repeats | Tens of billions of URLs ever seen |
| URL-seen set | 10B URLs × 8-byte hash | 80 GB exact, or about 12 GB as a Bloom filter at 1% error |
| Hosts | Hundreds of millions of hosts | Politeness queues must be per host, not per worker |

<!-- anim: bloom-calc -->

At about 1 second of politeness delay per host, 1,000 pages per second needs at least 1,000 hosts active at any moment, which the web easily provides. The real limit is often DNS, not bandwidth.

## 3. API design

A crawler is a batch system rather than a public API, but it has internal interfaces:

```text
POST /seeds                 {urls: [...], priority}                       (operators add seeds)
GET  /frontier/next?worker=w17&n=50   -> [{url, host, priority, last_crawled, etag}]
POST /frontier/links        {source_url, links: [...]}                    (parser adds discoveries)
POST /results               {url, status, content_hash, storage_key, fetched_at, next_crawl_hint}
GET  /hosts/{host}          -> {robots_rules, crawl_delay, last_fetch, error_rate}
```

## 4. Data model

```mermaid
erDiagram
    URL_RECORD {
        string url_hash PK "64-bit fingerprint"
        string url
        string host
        float priority
        timestamp last_crawled
        timestamp next_crawl_at
        string etag
        string content_hash
        int failures
    }
    HOST {
        string host PK
        string robots_txt
        timestamp robots_fetched_at
        int crawl_delay_ms
        timestamp next_allowed_at
        string ip
    }
    PAGE_BLOB {
        string storage_key PK "object storage"
        string url_hash
        timestamp fetched_at
        int http_status
        string content_type
    }
    HOST ||--o{ URL_RECORD : contains
    URL_RECORD ||--o{ PAGE_BLOB : "fetched as"
```

URL records live in a wide-column or key-value store keyed by URL hash; page bodies go to object storage in large batched files (many pages per file) rather than one object per page.

## 5. High-level design

```mermaid
flowchart TB
    S[Seed URLs]:::client --> FR
    subgraph FR[URL frontier]
      PQ[[Priority queues<br/>by importance]]:::queue --> HQ[[Per-host queues<br/>one host per queue]]:::queue
    end
    HQ --> F[Fetcher workers<br/>async HTTP]:::svc
    F --> DNS[DNS cache and robots cache]:::cache
    F --> WEB[Websites]:::edge
    F --> P[Parser workers]:::svc
    P --> OS[(Page store<br/>object storage)]:::db
    P --> CD[Content dedupe<br/>fingerprints]:::cache
    P --> UF[URL filter and normaliser]:::svc
    UF --> US[URL-seen check<br/>Bloom filter + URL DB]:::cache
    US --> PQ
    OS --> IDX[Indexer and other consumers]:::svc
    SCH[Re-crawl scheduler]:::svc --> PQ
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: wc-flow -->

### Fetching one URL

```mermaid
sequenceDiagram
    participant F as Frontier
    participant W as Fetcher
    participant C as DNS and robots cache
    participant S as Website
    participant P as Parser
    participant U as URL-seen
    F->>W: next URL for host news.example
    W->>C: resolve host, check robots rules
    C-->>W: IP, allowed, crawl delay 1 s
    W->>S: GET page (If-None-Match etag)
    S-->>W: 200 HTML
    W->>P: body and headers
    P->>U: 120 normalised links
    U-->>P: 31 unseen
    P->>F: enqueue 31 URLs with priority
    W->>F: host free again after 1 s
```

1. The frontier picks URLs by priority, then routes each to its host's queue. A worker takes from a host queue only when that host's delay has passed.
2. The fetcher resolves DNS and checks robots.txt from caches, then fetches with timeouts, size limits and conditional headers.
3. Parsers store the page, compute a content fingerprint and extract links.
4. Links are normalised and checked against the URL-seen set; only new URLs are added to the frontier.
5. Failure path: timeouts and 5xx responses are retried later with backoff; hosts with high error rates are slowed down; a worker crash returns its leased URLs to the frontier after the lease expires.

## 6. Deep dives

### Deep dive 1: the frontier, priority and politeness

- Two layers of queues. Front queues hold URLs by priority (PageRank-like importance, freshness need). Back queues hold one host each, so politeness is enforced in one place.
- A heap of `(next_allowed_at, host)` tells workers which host is ready next. After a fetch, the host's next time is now plus its crawl delay (from robots.txt or adaptive to the server's response time).
- The frontier is far larger than memory: keep the head of each queue in memory and the rest on disk (or in Kafka partitions or a key-value store), and partition the whole frontier by host hash so each crawler node owns a set of hosts.

<!-- anim: hash-ring -->

### Deep dive 2: duplicates, URL normalisation and traps

<!-- anim: bloom-play -->

- **URL duplicates:** normalise first (lower-case scheme and host, remove default ports and fragments, resolve relative paths, sort or drop tracking query parameters), then check a Bloom filter. A "maybe seen" result is confirmed against the URL database; a "definitely not" result is trusted.
- **Content duplicates:** about a third of the web is duplicate or near-duplicate. An exact hash catches copies; SimHash catches near-copies so the indexer isn't fed the same article many times.
- **Traps:** endless calendars, session ids in URLs, infinitely deep links. Limit URL length and path depth, cap pages per host per crawl cycle, and detect repeating path patterns.

### Deep dive 3: freshness and re-crawl scheduling

- Pages change at very different rates: a news home page every minute, an old blog post never.
- Track a change rate per URL (did the content hash change since last time?) and schedule the next crawl accordingly, weighted by importance.
- Use conditional requests (`If-Modified-Since`, `ETag`) so unchanged pages cost a 304 and little bandwidth. Sitemaps and RSS feeds give hints for new URLs.

<!-- anim: js-buckets -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      F1[One crawler process<br/>in-memory queue and set]:::svc --> D1[(Local disk)]:::db
    end
    subgraph X100[100x]
      R2[Frontier partitioned by host hash]:::queue --> N1[Crawler node A<br/>hosts in its range]:::svc
      R2 --> N2[Crawler node B]:::svc
      N1 --> DN[Local DNS resolvers]:::cache
      N2 --> DN
      N1 --> O2[(Object storage, batched files)]:::db
      N2 --> O2
      N1 --> B2[Sharded URL-seen filters]:::cache
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| DNS lookups | Hundreds of lookups per second | Local caching resolvers, prefetch |
| Frontier memory | Billions of URLs | Disk-backed queues, partition by host |
| URL-seen set | Tens of billions of URLs | Bloom filter per partition plus URL DB |
| Small objects | One file per page | Append pages into large batch files |
| Slow or huge pages | Tarpits, multi-GB files | Timeouts, size caps, async I/O |
| Hot cross-node links | Links to hosts owned by other nodes | Batch and forward to the owning node |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Per-host back queues | One global queue | Politeness enforced by design |
| Bloom filter for URL-seen | Exact set in memory | 5 to 10 times less memory; false positives only skip a few new URLs |
| Partition by host | Partition by URL | Keeps a host's politeness state on one node |
| Batched page files | One object per page | Object stores and file systems dislike billions of tiny files |
| Adaptive re-crawl | Fixed schedule | Spends bandwidth where content changes |
| Static HTML fetch by default | Headless browser for every page | 10 to 100 times cheaper; render only where needed |

## 9. Senior signals

- Makes politeness a structural property of the frontier, not an afterthought.
- Separates priority from politeness with two layers of queues.
- Sizes the URL-seen set and chooses a Bloom filter with a reason.
- Names traps and near-duplicate content with concrete defences.
- Thinks about freshness as a scheduling problem.
- Mentions DNS as a bottleneck.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify scale, freshness, content types, politeness |
| 5 to 10 | Estimate pages per second, bandwidth, storage, URL set |
| 10 to 20 | Pipeline: frontier, fetcher, parser, dedupe, store |
| 20 to 28 | Frontier design: priority and per-host queues |
| 28 to 35 | Dedupe and traps |
| 35 to 40 | Distribution: partition by host, failures |
| 40 to 45 | Re-crawl scheduling and trade-offs |

**Common mistakes:** a single FIFO queue that hammers one site; no URL normalisation; storing the seen-set as an exact in-memory set at web scale; ignoring robots.txt; one object per page.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Download pages | Plus scale | Plus politeness, freshness, robustness |
| Estimation | None | Pages per second | Plus bandwidth, storage, seen-set size |
| Frontier | Queue | Priority queue | Priority plus per-host queues with delays |
| Dedupe | None | URL set | Normalisation, Bloom filter, content fingerprints |
| Distribution | One machine | Many workers | Partition by host, leases, restart safety |
| Robustness | Ignored | Timeouts | Traps, size caps, error backoff |
| Freshness | Ignored | Fixed schedule | Change-rate based with conditional GETs |

## 12. Concepts used

- [Bloom filter](../../concepts/08-specialised/bloom-filter.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Consistent hashing](../../concepts/03-distributing-data/consistent-hashing.md)
- [Storage types](../../concepts/07-storage/storage-types.md)
- [Backpressure](../../concepts/06-transactions-resilience/backpressure.md)

## References

- Manning, Raghavan, Schütze, "Introduction to Information Retrieval", chapter 20: Web crawling and indexes. https://nlp.stanford.edu/IR-book/html/htmledition/web-crawling-and-indexes-1.html
- Wikipedia, "Web crawler" (politeness, re-visit policies, URL normalisation). https://en.wikipedia.org/wiki/Web_crawler
- Google Search Central, "Robots.txt specification". https://developers.google.com/search/docs/crawling-indexing/robots/robots_txt
