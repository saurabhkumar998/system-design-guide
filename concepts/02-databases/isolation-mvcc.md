# Transaction isolation and MVCC

> Module 2: Databases and data modelling · Depth: standard · Used in: payment gateway, ticket booking, e-commerce (inventory), banking ledger, flash sale

**In one line:** isolation levels decide which effects of concurrent transactions you can see; most databases use MVCC (keeping several versions of each row) so readers never block writers, but the default level still allows anomalies that can lose money.

## 1. The problem it solves

Two requests that read and change the same data at the same time can corrupt it even though each one is correct on its own: two buyers both get the last ticket, a counter loses an increment, a balance goes negative. Databases prevent some of these automatically, but which ones depends on the isolation level, and the defaults (Read Committed in Postgres, Oracle and SQL Server; Repeatable Read in MySQL) do not prevent all of them. Interviewers ask about this in any design that handles money or scarce stock.

## 2. Intuition

Imagine a shared spreadsheet. Full isolation (serializable) is like people taking turns: safe, but slow. MVCC is like everyone getting their own photocopy of the sheet when they start: they can read in peace while others write, but two people can each make a decision from their own copy that is fine alone and wrong together.

## 3. How it works

### The anomalies

| Anomaly | What happens | Example |
| --- | --- | --- |
| Dirty read | You see another transaction's uncommitted change, which may be rolled back | You see a balance that never really existed |
| Non-repeatable read | You read a row twice and get different values, because someone committed in between | A report's totals do not add up |
| Phantom | A repeated query returns new rows that another transaction inserted | "No bookings at 3 pm" is no longer true by the time you insert yours |
| Lost update | Two read-modify-write cycles overlap; one overwrites the other | Stock goes from 10 to 9 after two sales |
| Write skew | Two transactions read the same data, then update different rows based on it, together breaking a rule | Both on-call doctors go off call |

Step through a lost update, an MVCC snapshot and write skew:

<!-- anim: isolation-anomalies -->

### The levels

| Level | Prevents | Still allows | Notes |
| --- | --- | --- | --- |
| Read Uncommitted | Almost nothing | Dirty reads and everything else | Rarely used |
| Read Committed | Dirty reads | Non-repeatable reads, phantoms, lost updates, write skew | Default in Postgres, Oracle, SQL Server |
| Repeatable Read / Snapshot Isolation | Also non-repeatable reads; usually phantoms | Write skew (and lost updates in some engines) | Default in MySQL InnoDB; Postgres's Repeatable Read is snapshot isolation and detects lost updates |
| Serializable | All of the above | Nothing: result equals some one-at-a-time order | Postgres uses Serializable Snapshot Isolation (SSI), which aborts conflicting transactions; others use locking |

### MVCC: how snapshots work

- Every row version carries the ID of the transaction that created it (and, when replaced or deleted, the one that ended it).
- A transaction gets a snapshot: the set of transactions committed when it started (or, in Read Committed, when each statement started).
- A read returns the newest version visible to that snapshot. Writers create new versions instead of overwriting, so **readers never wait for writers and writers never wait for readers**.
- Two writers updating the same row still conflict: the second waits for the first, and then either proceeds (Read Committed) or aborts (Repeatable Read and Serializable in Postgres).
- Old versions are cleaned up once no snapshot needs them (vacuum in Postgres, the undo log purge in InnoDB). Long-running transactions block that clean-up.

```mermaid
sequenceDiagram
    participant A as Txn A (snapshot at t1)
    participant DB as Row: balance
    participant B as Txn B
    Note over DB: v1 = 100 (created by t0)
    A->>DB: read balance
    DB-->>A: 100 (v1 visible)
    B->>DB: UPDATE balance = 50
    Note over DB: v2 = 50 (created by t2), v1 kept
    B->>DB: COMMIT
    A->>DB: read balance again
    DB-->>A: 100 (v2 is newer than A's snapshot)
    A->>DB: UPDATE balance = balance - 30
    alt Repeatable Read or Serializable
        DB-->>A: abort: could not serialize, retry
    else Read Committed
        DB-->>A: applies to v2: 50 - 30 = 20
    end
```

### Ways to prevent lost updates and write skew

| Technique | How | Use when |
| --- | --- | --- |
| Atomic update | `UPDATE items SET stock = stock - 1 WHERE id = 7 AND stock > 0` | A single-row counter or balance |
| Pessimistic lock | `SELECT … FOR UPDATE` locks the rows you read until commit | High contention on a few rows; short transactions |
| Optimistic concurrency | Read a version number; `UPDATE … WHERE id = ? AND version = ?`; retry if 0 rows changed | Low contention; also works across HTTP requests (ETag and If-Match) |
| Constraints | Unique index, check constraint, exclusion constraint | The rule can be expressed as data (one booking per seat per night) |
| Serializable isolation | Let the database detect conflicts and abort | Complex rules over many rows; the app must retry |
| Materialise the conflict | Create a row to lock for the thing being contended (a "slot" row per time slot) | Write skew on rows that do not exist yet |

## 4. Variants and trade-offs

| Approach | Throughput | Safety | App complexity |
| --- | --- | --- | --- |
| Read Committed plus atomic updates and constraints | High | Good for simple invariants | Low |
| Pessimistic locks | Lower under contention; deadlock risk | High | Lock ordering, timeouts |
| Optimistic versions | High when conflicts are rare | High | Retry loops |
| Serializable | Lower; aborts under contention | Highest | Every transaction must be retryable |

## 5. Numbers to remember

- Keep transactions short: milliseconds, never across a user's think time or an external API call.
- Lock waits and serialization failures should be retried a few times with jittered backoff.
- A transaction left open for hours in Postgres stops vacuum and causes bloat across the database.

## 6. Failure modes

- **Check-then-act in application code** (`if stock > 0: stock -= 1`) at Read Committed: lost updates and overselling. Use an atomic conditional update.
- **Deadlocks:** two transactions lock rows in opposite order. Lock in a consistent order; the database will abort one, so retry.
- **Holding locks over network calls:** calling a payment provider inside a transaction holding row locks freezes the table under load. Split into steps with a state machine or a [saga](../06-transactions-resilience/distributed-transactions.md).
- **Assuming "Repeatable Read" means the same thing everywhere:** MySQL and Postgres differ. Check the engine.

## 7. In the interview

**When to bring it up:** any time two users can compete for the same thing: last item in stock, a seat, a username, a balance.

**30-second version:** "To avoid overselling, the purchase runs `UPDATE inventory SET qty = qty - 1 WHERE sku = ? AND qty > 0` and checks that one row changed. That's atomic at Read Committed, with no long locks. For seat booking I'd rely on a unique constraint on (event, seat), so a double booking fails on insert and the second user gets a clear error."

**Follow-ups:** What isolation level does your database default to? What is write skew? Optimistic or pessimistic locking for a flash sale? How do you keep this safe across two services?

## 8. Practice

<details><summary>Q1. A meeting-room booking checks "no overlapping booking exists" and then inserts. At Repeatable Read, two people still double-book. Why, and how do you fix it?</summary>

This is write skew with a phantom: both transactions see no overlapping rows in their snapshots, and each inserts a different new row, so there is no write conflict to detect. Fixes: an exclusion constraint on (room, time range) in Postgres; Serializable isolation with retries; or lock a per-room row (`SELECT … FOR UPDATE` on the room) before checking.

</details>

<details><summary>Q2. A flash sale sells 1,000 items with 100,000 buyers in the first second. Pessimistic locking on one stock row, or something else?</summary>

A single hot row with locks serialises every buyer and becomes the bottleneck. Better: an atomic conditional decrement in Redis (or a pre-split pool of tokens across several rows or keys) to decide winners fast, then write orders asynchronously through a queue, with the database's conditional update as the final guard against overselling.

</details>

## 9. Related

- Concepts: [SQL vs NoSQL](sql-vs-nosql.md), [storage engines](storage-engines.md), [distributed transactions](../06-transactions-resilience/distributed-transactions.md), [idempotency](../05-async-events/idempotency.md)
- Problems: payment gateway, ticket booking, e-commerce store, flash sale, banking ledger

## References

- PostgreSQL documentation, "Transaction Isolation". https://www.postgresql.org/docs/current/transaction-iso.html
- Berenson et al., "A Critique of ANSI SQL Isolation Levels", SIGMOD 1995. https://arxiv.org/abs/cs/0701157
- Ports and Grittner, "Serializable Snapshot Isolation in PostgreSQL", VLDB 2012. https://arxiv.org/abs/1208.4179
- MySQL documentation, "InnoDB transaction isolation levels". https://dev.mysql.com/doc/refman/8.0/en/innodb-transaction-isolation-levels.html
