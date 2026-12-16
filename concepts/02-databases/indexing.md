# Indexing and query optimization

> Module 2: Databases and data modelling · Depth: deep dive · Used in: every problem with a database; especially news feed, e-commerce, typeahead, ride hailing, search engine

**In one line:** an index is a sorted copy of some columns that lets the database jump to the rows it needs instead of reading the whole table; you pay for it with extra storage and slower writes.

<!-- anim: btree-lookup -->

## 1. The problem it solves

Without an index, finding rows means reading every row and checking it: a full table scan. On 100 rows that is fine. On 500 million rows it takes seconds to minutes, burns disk and CPU, and pushes useful data out of memory for everyone else. Most "the database is slow" incidents in real systems are a missing or unusable index, and in interviews, saying which index supports each query shows you understand how your design actually performs.

## 2. Intuition

A book's index at the back is sorted by word and tells you the page numbers. To find "replication" you do not read the book; you jump to R, find the word, and go to those pages. A database index is the same: a sorted structure of key values with pointers to rows. A composite index on (last name, first name) is a phone book: great for "Sharma, Priya" or all "Sharma"s, useless for everyone named "Priya".

## 3. How it works

### The B+ tree

Almost every relational database (and MongoDB) uses B+ trees for indexes.

- Data lives in fixed-size **pages** (8 KB in Postgres, 16 KB in InnoDB). Each tree node is a page.
- **Internal nodes** hold separator keys and child pointers. With keys of a few bytes, one page holds hundreds of them, so the tree is very wide and shallow: 3 to 4 levels cover billions of rows.
- **Leaves** hold the indexed keys in sorted order with a pointer to the row (or the row itself), and are linked to their neighbours, so range scans walk sideways.
- The top levels are almost always in memory, so a lookup is usually one or two disk reads.

Step through a point lookup, a range scan and a query that cannot use the index in the animation at the top.

### Kinds of index

| Kind | What it is | Use it for |
| --- | --- | --- |
| Primary or clustered | The table itself is stored in key order (InnoDB, SQL Server); there can be only one | Lookups and ranges on the primary key are the cheapest possible |
| Secondary | A separate tree pointing to the row (or to its primary key, in InnoDB) | Any other column you filter or sort by |
| Composite | Several columns, sorted by the first, then the second… | Queries filtering on a leftmost prefix of the columns |
| Covering | Includes every column the query reads (Postgres `INCLUDE`) | "Index-only scans" that never touch the table |
| Unique | Rejects duplicate values | Enforcing rules: one account per email, one booking per seat per night |
| Partial | Indexes only rows matching a condition | `WHERE status = 'pending'` on a table where few rows are pending |
| Expression | Indexes a computed value, such as `lower(email)` | Case-insensitive lookups |
| Hash | Hash table: equality only | Exact match; no ranges or sorting |
| Inverted (GIN) and full-text | Maps each word or array element to rows | Text search, JSON and array containment |
| Spatial (R-tree, GiST) and geohash | Indexes locations | Nearby searches (see [geospatial](../08-specialised/geospatial.md)) |

### The leftmost-prefix rule

A composite index on `(user_id, status, created_at)` is sorted by `user_id`, then by `status` inside each user, then by `created_at`. It can narrow down by `user_id`; by `user_id` and `status`; or all three. A range condition on a column stops the narrowing for the columns after it. Without `user_id`, it is not usable for seeking at all. Try combinations:

<!-- anim: index-checker -->

A practical rule for ordering columns: **equality filters first, then the range or sort column.** For "a user's orders, newest first", `(user_id, created_at)` serves both the filter and the `ORDER BY`, so the database reads exactly 20 entries and stops.

### How the database chooses: the query planner

The planner estimates the cost of possible plans from table statistics (row counts, value distributions) and picks the cheapest. It may ignore an index when it expects to read a large share of the table anyway, because a sequential scan beats many random reads. Use `EXPLAIN` (or `EXPLAIN ANALYZE`) to see the plan:

```sql
EXPLAIN ANALYZE
SELECT id, total FROM orders
WHERE user_id = 42 AND status = 'shipped'
ORDER BY created_at DESC LIMIT 20;

-- Good:  Index Scan using orders_user_status_created on orders (rows=20)
-- Bad:   Seq Scan on orders  Filter: (user_id = 42) ... Sort
```

### What indexes cost

- **Writes:** every insert, and every update to an indexed column, must also update each index. Five indexes can make writes several times slower.
- **Space:** indexes can take as much disk as the table itself.
- **Memory:** an index is fast only when its hot part fits in RAM.

Index for the queries you actually run, and drop indexes no query uses.

## 4. Architecture: where indexes live in a scaled system

```mermaid
flowchart TB
    Q[Query: orders for user 42,<br/>newest first]:::client --> R{Router}:::edge
    R -->|hash user_id| S2[(Shard 2)]:::db
    S2 --> L[Local index<br/>user_id, created_at]:::cache
    Q2[Query: orders with status = 'stuck',<br/>any user]:::client --> F{Router}:::edge
    F -->|no shard key:<br/>ask every shard| S1[(Shard 1)]:::db & S2b[(Shard 2)]:::db & S3[(Shard 3)]:::db
    F -.->|better| GI[Global secondary index<br/>or search index fed by CDC]:::queue
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

Once data is sharded, an index on each shard only helps queries that include the shard key. A query on another column must ask every shard (scatter-gather) or use a **global secondary index**, which is itself partitioned by the indexed column and updated asynchronously (as in DynamoDB GSIs), or a separate search index fed by change data capture.

## 5. Workflow: fixing a slow query

1. Find the slow queries: the database's slow-query log or `pg_stat_statements`, sorted by total time.
2. Run `EXPLAIN ANALYZE` on the worst one. Look for sequential scans on big tables, large sorts, and estimated row counts far from actual ones.
3. Check the `WHERE`, `JOIN` and `ORDER BY` columns against existing indexes and the leftmost-prefix rule.
4. Add or reorder a composite index (equality columns first, then range or sort). Build it without locking the table (`CREATE INDEX CONCURRENTLY` in Postgres).
5. Re-run `EXPLAIN ANALYZE` and compare.
6. Failure path: if the planner still ignores the index, the statistics may be stale (`ANALYZE` the table), the query may wrap the column in a function or cast, or the condition may match too many rows for an index to help. Rewrite the query, or add an expression or partial index.

## 6. Variants and trade-offs

| Choice | Option A | Option B |
| --- | --- | --- |
| Many narrow indexes vs few composite | Flexible, but each query may use only one | Fewer, faster for the main queries; design from the query list |
| Covering index | Index-only scans, fastest reads | Larger index, slower writes |
| Offset pagination | `OFFSET 100000` reads and discards 100,000 entries | Keyset (`WHERE created_at < ?`) seeks directly |
| B-tree vs hash | Ranges, sorting, prefix | Equality only, slightly faster |
| Index in the main database vs external search | Consistent with the data, simple | Better text search and faceting, but eventually consistent |

## 7. Numbers to remember

| Item | Value |
| --- | --- |
| Page size | 8 KB (Postgres), 16 KB (InnoDB) |
| B+ tree depth | 3 to 4 levels for billions of rows |
| Index lookup with hot upper levels in memory | About 1 or 2 disk reads; well under 1 ms from cache, around 0.1 to 1 ms from SSD |
| Full scan of 100 GB at about 1 GB/s | About 100 seconds |
| When the planner prefers a scan | Roughly when a query matches more than a few percent to about 10% of rows (depends on storage and statistics) |

## 8. Failure modes

| Problem | Cause | Fix |
| --- | --- | --- |
| Index not used | Function on the column, implicit cast, leading wildcard (`LIKE '%abc'`), wrong column order | Expression index, fix types, trigram or full-text index, reorder |
| Write throughput drops | Too many indexes on a write-heavy table | Remove unused indexes; move analytics queries elsewhere |
| Slow deep pagination | `OFFSET` scans skipped rows | Keyset pagination |
| Locks during index build | Plain `CREATE INDEX` blocks writes | Build concurrently or online |
| Bad plan after data change | Stale statistics | Analyze regularly; monitor plan changes |
| Low-selectivity index | Indexing a boolean or status with 3 values | Partial index on the rare value, or a composite with a selective column first |

## 9. Used in practice

- **Postgres and MySQL** use B+ trees by default, with GIN, GiST and BRIN (Postgres) for text, geometry and huge append-only tables.
- **InnoDB** stores each table clustered by its primary key; secondary indexes store the primary key, so a random UUID primary key scatters inserts across pages. Time-ordered IDs (UUIDv7, Snowflake-style) keep inserts at the end of the tree.
- **DynamoDB** offers local and global secondary indexes; GSIs are updated asynchronously and have their own throughput.
- **Elasticsearch** builds inverted indexes for text and is usually fed from the primary store.

## 10. In the interview

**When to bring it up:** when you write the data model. For each main query, name the index that serves it.

**30-second version:** "The feed query is 'posts by authors I follow, newest first'. The posts table has an index on (author_id, created_at DESC), so for each author we read the newest few entries directly. For the user's own profile page it's the same index. Since we shard by author_id, both queries stay on one shard."

**Follow-ups:** Why not index every column? What does `EXPLAIN` show if the index is unused? How do you index for a query that does not include the shard key? How does a random UUID primary key affect insert performance?

## 11. Practice

<details><summary>Q1. Query: WHERE tenant_id = ? AND created_at > ? ORDER BY created_at. Which index, and why that column order?</summary>

`(tenant_id, created_at)`. Equality on tenant_id first narrows to one tenant's slice; inside that slice entries are sorted by created_at, so the range condition and the ORDER BY are both served by walking the index. The reverse order `(created_at, tenant_id)` would scan all tenants' recent rows.

</details>

<details><summary>Q2. A users table has an index on email, but WHERE lower(email) = ? is slow. Why, and how do you fix it?</summary>

The index stores email as written, and the query compares a computed value, so the planner cannot seek in the index. Create an expression index on lower(email), or store emails already lowercased and query the column directly (and add a unique constraint on the normalised value).

</details>

<details><summary>Q3. An orders table has 12 indexes and inserts are slow. What do you do?</summary>

Check which indexes are actually used (`pg_stat_user_indexes` in Postgres). Drop unused and redundant ones (an index on (a) is redundant if (a, b) exists). Move reporting queries that needed extra indexes to a replica or a warehouse. Each remaining index should serve a real, frequent query.

</details>

## 12. Related

- Concepts: [storage engines](storage-engines.md), [SQL vs NoSQL](sql-vs-nosql.md), [sharding](../03-distributing-data/sharding.md), [search and inverted index](../08-specialised/search-inverted-index.md), [API design](../01-foundations/api-design.md) (cursor pagination)
- Problems: news feed, e-commerce store, typeahead, relational database

## References

- PostgreSQL documentation, "Indexes" and "Using EXPLAIN". https://www.postgresql.org/docs/current/indexes.html
- Markus Winand, "Use The Index, Luke" (SQL indexing for developers). https://use-the-index-luke.com/
- MySQL documentation, "InnoDB clustered and secondary indexes". https://dev.mysql.com/doc/refman/8.0/en/innodb-index-types.html
- Comer, "The Ubiquitous B-Tree", ACM Computing Surveys, 1979. https://dl.acm.org/doi/10.1145/356770.356776
