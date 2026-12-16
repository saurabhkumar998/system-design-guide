# OLTP vs OLAP

> Module 2: Databases and data modelling · Depth: short explainer · Used in: user analytics pipeline, A/B testing, metrics aggregation, real-time dashboard, ad click prediction, any "and the business wants reports" follow-up

**In one line:** OLTP databases run the product (many small reads and writes of whole rows, by key); OLAP systems answer questions about the business (few huge queries over a few columns of billions of rows), so they store data by column and are fed from the OLTP side.

## 1. The problem it solves

Sooner or later someone asks for "revenue by country by day" or "how many users did X then Y". Running that on the production database scans the whole orders table, takes minutes, evicts the hot data from memory and slows the product for everyone. The fix is a separate analytical system built for those queries. In interviews, saying "analytics go to a warehouse via CDC, not to the primary" is the expected senior answer.

## 2. Intuition

A shop's till handles one sale at a time, fast, all day: that is OLTP. At the end of the quarter, the accountant takes every receipt and adds up totals by category: that is OLAP. You would not let the accountant work at the till during opening hours.

## 3. How it works

| | OLTP | OLAP |
| --- | --- | --- |
| Typical query | `SELECT * FROM orders WHERE id = 42` | `SELECT country, SUM(amount) FROM orders GROUP BY country` |
| Rows touched | A handful, by key | Millions to billions |
| Columns touched | Most of the row | A few of many |
| Writes | Constant small inserts and updates | Bulk loads or streaming appends |
| Latency target | Milliseconds | Seconds is fine |
| Storage layout | Row-oriented | Column-oriented, heavily compressed |
| Examples | PostgreSQL, MySQL, DynamoDB | Snowflake, BigQuery, Redshift, ClickHouse, Apache Druid, Pinot |

**Why columns:** a column store keeps each column in its own file. An aggregate reads only the columns it needs, and values of one column are similar, so they compress very well (often 5 to 10 times) and can be processed in batches with vectorised CPU instructions. Compare the bytes read:

<!-- anim: row-vs-column -->

### How data gets there

```mermaid
flowchart TB
    APP[Services]:::svc --> DB[(OLTP database)]:::db
    DB -->|CDC: change stream| K[Kafka]:::queue
    APP -->|click and product events| K
    K -->|stream ingest, seconds| RT[(Real-time OLAP<br/>Druid, Pinot, ClickHouse)]:::db
    K -->|batch, hourly or daily| LAKE[(Data lake<br/>Parquet on object storage)]:::db
    LAKE --> WH[(Warehouse<br/>BigQuery, Snowflake)]:::db
    RT --> DASH[Live dashboards]:::client
    WH --> BI[Reports and ML]:::client
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

- **ETL / ELT:** extract from sources, load into the warehouse, transform there with SQL.
- **CDC:** stream every committed change from the database log, so the warehouse stays minutes or seconds behind without querying production.
- **Star schema:** a central fact table (one row per order or click) with dimension tables (user, product, date) around it, the classic warehouse model.

## 4. Variants and trade-offs

| Option | Freshness | Query flexibility | Cost |
| --- | --- | --- | --- |
| Read replica of the OLTP DB | Seconds | Full SQL, but row-store speed | Low; fine for small data |
| Batch warehouse | Hours | Very high | Pay per query or per compute time |
| Real-time OLAP store | Seconds | Good for predefined dimensions | Higher operational effort |
| Lakehouse (Parquet + Iceberg or Delta tables) | Minutes to hours | High; many engines on one copy | Cheap storage |

## 5. In the interview

**When to bring it up:** when requirements include dashboards, reports, analytics, counts by dimension, or ML training data.

**30-second version:** "The product database stays for the app. Every change is streamed by CDC into Kafka, and from there into ClickHouse for the live dashboard (seconds behind) and into the warehouse for daily reports. Analysts never query the primary."

**Follow-ups:** How fresh must the dashboard be? How do you handle late events? Why not just a read replica?

## 6. Practice

<details><summary>Q1. A dashboard needs "orders per minute by city" for the last hour, updating every few seconds, at 20,000 orders per second. Where do you compute it?</summary>

Not in the OLTP database. Stream order events into a real-time OLAP store (Druid, Pinot or ClickHouse) that ingests from Kafka and pre-aggregates by minute and city, or run a stream processor that maintains the per-minute counts and writes them to a small table. The dashboard queries those aggregates.

</details>

<details><summary>Q2. Why is SELECT * slow and expensive in a column store?</summary>

Each column is stored separately, so fetching every column means reading every column file and stitching rows back together. Column stores are fast because queries read only a few columns; in pay-per-byte warehouses such as BigQuery, SELECT * also costs more.

</details>

## 7. Related

- Concepts: [SQL vs NoSQL](sql-vs-nosql.md), [stream processing](../05-async-events/stream-processing.md), [time-series storage](../07-storage/time-series.md), [Kafka](../05-async-events/kafka.md)
- Problems: user analytics pipeline, real-time dashboard, metrics aggregation, CDC pipeline

## References

- Stonebraker et al., "C-Store: A Column-oriented DBMS", VLDB 2005. https://dl.acm.org/doi/10.5555/1083592.1083658
- Melnik et al., "Dremel: Interactive Analysis of Web-Scale Datasets", VLDB 2010. https://research.google/pubs/dremel-interactive-analysis-of-web-scale-datasets-2/
- ClickHouse documentation, "Why is ClickHouse so fast?". https://clickhouse.com/docs/concepts/why-clickhouse-is-so-fast
