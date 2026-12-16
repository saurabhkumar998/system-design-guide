# Design a relational database

> Tier: Arch 25 · Difficulty: hard · Concepts: [storage engines](../../concepts/02-databases/storage-engines.md), [indexing](../../concepts/02-databases/indexing.md), [isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md), [write-ahead log](../../concepts/07-storage/wal.md), [replication](../../concepts/03-distributing-data/replication.md), [sharding](../../concepts/03-distributing-data/sharding.md)

**In one line:** explain how a database like PostgreSQL or MySQL turns SQL into page reads and writes with ACID guarantees, then how you would scale it out with replicas and shards (or a distributed SQL design like Spanner or CockroachDB).

<!-- anim: rdb-flow -->

## 1. Clarify requirements

Interviewers use this problem two ways: "explain the internals of a single-node database" or "design a horizontally scalable SQL database". Ask which; cover the first briefly and spend the time where they point.

**Functional**

- SQL: tables with schemas, primary and secondary indexes, joins, aggregates.
- ACID transactions across multiple rows and tables; configurable isolation (read committed, repeatable read or snapshot, serializable).
- Replication for read scaling and failover; backups and point-in-time recovery.

**Non-functional**

- OLTP workload: many short transactions, 50k transactions per second, p99 under 20 ms.
- Durability: a committed transaction survives crashes; with synchronous replication, survives losing a machine.
- Data size: 10 TB now, growing to 100 TB (forces the scale-out discussion).

**Out of scope:** analytics at warehouse scale (OLAP), a full SQL optimiser description, stored procedures.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Working set | 10 TB data, 10% hot | 1 TB hot: needs a big buffer pool or several machines |
| WAL volume | 50k tx/s × 2 KB | 100 MB/s of log, sequential |
| Single primary limit | Roughly 10k to 50k write tx/s on good hardware | At the edge: plan shards or distributed SQL |
| Read replicas | Reads 5× writes | 3 to 5 replicas |
| Shards at 100 TB | 100 TB ÷ 4 TB per shard | 25 shards plus replicas |

<!-- anim: rdb-plan -->

## 3. API design

```sql
BEGIN ISOLATION LEVEL REPEATABLE READ;
SELECT balance FROM accounts WHERE id = 7 FOR UPDATE;
UPDATE accounts SET balance = balance - 100 WHERE id = 7;
UPDATE accounts SET balance = balance + 100 WHERE id = 9;
INSERT INTO transfers(id, src, dst, amount) VALUES (…);
COMMIT;
```

Clients speak a wire protocol over TCP with a session per connection. Connections are expensive (a process or thread each in PostgreSQL), so a pooler such as PgBouncer sits in front.

## 4. Data model

```mermaid
erDiagram
    TABLE_HEAP {
        int page_no PK "8 KB pages"
        bytes tuples "row versions with xmin and xmax"
        int free_space
    }
    BTREE_INDEX {
        int page_no PK
        string keys "sorted"
        string pointers "child pages or row ids"
    }
    WAL_RECORD {
        bigint lsn PK "log sequence number"
        bigint tx_id
        string kind "insert, update, commit"
        bytes redo
    }
    CATALOG {
        string table_name PK
        json columns
        json indexes
        json statistics "row counts, histograms"
    }
    TABLE_HEAP ||--o{ BTREE_INDEX : indexed_by
```

Rows live in fixed-size pages. Each row version carries the transaction ids that created and deleted it, which is how MVCC decides which version a snapshot sees. Indexes are B+trees whose leaves point at rows. The catalog's statistics drive the planner.

<!-- anim: btree-lookup -->

## 5. High-level design

```mermaid
flowchart TB
    APP[Applications]:::client --> POOL[Connection pooler]:::svc
    POOL --> R[Router or proxy<br/>shard map, read/write split]:::svc
    R --> P1[(Shard 1 primary<br/>parser, planner, executor,<br/>buffer pool, WAL)]:::db
    R --> P2[(Shard 2 primary)]:::db
    P1 -->|WAL stream| S1[(Sync standby, other zone)]:::db
    P1 -->|WAL stream| RR1[(Async read replicas)]:::db
    P2 -->|WAL stream| S2[(Sync standby)]:::db
    P1 -.base backups + WAL archive.-> OBJ[(Object storage<br/>point-in-time recovery)]:::db
    HA[Failover manager<br/>Patroni with etcd]:::edge -.promote.-> S1
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

### Commit with a synchronous standby

```mermaid
sequenceDiagram
    participant C as Client
    participant P as Primary
    participant W as WAL on disk
    participant S as Sync standby
    C->>P: UPDATE rows
    P->>P: new row versions in buffer pool, row locks
    C->>P: COMMIT
    P->>W: append commit record, fsync
    P->>S: stream WAL up to commit
    S-->>P: flushed
    P-->>C: COMMIT OK
    P--)P: checkpoint writes dirty pages later
```

1. The client's SQL is parsed, planned with statistics, and executed against pages in the buffer pool.
2. Changes create new row versions and are described in the WAL; locks stop conflicting writers.
3. Commit flushes the WAL (and, if configured, waits for the synchronous standby). Data pages are written later by checkpoints.
4. Reads that can tolerate lag go to replicas; strongly consistent reads go to the primary.
5. Failure path: a crashed primary restarts and replays the WAL; if the machine is gone, the failover manager promotes the synchronous standby (no committed data lost) and moves the writer endpoint.

## 6. Deep dives

### Deep dive 1: concurrency control and isolation

<!-- anim: isolation-anomalies -->

- MVCC: readers see a snapshot and never block writers; writers lock rows against each other.
- Isolation levels trade anomalies for throughput: read committed (non-repeatable reads), snapshot or repeatable read (write skew possible), serializable (SSI detects dangerous patterns and aborts one transaction).
- Old row versions must be cleaned up (VACUUM in PostgreSQL, purge in InnoDB); long-running transactions block cleanup and bloat tables.
- Deadlocks are detected by a waits-for graph; one transaction is aborted and the application retries.

### Deep dive 2: durability and recovery

<!-- anim: wal-crash -->

- Write-ahead rule: the log record reaches disk before the data page does. Commit = log flush.
- Group commit batches many transactions' log flushes into one fsync.
- Checkpoints bound recovery time; after a crash, redo from the last checkpoint and roll back uncommitted work (ARIES-style).
- Backups: periodic base backup plus continuous WAL archive gives point-in-time recovery ("restore to 14:02, just before the bad migration").

### Deep dive 3: scaling out

| Approach | How | Gains | Costs |
| --- | --- | --- | --- |
| Vertical scaling | Bigger machine, more RAM | Simple, no code change | A ceiling, and expensive |
| Read replicas | Stream WAL to followers | Read throughput | Replica lag; read-your-writes needs routing |
| Application sharding | Shard key in app or proxy (Vitess, Citus) | Write throughput and size | Cross-shard joins and transactions are hard |
| Distributed SQL | Ranges replicated by Raft, distributed transactions with timestamps (Spanner, CockroachDB) | SQL and ACID at scale | Higher write latency, complex operations |

<!-- anim: replication-flow -->

Choose the shard key so most transactions touch one shard (tenant id, user id). Cross-shard transactions need two-phase commit or should be redesigned as sagas.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[App]:::client --> D1[(One primary + standby)]:::db
    end
    subgraph X100[100x]
      A2[App + pooler]:::client --> R2[Shard router]:::svc
      R2 --> D2[(25 shards, each primary + sync standby + replicas)]:::db
      D2 -.CDC.-> W2[(Warehouse for analytics)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Connections | Thousands of app instances | Poolers |
| Working set exceeds RAM | Hot data over memory | More memory, better indexes, sharding |
| Write throughput | One primary's WAL and CPU | Sharding or distributed SQL |
| Replica lag | Heavy writes, long queries on replicas | Route consistent reads to primary, tune |
| Analytics on OLTP | Big scans hurt latency | Replicate to a warehouse via CDC |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| MVCC | Pure two-phase locking | Readers don't block writers |
| WAL with checkpoints | Write data pages on commit | Sequential log writes are much faster |
| One sync standby plus async replicas | All replicas synchronous | Durability without waiting for the slowest |
| Shard by tenant | Shard by row hash | Keeps transactions on one shard |
| Snapshot isolation default, serializable on demand | Serializable everywhere | Throughput; use stronger levels where anomalies matter |

## 9. Senior signals

- Walks an UPDATE from SQL to WAL to page and back, naming the durability point.
- Explains MVCC, isolation levels and a concrete anomaly like write skew.
- Knows why the planner may ignore an index.
- Chooses replication modes deliberately and explains failover without data loss.
- Frames scale-out options with honest costs and a good shard key.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify: internals or scale-out, workload, guarantees |
| 5 to 10 | Estimate working set, WAL volume, single-node limits |
| 10 to 20 | Query path: parser, planner, executor, buffer pool, B+trees |
| 20 to 28 | Transactions: MVCC, locks, isolation |
| 28 to 35 | Durability: WAL, checkpoints, recovery, backups |
| 35 to 43 | Replication, failover, sharding or distributed SQL |
| 43 to 45 | Trade-offs |

**Common mistakes:** saying "just shard it" with no shard key; confusing durability with replication; claiming replicas give consistent reads; ignoring connection limits.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store tables | Plus ACID | Plus isolation, scale, internals vs scale-out |
| Storage and indexes | Ignored | B-tree named | Pages, buffer pool, planner using statistics |
| Transactions | Ignored | Locks | MVCC, isolation levels, anomalies |
| Durability | Ignored | "Write to disk" | WAL rule, group commit, checkpoints, recovery |
| Replication | None | Replicas | Sync vs async, failover, lag handling |
| Scale-out | Ignored | Sharding | Shard key, cross-shard cost, distributed SQL |
| Operations | Ignored | Backups | PITR, pooling, vacuum, CDC to warehouse |

## 12. Concepts used

- [Storage engines](../../concepts/02-databases/storage-engines.md)
- [Indexing](../../concepts/02-databases/indexing.md)
- [Isolation and MVCC](../../concepts/02-databases/isolation-mvcc.md)
- [Write-ahead log](../../concepts/07-storage/wal.md)
- [Replication](../../concepts/03-distributing-data/replication.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Distributed transactions](../../concepts/06-transactions-resilience/distributed-transactions.md)

## References

- Hellerstein, Stonebraker, Hamilton, "Architecture of a Database System", 2007. https://dsf.berkeley.edu/papers/fntdb07-architecture.pdf
- Mohan et al., "ARIES: A Transaction Recovery Method", ACM TODS 1992. https://dl.acm.org/doi/10.1145/128765.128770
- Corbett et al., "Spanner: Google's Globally-Distributed Database", OSDI 2012. https://research.google/pubs/spanner-googles-globally-distributed-database-2/
- PostgreSQL documentation, "Concurrency Control" and "Reliability and the Write-Ahead Log". https://www.postgresql.org/docs/current/mvcc.html
