# Write-ahead log and durability

> Module 7: Storage internals · Depth: standard · Used in: every database, Kafka, key-value store design, replication, change data capture, point-in-time recovery

**In one line:** before changing data in place, append a description of the change to a sequential log and force it to disk; after a crash, replaying the log restores every committed change.

<!-- anim: wal-crash -->

## 1. The problem it solves

A database keeps recently used pages in memory and changes them there, because writing every change to its place on disk would mean slow random writes. But memory is lost on a crash or power cut. If the database said "committed" and then lost the change, it broke its promise of durability. And if it crashed halfway through writing a page, the page could be half old and half new (a torn page).

The write-ahead log (WAL) solves both: one small sequential append per commit, made durable before acknowledging, is enough to rebuild everything after a crash. The same log then turns out to be useful for replication, backups and streaming changes to other systems.

## 2. Intuition

A shop keeper updates the shelves (data pages) whenever there is a quiet moment, but writes every sale in a receipt book (the log) immediately, in ink. If the shop floods overnight and the shelf labels are ruined, the receipt book is enough to work out exactly what stock should be there. Writing a line in the book is quick; rearranging shelves is slow, so it is done later in bulk.

## 3. How it works

### The rule

**Log before data:** a change must be in the durable log before the changed page may be written to the data file, and a commit is acknowledged only after its log records are durable.

### Write path

1. The transaction changes pages in the buffer pool (memory). They are now "dirty".
2. The engine appends log records (what changed, with a log sequence number, LSN) to the in-memory WAL buffer.
3. On commit, it writes the WAL buffer to the log file and calls **fsync**, which forces the bytes to stable storage.
4. It acknowledges the commit.
5. Later, a background writer and **checkpoints** flush dirty pages to the data files.

### Recovery

1. Find the last checkpoint in the log.
2. **Redo:** replay every log record after the checkpoint, so all logged changes are applied to the pages.
3. **Undo:** roll back changes from transactions that had not committed at the crash (ARIES-style engines), or simply ignore them where the design allows (as in many MVCC systems, which mark them aborted).

### Making it fast

- **Group commit:** many transactions committing at the same moment share one fsync. Throughput goes from hundreds of commits per second (one fsync each) to tens of thousands.
- **Sequential writes:** appending to one file is the fastest pattern on both SSDs and spinning disks.
- **Asynchronous commit:** acknowledge before fsync (Postgres `synchronous_commit = off`). Much faster; a crash can lose the last fraction of a second of commits, but never corrupts the database.
- **Full-page writes or a doublewrite buffer:** protect against torn pages by logging a full copy of a page the first time it changes after a checkpoint (Postgres) or writing pages twice (InnoDB).

### What else the log is used for

| Use | How |
| --- | --- |
| Replication | Stream WAL records to replicas, which replay them (Postgres streaming replication, MySQL binlog) |
| Point-in-time recovery | Restore a base backup, then replay archived WAL up to a chosen moment ("just before the bad DELETE at 14:02") |
| Change data capture | Tools like Debezium read the log and publish each row change as an event |
| Storage engine itself | LSM trees write a WAL then a memtable; Kafka's partitions are logs; Raft replicates a log |

### Diagram

```mermaid
flowchart TB
    TX[Transactions]:::client --> BP[Buffer pool in RAM<br/>dirty pages]:::cache
    TX --> WB[WAL buffer]:::cache
    WB -->|commit: append and fsync| WAL[(WAL segments<br/>sequential)]:::db
    BP -->|checkpoint, background writer| DF[(Data files<br/>random writes)]:::db
    WAL -->|stream| REP[Replica replays WAL]:::svc
    WAL -->|archive| ARC[(WAL archive in object storage<br/>point-in-time recovery)]:::db
    WAL -->|decode| CDC[CDC to Kafka]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Workflow: commit with group commit

```mermaid
sequenceDiagram
    participant T1 as Transaction 1
    participant T2 as Transaction 2
    participant E as Engine
    participant D as Disk
    T1->>E: COMMIT
    T2->>E: COMMIT 0.1 ms later
    E->>D: write WAL records of T1 and T2, one fsync
    D-->>E: durable
    E-->>T1: committed
    E-->>T2: committed
    Note over E: pages are written to data files later, at a checkpoint
```

## 4. Variants and trade-offs

| Setting or choice | Trade-off |
| --- | --- |
| fsync every commit vs async commit | Full durability vs higher throughput with a small window of loss |
| Frequent vs rare checkpoints | Frequent: faster recovery, more write I/O. Rare: less I/O, longer recovery and more WAL kept |
| WAL on a separate disk | Avoids competition between sequential log writes and random page writes |
| Physical vs logical log records | Physical (page-level bytes) replays fast but ties replicas to the same version; logical (row-level) works across versions and for CDC |
| Disk write cache | A volatile cache that lies about fsync breaks durability; use battery-backed caches or disable it |

## 5. In the interview

**When to bring it up:** when designing a key-value store or database from scratch, when discussing durability ("what if the server crashes right after acking?"), replication, point-in-time recovery or change data capture.

**30-second explanation:** "Each node appends writes to a write-ahead log and fsyncs before acknowledging, using group commit to batch fsyncs. Then it applies the write to an in-memory memtable. On crash, we replay the log from the last checkpoint. The same log is shipped to followers for replication and archived to object storage so we can restore to any point in time."

**Follow-ups interviewers ask:**

- Why is appending to a log faster than updating the data file? (Sequential I/O, one fsync shared by many commits.)
- What if the disk lies about fsync? (Data loss on power failure; use enterprise drives with power-loss protection.)
- How big can the log grow? (Bounded by checkpoints; older segments are archived or deleted.)

## 6. Practice

<details><summary>Q1. A database does 5,000 commits per second on a disk where fsync takes 1 ms. How is that possible, and what happens if you turn off group commit?</summary>

With group commit, all transactions that commit during one fsync share the next one, so 5,000 commits per second needs only a few hundred fsyncs per second, each flushing a batch. Without it, each commit waits for its own 1 ms fsync and they run one after another, so the ceiling is about 1,000 commits per second and latency climbs as commits queue.

</details>

<details><summary>Q2. Someone ran `DELETE FROM orders` without a WHERE clause at 14:02. Backups are taken nightly at 02:00 and WAL is archived continuously. How do you recover?</summary>

Restore the 02:00 base backup onto a new server, then replay archived WAL up to a recovery target just before 14:02 (by timestamp or by the transaction id of the bad delete). You now have the database as it was at 14:01:59. Copy the orders table (or the missing rows) back into production, or fail over to the restored copy if the damage is wide. Without WAL archiving, you could only restore to 02:00 and lose 12 hours of changes.

</details>

## 7. Related

- Concepts: [Storage engines: B-tree vs LSM tree](../02-databases/storage-engines.md), [Replication](../03-distributing-data/replication.md), [Consensus](../03-distributing-data/consensus.md), [Kafka](../05-async-events/kafka.md), [Microservice patterns (outbox and CDC)](../06-transactions-resilience/microservice-patterns.md)
- Problems: key-value store, distributed database, payment ledger, backup system

## References

- Mohan et al., "ARIES: A Transaction Recovery Method Supporting Fine-Granularity Locking and Partial Rollbacks Using Write-Ahead Logging", ACM TODS 1992. https://dl.acm.org/doi/10.1145/128765.128770
- PostgreSQL documentation, "Write-Ahead Logging (WAL)". https://www.postgresql.org/docs/current/wal-intro.html
- PostgreSQL documentation, "Continuous Archiving and Point-in-Time Recovery". https://www.postgresql.org/docs/current/continuous-archiving.html
- MySQL documentation, "InnoDB Redo Log". https://dev.mysql.com/doc/refman/8.0/en/innodb-redo-log.html
- Pillai et al., "All File Systems Are Not Created Equal: On the Complexity of Crafting Crash-Consistent Applications", OSDI 2014. https://www.usenix.org/conference/osdi14/technical-sessions/presentation/pillai
