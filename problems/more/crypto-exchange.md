# Design a crypto exchange

> Tier: More problems · Difficulty: hard · Concepts: [event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md), [write-ahead log](../../concepts/07-storage/wal.md), [real-time delivery](../../concepts/08-specialised/realtime-delivery.md), [idempotency](../../concepts/05-async-events/idempotency.md), [security basics](../../concepts/08-specialised/security-basics.md)

**In one line:** let users deposit coins and cash, place orders that are matched fairly and fast in an in-memory order book per trading pair, settle trades in an internal ledger, stream market data, and withdraw safely, while keeping most funds in cold storage.

<!-- anim: cx-wallet -->

## 1. Clarify requirements

**Functional**

- Accounts, verification, balances per asset (BTC, ETH, USDT, INR...).
- Deposits: watch blockchains for incoming transfers; bank deposits for cash.
- Orders: limit and market, cancel; trading pairs like BTC/USDT.
- Matching by price then time; trades update balances.
- Market data: order book depth, trades, candles over websockets.
- Withdrawals to external addresses with limits and checks.

**Non-functional**

- Matching latency under a millisecond inside the engine; tens of milliseconds end to end.
- Never spend funds a user does not have; never lose an order or trade.
- Deterministic recovery after crashes.
- Security above everything for keys and withdrawals.

**Out of scope:** derivatives and margin, the blockchain nodes' internals, compliance workflows in detail.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Order messages | 500 pairs, busiest 50K per second | One engine per pair; hot pairs on dedicated machines |
| Trades | 10% of orders | 5K per second on the busiest pair |
| Market data fan-out | 1M websocket clients × a few updates per second | Throttled snapshots plus deltas through edge servers |
| Deposit watchers | 20 chains | One watcher service per chain |

<!-- anim: est-calc -->

## 3. API design

```text
POST   /v1/orders  {pair: "BTC-USDT", side, type, price, qty, client_order_id}  (signed)
DELETE /v1/orders/{id}
GET    /v1/balances
POST   /v1/withdrawals  {asset, amount, address, two_factor}
GET    /v1/deposit-address?asset=BTC
WS     /v1/stream  subscribe: book.BTC-USDT, trades.BTC-USDT, user.orders
```

## 4. Data model

```mermaid
erDiagram
    ACCOUNT_BALANCE {
        string user_id PK
        string asset PK
        bigint available
        bigint on_hold
    }
    ORDER {
        string order_id PK
        string client_order_id
        string user_id
        string pair
        string side
        bigint price
        bigint qty
        bigint filled
        string state
        bigint seq
    }
    TRADE {
        string trade_id PK
        string pair
        string maker_order_id FK
        string taker_order_id FK
        bigint price
        bigint qty
        bigint seq
    }
    CHAIN_TX {
        string tx_hash PK
        string asset
        string user_id
        bigint amount
        int confirmations
        string state
    }
    ORDER ||--o{ TRADE : fills
```

## 5. High-level design

```mermaid
flowchart TB
    U[Traders and apps]:::client --> GW[Order gateway: auth, rate limits]:::edge
    GW --> RISK[Risk and balance holds]:::svc --> BAL[(Balances)]:::db
    GW --> SEQ[[Sequencer log per pair]]:::queue --> ME[Matching engine per pair<br/>in memory]:::svc
    ME --> OUT[[Trade and book events]]:::queue
    OUT --> SET[Settlement into ledger]:::svc --> BAL
    OUT --> MD[Market data fan-out]:::svc --> U
    CH[Chain watchers]:::svc --> DEP[Deposits]:::svc --> BAL
    WD[Withdrawal service: checks, limits]:::svc --> HOT[Hot wallet signer]:::cache
    COLD[(Cold storage: offline, multi-party)]:::db --> HOT
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: cx-flow -->

### Placing an order

```mermaid
sequenceDiagram
    participant T as Trader
    participant G as Gateway
    participant R as Risk
    participant S as Sequencer
    participant M as Matching engine
    T->>G: buy 0.8 BTC at 100030
    G->>R: hold 80024 USDT
    R-->>G: held
    G->>S: append order
    S->>M: order at sequence 91204557
    M-->>T: partly filled, rest on book
```

1. The gateway authenticates signed requests, applies rate limits and deduplicates by client order id.
2. Risk moves the needed funds from available to on-hold, so an order can never overspend.
3. The order is appended to a durable, ordered log per pair; that sequence is the official order of events.
4. A single-threaded engine per pair matches in memory by price then time and emits trades and book changes.
5. Settlement applies trades to balances with double entry; market data publishes book deltas and trades.
6. Failure path: if the engine crashes, a standby rebuilds the book from the latest snapshot plus the log and resumes; outputs carry sequence numbers so consumers drop duplicates.

## 6. Deep dives

### Deep dive 1: the matching engine

- One writer per pair removes locks and makes the engine deterministic.
- Book structure: price levels in sorted maps, each level a queue in arrival order.
- Integer prices and quantities in each asset's smallest unit.
- Self-trade prevention and price bands to stop fat-finger orders.

<!-- anim: me-book -->

### Deep dive 2: durability and recovery

- The sequencer log is the source of truth; snapshots of the book are taken periodically.
- Replay from snapshot plus log produces the same book because the engine is deterministic.
- A hot standby consumes the same log and can take over in seconds.

<!-- anim: es-replay -->

### Deep dive 3: custody, deposits and withdrawals

- Unique deposit addresses per user; credit only after enough confirmations for that chain.
- Cold storage holds most funds with offline, multi-party signing; a hot wallet holds a small float and is refilled.
- Withdrawals pass limits, address allow-lists, two-factor checks and anomaly detection; large ones wait for manual review.
- Reconcile on-chain balances with internal ledgers continuously.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One engine for all pairs]:::svc --> D1[(SQL balances)]:::db
    end
    subgraph X100[100x]
      S2[[Log per pair]]:::queue --> E2[Engine per pair, hot pairs isolated]:::svc
      E2 --> M2[Market data edge servers]:::svc
      E2 --> L2[(Ledger sharded by user)]:::db
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Hot pair | Price crash, everyone trades BTC | Dedicated machine, tuned engine, rate limits per user |
| Market data fan-out | Millions of sockets | Conflate updates, snapshots plus deltas, edge servers |
| Balance holds | Hot users (market makers) | Keep their balances in memory next to risk, persist via log |
| Withdrawal rush | Panic | Queue withdrawals, refill hot wallet, honest status page |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Single thread per pair | Parallel matching with locks | Determinism and speed |
| Hold funds before matching | Check after trade | Never overspend |
| Mostly cold storage | All hot | Limits loss if keys leak, at the cost of slower large withdrawals |

## 9. Senior signals

- Puts a sequencer log in front of a deterministic in-memory engine.
- Holds funds before orders reach the book.
- Explains confirmations, hot and cold wallets and withdrawal controls.
- Plans market data fan-out separately from matching.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify order types, assets, custody |
| 5 to 10 | Estimate |
| 10 to 15 | API and data |
| 15 to 25 | Order path and matching |
| 25 to 35 | Recovery and settlement |
| 35 to 45 | Deposits, withdrawals, market data, trade-offs |

**Common mistakes:** matching in a database; locks around a shared book; no fund holds; crediting deposits at zero confirmations; keeping all funds hot.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Buy and sell | Plus deposits | Plus withdrawals, market data, custody |
| Matching | DB query | In memory | Per-pair single writer, price-time priority |
| Ordering | None | Timestamps | Sequencer log with seq numbers |
| Funds | Check later | Check first | Holds, double-entry settlement |
| Recovery | Restart | Snapshots | Snapshot plus deterministic replay, standby |
| Custody | One wallet | Hot and cold | Confirmations, limits, multi-party signing |
| Scale | Ignored | More servers | Isolate hot pairs, fan-out edge |

## 12. Concepts used

- [Event sourcing and CQRS](../../concepts/05-async-events/event-sourcing-cqrs.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Real-time delivery](../../concepts/08-specialised/realtime-delivery.md)
- [Idempotency](../../concepts/05-async-events/idempotency.md)
- [Security basics](../../concepts/08-specialised/security-basics.md)

## References

- Bitcoin developer documentation, "Transactions". https://developer.bitcoin.org/devguide/transactions.html
