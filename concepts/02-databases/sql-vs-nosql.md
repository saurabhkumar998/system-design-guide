# SQL vs NoSQL

> Module 2: Databases and data modelling · Depth: deep dive · Used in: every problem's "Data model" section; especially key-value store, chat, news feed, e-commerce, payment gateway

**In one line:** choose the database from your access patterns and guarantees, not from fashion: relational by default, a key-value or wide-column store when reads are by key at huge scale, a document store when records are read whole, and specialised stores for search, graphs and time series.

<!-- anim: db-picker -->

## 1. The problem it solves

"Which database?" comes up in every design. A weak answer is a brand name ("MongoDB because it scales"). A strong answer starts from what the system does with its data: how it is read, how it is written, which operations must be atomic, how big it gets. Then it picks a model that makes those operations cheap and safe. Getting this wrong is expensive: a ledger on a store without transactions loses money, and a 200 TB event log in a single relational primary falls over.

## 2. Intuition

A relational database is a well-run office filing system: every fact is filed once, in the right drawer, with cross-references, and a clerk (the query planner) can answer almost any question by pulling from several drawers. A key-value store is a wall of lockers: you can only open a locker by its number, but you can add a thousand more walls and each locker opens instantly. A document store is a set of folders, each holding everything about one case, so you grab one folder and have it all, but a fact that appears in many folders must be updated in each.

## 3. How it works

### The families

| Family | Data shape | Strong at | Weak at | Examples |
| --- | --- | --- | --- | --- |
| Relational (SQL) | Tables of rows, fixed schema, foreign keys | Transactions, joins, ad hoc queries, constraints | Scaling writes past one primary without sharding | PostgreSQL, MySQL, SQL Server |
| Key-value | Opaque value by key | Very fast get and put; trivially partitioned | Any query not by key | Redis, DynamoDB (simple use), Memcached |
| Wide-column | Rows by partition key, sorted by clustering key inside a partition | Huge write volume; key plus range reads | Joins, ad hoc queries, multi-partition transactions | Cassandra, ScyllaDB, HBase, Bigtable |
| Document | JSON-like documents, flexible fields | Reading and writing a whole entity at once; varied shapes | Many-to-many relationships; cross-document transactions (now supported, with cost) | MongoDB, Couchbase, Firestore |
| Graph | Nodes and edges with properties | Multi-hop relationship queries | Bulk analytics; very large scale-out | Neo4j, Neptune |
| Search | Inverted index over text | Full-text relevance, faceting | Being the source of truth; strong consistency | Elasticsearch, OpenSearch |
| Time-series | Timestamped points, often by series | Fast ingest, time-range queries, downsampling | General updates and joins | TimescaleDB, InfluxDB, Prometheus |
| Distributed SQL | Relational model, data spread across nodes with consensus | SQL and ACID at horizontal scale | Higher write latency; cost and complexity | Spanner, CockroachDB, YugabyteDB |

### Same data, three models

An e-commerce order, modelled three ways:

```mermaid
erDiagram
    USER ||--o{ ORDER : places
    ORDER ||--|{ ORDER_ITEM : contains
    PRODUCT ||--o{ ORDER_ITEM : "appears in"
    USER {
        bigint id PK
        string name
        string email
    }
    ORDER {
        bigint id PK
        bigint user_id FK
        string status
        timestamp created_at
    }
    ORDER_ITEM {
        bigint order_id FK
        bigint product_id FK
        int qty
        decimal price_paid
    }
    PRODUCT {
        bigint id PK
        string title
        decimal price
    }
```

- **Relational:** four tables, each fact once, joined at read time. Changing a user's name is one update.
- **Document:** one `order` document with the user's name and shipping address and the line items (with a snapshot of title and price) inside it. One read loads the order page.
- **Wide-column (designed for a query):** a table `orders_by_user` with partition key `user_id` and clustering key `created_at DESC`. "Show my recent orders" is a single partition read. A different query ("orders by status") needs a second table, written alongside the first.

Step through what a read costs in each, and what duplication costs on a write:

<!-- anim: join-vs-embed -->

### ACID and BASE

- **ACID** (typical of relational databases): **A**tomic (all or nothing), **C**onsistent (constraints hold), **I**solated (concurrent transactions do not see each other's partial work, to the chosen [isolation level](isolation-mvcc.md)), **D**urable (committed data survives a crash, thanks to the [write-ahead log](../07-storage/wal.md)).
- **BASE** (the old description of many NoSQL stores): **B**asically **A**vailable, **S**oft state, **E**ventually consistent. Replicas may briefly disagree, in exchange for availability and scale.

The line has blurred: MongoDB and DynamoDB offer transactions, Cassandra offers tunable consistency and lightweight transactions, and distributed SQL gives ACID across nodes. Ask what guarantee each operation needs, then check the specific product.

### Modelling rules for NoSQL

- **Start from the queries.** List every read the product needs, then shape tables or documents so each is one lookup. In Cassandra and DynamoDB this means one table (or index) per query pattern.
- **Choose a partition key with high cardinality and even traffic**, such as `user_id`, not `country` or `status`. A bad key creates hot partitions.
- **Denormalise on purpose.** Copy data where it is read together. Decide per field whether the copy is a snapshot (price paid) or must be kept in sync (display name), and how.
- **Embed bounded lists, reference unbounded ones.** Order items: embed. A celebrity's followers: separate collection.

## 4. Architecture: polyglot persistence

Large systems use several stores, each for what it is good at, kept in sync by events from the source of truth.

```mermaid
flowchart TB
    API[Services]:::svc --> PG[(PostgreSQL<br/>orders, payments:<br/>source of truth)]:::db
    API --> R[(Redis<br/>sessions, carts, hot reads)]:::cache
    PG -->|change data capture| K[Kafka]:::queue
    K --> ES[(Elasticsearch<br/>product search)]:::db
    K --> C[(Cassandra<br/>activity feed, 100k writes/s)]:::db
    K --> W[(Warehouse<br/>analytics)]:::db
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

Each extra store is another system to run and another place data can drift, so add one only with a clear reason.

## 5. Workflow: choosing in the interview

1. List the main entities and the top 3 to 5 queries, with their rates.
2. Mark which writes need atomicity across rows or entities (payments, inventory, seat booking).
3. Estimate data size and write rate.
4. If transactions or flexible queries matter and one primary can take the writes: relational. Plan replicas and caching.
5. If reads are by key, writes are huge, and transactions are per key: key-value or wide-column. Design the partition key.
6. Add specialised stores only for needs the main store cannot meet (search, analytics), fed by change events.
7. Failure path: say what happens when the store or a partition is unavailable, and what consistency clients see during that time.

## 6. Variants and trade-offs

| Need | Relational | Wide-column or KV | Document |
| --- | --- | --- | --- |
| Multi-entity transactions | Native | Per partition only (or limited transactions) | Supported, slower across documents |
| Ad hoc queries and reports | Excellent | Poor: only designed queries are fast | Moderate, with secondary indexes |
| Write scale | One primary; shard manually after that | Linear with nodes | Shards by key |
| Schema changes | Migrations (online tools exist) | Add columns freely | Fields vary per document |
| Joins | Native | None: denormalise | Limited (`$lookup`); prefer embedding |
| Operational maturity | Very high | High, but needs care (compaction, repairs) | High |

## 7. Numbers to remember

| Store | Rough single-node or per-partition figures |
| --- | --- |
| PostgreSQL or MySQL primary | Thousands to tens of thousands of writes per second; a few TB comfortably |
| Cassandra node | Tens of thousands of writes per second per node; scales near-linearly with nodes |
| DynamoDB partition | About 1,000 writes and 3,000 strongly consistent reads per second per partition; the table scales across partitions |
| Redis node | 100,000+ operations per second, limited by memory size |
| MongoDB document | 16 MB maximum size |

## 8. Failure modes

| Mistake | What happens | Fix |
| --- | --- | --- |
| Hot partition key (`status`, `date`) | One node overloaded while others idle | High-cardinality key; add a random suffix for very hot keys (write sharding) |
| Unbounded embedded array | Documents grow until they hit the size limit and every update rewrites a huge document | Move to a separate collection |
| NoSQL for money | Lost updates, double spending | A store with transactions, or carefully designed conditional writes per key |
| Relational for a firehose | The primary saturates; replicas lag | A write-optimised partitioned store for that data |
| Too many databases | Data drift; on-call pain | Add stores only for clear needs; one source of truth |

## 9. Used in practice

- **Instagram** grew on PostgreSQL with application-level sharding, and later added Cassandra for some high-write data.
- **Discord** moved message storage from MongoDB to Cassandra, and later to ScyllaDB, because messages are huge in volume and read by channel and time.
- **Amazon DynamoDB** grew out of the lessons of the Dynamo paper: key-value access, partitioning and tunable consistency, for shopping-cart-like workloads.
- **Uber's Schemaless** is a key-value layer built on top of sharded MySQL, which shows that "SQL vs NoSQL" is often a question of data model, not engine.

## 10. In the interview

**When to bring it up:** in the data model section, every time. State the access pattern first, then the store.

**30-second version:** "Messages are written at about 100,000 per second and always read by conversation and time, with no cross-conversation transactions. So a wide-column store fits: partition key conversation_id, clustering key message timestamp, descending. User accounts and billing stay in Postgres, where we want transactions and constraints."

**Follow-ups:** Why not Postgres for messages too? How do you avoid hot partitions for a huge group chat? How do you support a query you did not design a table for? What consistency level do you read and write at?

## 11. Practice

<details><summary>Q1. Pick a store for a hotel booking system where two people must never book the same room for the same night.</summary>

A relational database (or distributed SQL at large scale). Booking needs an atomic check-and-insert. A unique constraint on (room_id, night), or a transaction with row locks, guarantees no double booking. Search for availability can be served from a cache or search index fed by change events, but the booking itself goes through the transactional store.

</details>

<details><summary>Q2. You chose Cassandra with partition key = country for a user activity table. What goes wrong?</summary>

Very low cardinality and uneven traffic: a few countries hold most users, so a few partitions are huge and hot, and they can grow past what one node holds. Use a key like user_id, or (country, user_bucket) if queries are by country, so data and load spread evenly.

</details>

<details><summary>Q3. A product team wants "show all orders over $500 in the last week by country" on top of the DynamoDB order table. What do you suggest?</summary>

That is an analytical query, which a key-value table serves badly (it needs a full scan). Stream changes (DynamoDB Streams) into a warehouse or OLAP store and run the report there, or add a dedicated index only if it is a hot product feature. See [OLTP vs OLAP](oltp-vs-olap.md).

</details>

## 12. Related

- Concepts: [indexing](indexing.md), [storage engines](storage-engines.md), [isolation and MVCC](isolation-mvcc.md), [OLTP vs OLAP](oltp-vs-olap.md), [sharding](../03-distributing-data/sharding.md), [CAP and consistency](../03-distributing-data/cap-consistency.md)
- Problems: key-value store, chat, news feed, e-commerce store, payment gateway

## References

- DeCandia et al., "Dynamo: Amazon's Highly Available Key-value Store", SOSP 2007. https://www.allthingsdistributed.com/files/amazon-dynamo-sosp2007.pdf
- Chang et al., "Bigtable: A Distributed Storage System for Structured Data", OSDI 2006. https://research.google/pubs/bigtable-a-distributed-storage-system-for-structured-data/
- Discord Engineering, "How Discord Stores Trillions of Messages", 2023. https://discord.com/blog/how-discord-stores-trillions-of-messages
- Amazon DynamoDB developer guide, "Best practices for designing and using partition keys". https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/bp-partition-key-design.html
- Martin Kleppmann, "Designing Data-Intensive Applications", chapter 2. https://dataintensive.net/
