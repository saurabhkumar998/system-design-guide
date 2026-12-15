# System design guide: analysis and writing plan

Dec 15, 2026 @SAURABH

## Summary

We will build our own guide with two parts: 47 core concepts (the source's 42 plus 5 we added) and 119 design problems, written in our own words. The source site is only our syllabus. [The Design Round](https://thedesignround.com/system-design/core-concepts) lists the topics, and we write every explanation, diagram and workflow ourselves.

- **Part A, Concepts:** 47 topics, regrouped into 8 learning modules and taught in dependency order.
- **Part B, Problems:** 119 problems. They are nested, so Arch 25 sits inside Arch 50, Arch 50 inside Arch 75, and Arch 75 inside the full 119.
- **Linking:** every problem page links to the concepts it uses, and every concept page lists the problems where it shows up.
- **Scope for version 1:** all 47 concepts plus Arch 25. Arch 50, Arch 75 and the rest follow in later rounds.

## Source map: Core Concepts

The source has 42 concepts in 6 categories. The last category is a catch-all of 18 topics, so we split it up in our own structure below. The source numbers are kept here for reference.

| Source category | Count | Topics (source number) |
| --- | --- | --- |
| Foundations | 5 | Back-of-the-envelope estimation (1), client-server vs peer-to-peer (2), network protocols: HTTP, gRPC, WebSocket, DNS (3), scaling from 0 to 1M users (4), consistent hashing (5) |
| Data and consistency | 6 | SQL vs NoSQL (6), CAP theorem and consistency models (7), replication, failover and leader election (8), sharding and partitioning (9), indexing and query optimization (10), distributed transactions: 2PC vs Saga (11) |
| Performance and traffic | 5 | Caching patterns and invalidation (12), Redis patterns (13), load balancing algorithms (14), proxy and reverse proxy (15), CDN and edge delivery (16) |
| Events and streaming | 4 | Message queue fundamentals (17), Kafka architecture and guarantees (18), event sourcing and CQRS (19), stream processing basics (20) |
| Storage and filesystems | 4 | Block, file and object storage (21), RAID and durability (22), WAL and durability (23), distributed file systems: GFS, HDFS (24) |
| Resilience and advanced structures | 18 | Circuit breaker, retries, bulkheads (25), Bloom filter (26), Merkle tree (27), gossip protocol (28), observability and tracing (29), microservice patterns: strangler, saga, outbox (30), interview patterns (31), API contract design (32), time-series storage (33), idempotency and exactly-once (34), vector embeddings and ANN search (35), serialization and schema evolution (36), backpressure and load shedding (37), multi-region and DR (38), real-time delivery: WebSocket, SSE, polling (39), search and inverted index (40), geospatial indexing: geohash, quadtree, S2 (41), transaction isolation and MVCC (42) |

## Source map: Arch 25, 50, 75 and All

The problem sheets are nested, and each tier adds exactly 25 problems to the one before it. Arch 25 is mostly infrastructure building blocks and well-known products. Arch 50 adds storage internals, fintech, data pipelines and security. Arch 75 adds media pipelines, ML and AI-agent systems. The remaining 44 problems appear only in the full list. They are mostly variants of earlier problems, for example Instagram after News Feed.

| Tier | Problems added | What the tier adds |
| --- | --- | --- |
| Arch 25 | 25 (6 easy, 15 medium, 4 hard) | URL shortener, rate limiter, unique ID generator, notification system, load balancer, CDN, distributed cache, job scheduler, worker queue, message broker, consensus (Raft/Paxos), API gateway, key-value store, relational database, chat (WhatsApp/Slack), typeahead, search engine, news feed, video streaming, e-commerce, ticketing, payment gateway, ride-hailing, distributed tracing, e-commerce recommendations |
| Arch 50 | +25 | Distributed lock manager, event sourcing system, circuit breaker, service discovery, workflow orchestration (Temporal), Dropbox/Drive, time-series DB, blob storage (S3), video conferencing, food delivery, flash sale, stock exchange matching engine, banking ledger, web crawler, top-K rankings, stream processing (Flink), CDC pipeline, feature flags, log aggregation (ELK), code hosting (GitHub), auth (OAuth/SSO), content moderation, fraud detection, A/B testing, LLM chat app |
| Arch 75 | +25 | Kubernetes control plane, social graph store, Elasticsearch cluster, live comments, Reddit, TikTok, Spotify, image processing, video transcoding, live streaming (Twitch), order management, inventory management, digital wallet, subscription billing, Google Maps, real-time bidding, CI/CD, secrets manager/KMS, ad click prediction, ML feature store, vector database, AI coding assistant, RAG Q&A, autonomous coding agent, multi-agent orchestration |
| All (119) | +44 | Pastebin, online judge, P2P file transfer, backup and DR, ZooKeeper, user presence, email service, Quora, live likes, shared calendar, Google Docs, multiplayer game, Twitter timeline, Instagram, stories, follower system, mentions and tagging, thumbnail service, podcast delivery, bike sharing, shopping cart, reviews and ratings, price comparison, coupon engine, hotel booking, surge pricing, multi-currency payments, crypto exchange, proximity (Yelp), geofencing, Foursquare, vehicle tracking, Tinder, ETA service, trending topics, top-K shared articles, leaderboard, user analytics pipeline, like counts for celebrities, on-call escalation, metrics aggregation, real-time dashboard, video recommendations, search ranking (learning to rank) |

Source sheets: [Arch 25](https://thedesignround.com/system-design/sheets/arch25), [Arch 50](https://thedesignround.com/system-design/sheets/arch50), [Arch 75](https://thedesignround.com/system-design/sheets/arch75), [All](https://thedesignround.com/system-design/sheets/archAll).

## Proposed structure

The 42 source concepts, plus 5 of our own (marked *new*), are regrouped into 8 modules, ordered so that each one builds on the last. Each module ends with the Arch 25 problems that it unlocks. That way you practise a problem as soon as you have the concepts it needs, not at the end.

| Module | Concepts (source number) | Arch 25 problems it unlocks |
| --- | --- | --- |
| 1. Foundations and interview method | Estimation (1), client-server vs P2P (2), protocols (3), scaling 0 to 1M (4), interview patterns (31), API contract design (32) | URL shortener |
| 2. Databases and data modelling | SQL vs NoSQL (6), indexing (10), storage engines: B-tree vs LSM tree (*new*), isolation and MVCC (42), serialization and schema evolution (36), OLTP vs OLAP (*new*) | Relational database |
| 3. Distributing data | Consistent hashing (5), sharding (9), replication and leader election (8), CAP and consistency (7), quorums and conflict resolution (*new*), consensus and coordination (*new*), gossip (28), Merkle tree (27) | Key-value store, unique ID generator, consensus |
| 4. Performance and traffic | Caching (12), Redis patterns (13), load balancing (14), proxies (15), CDN (16) | Load balancer, CDN, distributed cache, rate limiter, API gateway, typeahead |
| 5. Async and events | Message queues (17), Kafka (18), event sourcing and CQRS (19), stream processing (20), idempotency (34) | Notification system, worker queue, message broker, job scheduler, news feed |
| 6. Transactions and resilience | 2PC vs Saga (11), microservice patterns (30), circuit breaker and retries (25), backpressure (37) | Payment gateway, ticketing, e-commerce |
| 7. Storage internals | Block, file, object (21), RAID (22), WAL (23), GFS/HDFS (24), time-series storage (33) | Video streaming |
| 8. Specialised systems and operations | Search and inverted index (40), geospatial (41), vectors and ANN (35), real-time delivery (39), Bloom filter (26), observability (29), multi-region and DR (38), security basics (*new*) | Search engine, ride-hailing, chat, distributed tracing, recommendations |

Part B keeps the source's tiers, because Arch 25 to 50 to 75 is a sensible order of difficulty. Within each tier, problems are grouped by domain (infrastructure, storage, social, commerce and so on). Each one is tagged with its difficulty and the modules it uses.

## Depth per topic

Not every topic deserves the same length. Topics that come up in almost every interview get a deep dive. Niche internals get a short explainer, enough to mention them correctly when they come up.

| Depth | Length and visuals | Concepts (source number) |
| --- | --- | --- |
| Deep dive (16) | 2,500 to 3,500 words, 3 to 4 diagrams, 2 worked workflows | Estimation (1), consistent hashing (5), SQL vs NoSQL (6), CAP and consistency (7), replication (8), sharding (9), indexing (10), 2PC vs Saga (11), caching (12), load balancing (14), message queues (17), Kafka (18), interview patterns (31), idempotency (34), real-time delivery (39), consensus and coordination (*new*) |
| Standard (22) | 1,200 to 1,800 words, 2 diagrams, 1 workflow | Storage engines (*new*), quorums and conflict resolution (*new*), security basics (*new*), protocols (3), scaling 0 to 1M (4), Redis (13), CDN (16), event sourcing and CQRS (19), stream processing (20), WAL (23), circuit breaker (25), observability (29), microservice patterns (30), API design (32), time-series (33), vectors and ANN (35), schema evolution (36), backpressure (37), multi-region (38), search (40), geospatial (41), MVCC (42) |
| Short explainer (9) | 500 to 800 words, 1 diagram | OLTP vs OLAP (*new*), client-server vs P2P (2), proxies (15), storage types (21), RAID (22), GFS/HDFS (24), Bloom filter (26), Merkle tree (27), gossip (28) |

Problems follow the same idea. All of Arch 25 gets full write-ups of 3,000 to 4,500 words with 4 to 6 diagrams. Arch 50 and 75 get standard write-ups of about 2,000 words. The remaining 44 get compact pages that focus on what differs from their parent problem, for example Instagram as a variant of News Feed.

## How we write the documentation

Every page follows a fixed template, so you always know where to look. Each page starts in plain language and only then brings in the jargon. Every claim comes with a number, a diagram or a real system that uses it.

### Concept page template

1. **The problem it solves:** two or three sentences on what breaks without it.
2. **Intuition:** an everyday analogy before any terms, for example a coat check for caching.
3. **How it works:** the mechanism step by step, introducing terms as they appear.
4. **Architecture diagram:** where the concept sits among clients, services and data stores.
5. **Workflow:** one request traced end to end as a sequence diagram, with numbered steps underneath. We show the happy path first and then a failure path.
6. **Variants and trade-offs:** a comparison table, such as write-through vs write-back vs write-around, scored on latency, consistency and complexity.
7. **Numbers to remember:** latencies, throughput and sizes that are useful in estimates.
8. **Failure modes:** what goes wrong in production and how it is handled, such as thundering herd or split brain.
9. **Used in practice:** real systems and why they chose it, such as Cassandra and DynamoDB for consistent hashing.
10. **In the interview:** when to bring it up, a 30-second explanation, and the follow-up questions interviewers ask.
11. **Practice:** 3 questions, with answers in collapsible sections.
12. **Related:** links to other concepts and to the problems that use this one.

### Problem page template

1. **Clarify:** functional and non-functional requirements, and what is out of scope.
2. **Estimate:** traffic, storage and bandwidth, with the arithmetic shown.
3. **API design:** endpoints with their request and response shapes.
4. **Data model:** tables or documents, keys, and the reason for the database choice.
5. **High-level design:** an architecture diagram plus the main read and write workflows as sequence diagrams.
6. **Deep dives:** the 2 or 3 hard parts, such as hot keys, ordering or exactly-once, each with its own diagram.
7. **Bottlenecks and scaling:** what breaks at 10x and 100x, and the fix for each.
8. **Trade-offs made:** a table of each decision, the alternative we rejected, and why.
9. **Senior signals:** what a 5 to 6 year candidate shows that a junior one does not, for this problem.
10. **45-minute script:** what to cover from minute 0 to 5, 5 to 15, and so on, plus common mistakes.
11. **Self-scoring rubric:** 8 to 10 areas scored 0, 1 or 2 after a mock interview, with what each score looks like.
12. **Concepts used:** links back to the Part A modules.

### Diagrams and workflows

- **Mermaid for everything.** It is text, so diagrams can be versioned and edited and stay consistent. Flowcharts show architecture, sequence diagrams show request workflows, state diagrams show lifecycles such as a circuit breaker, and the timeline type shows things like replication lag.
- **One visual language.** Clients, services, data stores, caches and queues each keep the same shape and colour on every page, with a legend on the first page.
- **Workflows always come in pairs:** the sequence diagram, and a numbered list of the same steps that says what happens and why. Every workflow includes at least one failure or retry branch.

Here is an example of the workflow format, a cache-aside read:

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Service
    participant R as Cache
    participant D as Database
    C->>S: GET /user/42
    S->>R: get user:42
    alt cache hit
        R-->>S: user data
    else cache miss
        R-->>S: null
        S->>D: SELECT * FROM users WHERE id = 42
        D-->>S: row
        S->>R: set user:42 (TTL 10 min)
    end
    S-->>C: 200 OK
```

### Visuals and animation

Every page is built around visuals first, with the text explaining what you see. Each page has a set minimum of visuals. A page doesn't count as done until it meets that minimum.

| Page type | Minimum visuals |
| --- | --- |
| Deep-dive concept | 1 step-through animation, 1 interactive simulator, 3 to 4 diagrams (architecture, sequence, state or comparison) |
| Standard concept | 1 step-through animation, 2 diagrams |
| Short explainer | 1 animation or 1 diagram |
| Arch 25 problem | Architecture diagram, animated read and write paths, 1 diagram per deep dive, a before and after scaling diagram, an ER diagram for the data model |
| Arch 50 and 75 problem | Architecture diagram, 1 animated request flow, 1 or 2 deep-dive diagrams |

**Kinds of visuals**

- **Static diagrams:** Mermaid flowcharts for architecture, sequence diagrams for workflows, state diagrams for lifecycles, and ER diagrams for data models.
- **Step-through animations:** a request moves along the arrows one hop at a time. Each step lights up a component and shows the matching numbered explanation, with play, pause, next, back and speed controls.
- **Interactive simulators:** controls you change to watch the system react, such as adding a node, killing a leader or raising the request rate.
- **Before and after views:** the same system shown side by side at 1x and at 100x scale, so the reason for each scaling change is clear.
- **Estimation calculators:** enter the number of users and requests per user, and the page shows QPS, storage and bandwidth with the arithmetic.

**Planned animations and simulators for key topics**

| Topic | What the visual shows |
| --- | --- |
| Consistent hashing | A hash ring where you add or remove a server and watch only the nearby keys move. Virtual nodes can be switched on. |
| Load balancing | Request dots flowing to servers under round robin, least connections and hashing, with one slow server added |
| Caching | Cache-aside hits and misses, TTL expiry, and a thundering herd when a hot key expires |
| Replication | A leader writing to replicas with visible lag. The leader is killed and failover elects a new one. |
| Sharding | Keys spread across shards, a hot shard forming, then a rebalance |
| Kafka | Producers writing to partitions, and a consumer group rebalancing when a consumer joins or leaves |
| Rate limiter | Token bucket and sliding window filling and draining as a burst of traffic arrives |
| Circuit breaker | The closed, open and half-open state machine reacting to a run of failing calls |
| 2PC vs Saga | Prepare and commit messages next to a saga running compensating steps after a failure |
| Raft consensus | A leader election, log replication, and a network partition healing |
| Bloom filter | Bits being set for each insert, and a lookup that ends in a false positive |
| Geospatial | A map dividing into geohash cells or quadtree squares as points are added |
| Real-time delivery | Polling, long polling, SSE and WebSocket on a shared timeline, showing wasted requests |

Every animation can be paused and stepped through. Each also has a static fallback image plus its numbered text, so the page still works when printed or skimmed.

### Voice and quality bar

- **Written in our own words.** The source site gives us the topic list only. No sentences, diagrams or examples are copied from it.
- **Facts checked against primary sources,** such as the Dynamo, Bigtable, Kafka and Raft papers and official docs. Each page links them in a short References list.
- **Short, plain sentences.** Terms are defined the first time they appear, and nothing is padded.
- **Review checklist before a page is done:** the template is complete, every diagram renders, the numbers have been checked, the failure path is shown, the practice answers are correct, and the cross-links work.

### Workflow for writing each page

1. Pick the next topic in module order.
2. Gather 2 or 3 primary sources and the numbers that matter.
3. Fill in the template outline.
4. Write the draft in plain language.
5. Add the diagrams and workflows.
6. Run the review checklist.
7. Publish, and add the cross-links in both directions.

## Additions agreed for the build (Dec 15, 2026)

- **Five new concepts** that product-company HLD rounds ask about and the source list lacks: storage engines (B-tree vs LSM tree), OLTP vs OLAP, quorums and conflict resolution, consensus and coordination (Raft, leases, fencing tokens, ZooKeeper and etcd), and security basics (authentication and authorisation, TLS, encryption at rest, secrets, abuse protection). They are placed in the modules above. `docs/catalog.json` is the full list of 47 concepts and 119 problems.
- **Senior signals** and a **self-scoring rubric** on every problem page (sections 9 and 11 of the problem template).

## How the site is built

- Pages are Markdown with Mermaid, so they read well on GitHub too. Diagrams use one set of `classDef` colours: `client` white, `svc` dark, `cache` teal, `db` blue, `queue` purple, `edge` (load balancers, CDN, DNS) slate, `bad` red for failures.
- A page embeds an interactive visual with a comment line such as `<!-- anim: cache-aside-read -->`. GitHub hides it; the site replaces it with the visual. The visuals live in `site/anims/<page>.js` and use the shared engine in `site/engine.js` (step-through animations with play, pause, back, next, speed and scenario tabs; plus helpers for simulators and calculators).
- `node site/build.mjs` bundles `docs/catalog.json` and every written page into `site/content.js`. Open `site/index.html` in a browser to read the guide; no server is needed.

## Format, build order and open questions

**Format.** Every page is written as one Markdown file with Mermaid diagrams, which makes the content easy to edit and review. The pages are then put together into a single interactive guide site. The site has a sidebar of modules and tiers, search, diagrams drawn on the page, step-through animations and interactive simulators built with SVG and JavaScript, a progress tracker for marking topics done, and a light and a dark theme.

**Build order.** The phases are listed below. You review each phase before the next one starts.

1. **Pilot:** 1 deep-dive concept (caching), 1 short explainer (Bloom filter) and 1 Arch 25 problem (URL shortener), to lock in the templates and the visual style.
2. **Part A:** the rest of the 42 concepts, one module at a time in module order.
3. **Arch 25:** the full problem write-ups, each linked back to its concepts.
4. **Arch 50, then Arch 75:** standard write-ups.
5. **The remaining 44:** compact variant pages.

**Open questions**

- [x] Do the pilot pages first, or go straight to Module 1? Pilot first.
- [x] Keep the files in a GitHub repo, or only in this project's files? GitHub repo, committed as pages finish.
- [ ] Is the depth split right for your timeline, or should some topics move up or down a level?
