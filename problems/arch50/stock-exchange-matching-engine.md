# Design a stock exchange matching engine

> Tier: Arch 50 · Difficulty: hard · Concepts: [write-ahead log](../../concepts/07-storage/wal.md), [replication](../../concepts/03-distributing-data/replication.md), [event sourcing](../../concepts/05-async-events/event-sourcing-cqrs.md), [network protocols](../../concepts/01-foundations/network-protocols.md), [consensus](../../concepts/03-distributing-data/consensus.md)

**In one line:** build the core of an exchange like NSE or NASDAQ: accept buy and sell orders from brokers, match them fairly by price and time in microseconds, never lose or reorder an order, and publish every trade and price change to the whole market at once.

<!-- anim: me-book -->

## 1. Clarify requirements

**Functional**

- Order types: limit, market, cancel, modify; time-in-force (day, immediate-or-cancel).
- Matching by price-time priority per instrument; trades reported to both sides.
- Market data: trades and order book updates (top of book and depth) to all subscribers.
- Pre-trade risk checks; end-of-day handoff to clearing and settlement.

**Non-functional**

- 5,000 instruments; peak 1M orders per second across the exchange.
- Latency: tens of microseconds from order in to acknowledgement and market data out; low jitter matters as much as the average.
- Determinism and fairness: the same inputs always produce the same trades; no participant sees data before others.
- Zero order loss; recovery in seconds with no divergence.

**Out of scope:** clearing and settlement systems, broker-side order management, regulatory reporting details.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Orders | 1M per second peak, 100M per day | Most are cancels and modifies |
| Per instrument | Busiest symbols take 50k+ per second | One core per busy instrument group |
| Book size | 5,000 instruments × thousands of resting orders × 64 B | Megabytes: fits in CPU caches and RAM |
| Journal | 100M inputs × 100 B | 10 GB per day, sequential writes |
| Latency budget | Network + risk + sequencing + match | About 10 to 50 microseconds inside the exchange |

The book is tiny; the problem is latency, determinism and fault tolerance, not data volume.

## 3. API design

```text
# Binary protocol (or FIX) over TCP from brokers' co-located servers
NewOrder     {client_order_id, symbol, side, type, price, qty, tif}
Cancel       {client_order_id, orig_client_order_id}
Replace      {…}
-> ExecutionReport {order_id, status: new | partially_filled | filled | cancelled | rejected, last_px, last_qty, leaves_qty}

# Market data (UDP multicast, sequence-numbered)
Trade {symbol, price, qty, seq}
BookUpdate {symbol, side, price, new_qty, seq}
# Gap recovery: TCP request for missed sequence ranges, or snapshot channel
```

Client order ids make submissions idempotent per session; sequence numbers on market data let receivers detect gaps.

## 4. Data model

```mermaid
erDiagram
    ORDER {
        bigint order_id PK
        string symbol
        string side
        bigint price_ticks "integer, never float"
        int qty_remaining
        bigint seq "arrival sequence, time priority"
        string member_id
    }
    PRICE_LEVEL {
        string symbol PK
        string side PK
        bigint price_ticks PK
        string fifo_orders "linked list of orders"
        int total_qty
    }
    JOURNAL_ENTRY {
        bigint seq PK "global input sequence"
        string input "the order or cancel message"
        timestamp received_at
    }
    TRADE {
        bigint trade_id PK
        bigint buy_order_id
        bigint sell_order_id
        bigint price_ticks
        int qty
        bigint seq
    }
    PRICE_LEVEL ||--o{ ORDER : queues
```

In memory, each side of the book is a sorted map of price levels (or an array indexed by price tick), each level a FIFO queue of orders; an order id → order map supports O(1) cancels.

## 5. High-level design

```mermaid
flowchart TB
    BR[Broker servers, co-located]:::client --> GW[Order gateways<br/>session, validation]:::edge
    GW --> RK[Pre-trade risk<br/>in memory]:::svc
    RK --> SEQ[Sequencer<br/>one total order of inputs]:::queue
    SEQ --> J[(Replicated journal)]:::db
    SEQ --> ME1[Matching engine primary<br/>single thread per partition]:::svc
    SEQ --> ME2[Matching engine hot standby<br/>same inputs, same state]:::svc
    ME1 --> ER[Execution reports]:::edge --> BR
    ME1 --> MD[Market data publisher<br/>UDP multicast]:::edge
    MD --> SUBS[All subscribers at once]:::client
    ME1 -.end of day.-> CLR[(Clearing and settlement)]:::db
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: me-flow -->

### Order to trade

```mermaid
sequenceDiagram
    participant B as Broker
    participant G as Gateway and risk
    participant S as Sequencer and journal
    participant M as Matching engine
    participant D as Market data
    B->>G: NewOrder buy 150 at 100.5
    G->>G: validate, risk limits
    G->>S: input
    S->>S: assign sequence, replicate journal
    S->>M: input with sequence
    M->>M: match against best asks, rest remainder
    M-->>B: execution reports
    M->>D: trades and book deltas
    D-->>B: multicast to everyone
```

1. Brokers' servers connect to gateways (often co-located in the exchange's data centre); gateways validate and run fast in-memory risk checks.
2. A sequencer assigns every input a global sequence number and writes it to a replicated journal; this order is the truth.
3. Each instrument partition is matched by a single-threaded engine holding the book in memory: no locks, deterministic, cache-friendly.
4. Results go back as execution reports and out to the market as sequenced multicast data.
5. Failure path: hot standbys consume the same sequenced inputs and hold identical books; if the primary fails, a standby takes over at the next sequence number; replay from the journal rebuilds any engine from scratch.

## 6. Deep dives

### Deep dive 1: determinism by sequencing

<!-- anim: es-replay -->

- Same inputs in the same order → same outputs. So: one sequencer, single-threaded matching per partition, no wall-clock reads or randomness inside the engine.
- This makes replication simple (state machine replication: replicas apply the same log) and recovery exact (replay the journal).
- The journal is written sequentially and replicated before outputs are released, so nothing acknowledged can be lost.
- This is event sourcing at microsecond scale (the LMAX architecture).

### Deep dive 2: low latency engineering

- Everything in memory; data structures sized up front; no garbage collection pauses (C++, Rust, or Java with zero-allocation code).
- Busy-spinning threads pinned to cores, kernel-bypass networking, lock-free ring buffers between stages.
- Prices as integer ticks; O(1) best-price lookup; O(1) cancel via an order id map.
- Measure tail latency (p99.99) and jitter; fairness means similar latency for every participant (equal cable lengths in co-location).

<!-- anim: latency-ladder -->

### Deep dive 3: market data, fairness and safety

- Multicast sends each update once to everyone, at the same moment; sequence numbers allow gap detection and recovery through a retransmission service or periodic snapshots.
- Risk controls: price bands, maximum order sizes, per-member credit limits, kill switches; circuit breakers halt an instrument when prices move too far too fast.
- Auctions at open and close (collect orders, then cross at a single price) are separate modes of the same engine.
- Partitioning: instruments are spread across engine partitions; each partition has its own sequencer stream if global ordering across instruments isn't required.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      B1[Brokers]:::client --> E1[One engine process with a DB]:::svc
    end
    subgraph X100[100x]
      B2[Brokers]:::client --> G2[Gateway fleet + risk]:::edge --> S2[[Sequencers per partition]]:::queue
      S2 --> M2[Engines per instrument group, primary + standbys]:::svc --> D2[Multicast market data]:::edge
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| One hot instrument | News events | Dedicated core, optimised book structures |
| Journal latency | Disk or replication slow | Replicate to memory of standbys first, batch fsync |
| Market data bursts | Volatility | Multicast, conflation for slow subscribers |
| Gateway load | Many broker sessions | More gateways; per-session throttles |
| Jitter | GC, interrupts, shared cores | Pinned cores, no allocation, kernel bypass |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Single-threaded matching per partition | Multi-threaded book with locks | Determinism, speed, simplicity |
| Sequencer + journal | Database transactions | Microsecond latency with full replay |
| Hot standby replicas | Restart from disk | Failover in milliseconds |
| Multicast market data | Per-client TCP streams | Fairness and scale |
| Integer prices | Floating point | Exactness |

## 9. Senior signals

- Recognises the problem is latency and determinism, not data volume.
- Uses a sequencer and single-threaded engines, and explains why that enables replication and replay.
- Knows order book data structures and price-time priority.
- Addresses fairness in market data distribution.
- Covers risk controls, circuit breakers and failover without divergence.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify order types, latency targets, fairness |
| 5 to 10 | Estimate rates, book size, latency budget |
| 10 to 15 | Protocol and order book model |
| 15 to 25 | Architecture: gateways, risk, sequencer, engine, market data |
| 25 to 33 | Matching algorithm and data structures |
| 33 to 40 | Determinism, journal, replication, failover |
| 40 to 45 | Low-latency techniques, risk controls, trade-offs |

**Common mistakes:** a database transaction per order; multi-threaded matching with locks; floating-point prices; per-client TCP market data without fairness discussion.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Match orders | Plus order types | Plus latency, determinism, fairness |
| Estimation | None | Order rate | Book size, journal, latency budget |
| Matching | Vague | Price priority | Price-time priority with data structures |
| Ordering | Ignored | Timestamps | Sequencer with journal |
| Fault tolerance | Ignored | Backups | Deterministic standbys, replay, failover |
| Latency | Ignored | In memory | Single thread, pinned cores, no GC, kernel bypass |
| Market data and risk | Ignored | Feeds | Multicast with gaps recovery, risk checks, halts |

## 12. Concepts used

- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Event sourcing](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Consensus](../../concepts/03-distributing-data/consensus.md)

## References

- Fowler, "The LMAX Architecture", 2011. https://martinfowler.com/articles/lmax.html
- LMAX, "Disruptor: High performance alternative to bounded queues". https://lmax-exchange.github.io/disruptor/disruptor.html
- Schneider, "Implementing Fault-Tolerant Services Using the State Machine Approach", ACM Computing Surveys 1990. https://dl.acm.org/doi/10.1145/98163.98167
- NASDAQ, "TotalView-ITCH specification". https://www.nasdaqtrader.com/content/technicalsupport/specifications/dataproducts/NQTVITCHSpecification.pdf
