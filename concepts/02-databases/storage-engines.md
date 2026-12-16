# Storage engines: B-tree vs LSM tree

> Module 2: Databases and data modelling · Depth: standard · Used in: key-value store, relational database, time-series database, chat, metrics and logging systems

**In one line:** B-trees update data in place and are best for read-heavy, transactional work; LSM trees turn every write into a sequential append and are best for write-heavy work, at the cost of extra work on reads and in the background.

## 1. The problem it solves

When you say "Cassandra for the message firehose, Postgres for orders", the real reason is the storage engine underneath. An interviewer at senior level may ask why one store takes 100,000 writes a second per node and another struggles, or why reads for missing keys are slow in an LSM store. Knowing the two engine families lets you answer from first principles, and explains Bloom filters, compaction and write amplification.

## 2. Intuition

A B-tree is a library where every new book is shelved in its exact place right away. Finding a book is quick, but shelving is slow: you walk to the right shelf, and sometimes shift books to make room. An LSM tree is a library that drops new books on a cart at the door (fast), shelves a full cart as a new sorted bookcase, and at night merges small bookcases into bigger ones. Adding books is very fast, but a reader may have to check the cart and several bookcases.

## 3. How it works

### B-tree engines (Postgres, MySQL InnoDB, SQL Server)

- Data and indexes live in fixed-size pages arranged as a [B+ tree](indexing.md).
- A write finds the right leaf page and changes it in place. If the page is full, it splits.
- For crash safety, each change is first appended to a [write-ahead log](../07-storage/wal.md); dirty pages are written back to disk later.
- A read is one tree descent: predictable and fast.
- The cost: random writes to many pages, and each small change can rewrite a whole 8 to 16 KB page.

### LSM-tree engines (RocksDB, LevelDB, Cassandra, ScyllaDB, HBase, Bigtable)

Step through the write path, the read path and compaction:

<!-- anim: lsm-paths -->

1. **Write:** append to the WAL, insert into the in-memory sorted **memtable**, acknowledge.
2. **Flush:** when the memtable is full, write it to disk as an immutable sorted file, an **SSTable** (sorted string table), with a small index and a [Bloom filter](../08-specialised/bloom-filter.md).
3. **Read:** check the memtable, then SSTables from newest to oldest, skipping files whose Bloom filter says "absent", until the key is found.
4. **Delete:** write a **tombstone** marker; the old value disappears only during compaction.
5. **Compaction:** background jobs merge SSTables, keep only the newest version of each key and drop tombstoned data. This bounds the number of files a read must check.

```mermaid
flowchart TB
    W[Write]:::client --> WAL[WAL append]:::queue
    W --> MT[Memtable<br/>in memory, sorted]:::cache
    MT -->|flush when full| L0[(L0 SSTables)]:::db
    L0 -->|compaction| L1[(L1)]:::db
    L1 -->|compaction| L2[(L2, about 10x larger)]:::db
    R[Read]:::client -.->|1| MT
    R -.->|2 Bloom check| L0
    R -.->|3| L1
    R -.->|4| L2
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### The three amplifications

Every engine trades these off. You cannot minimise all three at once.

| Amplification | Meaning | B-tree | LSM tree |
| --- | --- | --- | --- |
| Write | Bytes written to disk per byte of user data | High for small updates (whole pages, plus WAL) | Data is rewritten by each compaction level (often 10 to 30 times in leveled compaction), but all writes are sequential |
| Read | Disk reads per lookup | Low: one descent | Higher: several files may be checked; Bloom filters and caches help |
| Space | Disk used per byte of live data | Some empty space inside pages | Old versions and tombstones until compaction; depends on strategy |

### Compaction strategies

| Strategy | How | Good for | Weak at |
| --- | --- | --- | --- |
| Leveled (RocksDB default, Cassandra LCS) | Each level about 10x the previous; keys do not overlap within a level | Reads and space | Higher write amplification |
| Size-tiered (Cassandra STCS) | Merge files of similar size | Write-heavy workloads | Reads check more files; needs spare disk space during merges |
| Time-window (Cassandra TWCS) | Group files by time window; old windows never merge again | Time series with TTL: whole files expire | Out-of-order writes |

## 4. Variants and trade-offs

| | B-tree | LSM tree |
| --- | --- | --- |
| Write throughput | Good | Excellent, especially for random keys |
| Read latency | Low and predictable | Good, with more variance (compaction, more files) |
| Range scans | Excellent | Good (merge across files) |
| Point reads of missing keys | One descent | Bloom filters needed to avoid checking every file |
| Transactions and locking | Mature, natural fit | Possible (RocksDB, CockroachDB) but more complex |
| Space efficiency | Fragmentation inside pages | Compresses well; temporary space for old versions |
| Background work | Vacuum (Postgres), page flushing | Compaction can compete with foreground I/O |
| Typical choice | OLTP: orders, accounts, inventory | Write-heavy: messages, events, metrics, logs, KV stores |

Many modern systems use an LSM engine under a SQL layer: CockroachDB and TiDB use RocksDB-style stores, and MySQL can run with MyRocks.

## 5. Numbers to remember

| Item | Rough value |
| --- | --- |
| Memtable size | Tens of MB to a few hundred MB |
| Leveled compaction size ratio | About 10x per level |
| Leveled write amplification | Often 10 to 30 times |
| B-tree page | 8 KB (Postgres), 16 KB (InnoDB) |
| Cassandra write path | Commit log append plus memtable insert: sub-millisecond on the node |

## 6. Failure modes

- **Compaction falling behind:** under sustained heavy writes, SSTables pile up, reads slow down and disk fills. Monitor pending compactions; add nodes or throttle writes.
- **Tombstone build-up:** queues modelled as "insert then delete" in Cassandra leave huge numbers of tombstones that reads must skip. Do not use an LSM table as a queue.
- **Write stalls:** RocksDB slows or stops writes when L0 has too many files. Tune flush and compaction threads.
- **B-tree bloat:** Postgres MVCC leaves dead row versions; if vacuum cannot keep up, tables and indexes bloat and slow down.
- **Random primary keys in B-trees:** UUIDv4 keys insert all over the tree, causing page splits and cache misses. Prefer time-ordered keys.

## 7. In the interview

**When to bring it up:** when you choose a store for a write-heavy workload, design a key-value store, or the interviewer asks why a database is fast at writes.

**30-second version:** "Messages are append-mostly at 100,000 writes a second, so I want an LSM-based store like Cassandra: writes go to a commit log and an in-memory table, then are flushed as sorted files, so every disk write is sequential. Reads check a few files with Bloom filters to skip most of them. Orders stay in Postgres, whose B-tree engine gives us predictable reads and transactions."

**Follow-ups:** Why are deletes tricky in an LSM store? What is write amplification? Why do LSM stores need Bloom filters? Which compaction strategy for a TTL-heavy metrics table?

## 8. Practice

<details><summary>Q1. A Cassandra table stores IoT readings with a 30-day TTL. Reads get slower over time and disk usage stays high. What is likely wrong, and what do you change?</summary>

Expired data becomes tombstones that are only removed when compaction merges the files holding them. With size-tiered or leveled compaction, old and new data mix, so expired data lingers and reads skip many tombstones. Use time-window compaction: files are grouped by day, and when a whole window expires the file is dropped in one go.

</details>

<details><summary>Q2. Why can an LSM tree take far more random-key writes per second than a B-tree on the same disk?</summary>

A B-tree must read and rewrite the specific page each key lands on, which means random I/O for random keys. An LSM tree buffers writes in memory and writes them out as large sorted sequential files, so the disk only ever sees sequential writes, which are far faster, especially on spinning disks and still notably on SSDs. The cost is paid later in compaction and on reads.

</details>

## 9. Related

- Concepts: [indexing](indexing.md), [Bloom filter](../08-specialised/bloom-filter.md), [write-ahead log](../07-storage/wal.md), [time-series storage](../07-storage/time-series.md), [SQL vs NoSQL](sql-vs-nosql.md)
- Problems: key-value store, relational database, time-series database

## References

- O'Neil et al., "The Log-Structured Merge-Tree (LSM-Tree)", Acta Informatica, 1996. https://www.cs.umb.edu/~poneil/lsmtree.pdf
- RocksDB wiki, "Leveled Compaction" and "RocksDB Overview". https://github.com/facebook/rocksdb/wiki
- Apache Cassandra documentation, "Compaction". https://cassandra.apache.org/doc/latest/cassandra/managing/operating/compaction/index.html
- Kleppmann, "Designing Data-Intensive Applications", chapter 3. https://dataintensive.net/
