# Search and inverted index

> Module 8: Specialised systems and operations · Depth: standard · Used in: typeahead, e-commerce product search, log search, social media search, document search, job search

**In one line:** a search engine turns every document into terms and builds an inverted index from each term to the documents containing it, so a query reads a few short lists instead of scanning everything, then ranks the matches by relevance.

<!-- anim: inv-index -->

## 1. The problem it solves

`SELECT * FROM products WHERE title LIKE '%running shoes%'` scans every row, can't use a normal B-tree index (the wildcard is at the start), misses "shoe" and "Running", and returns matches in no useful order. With 100 million products and thousands of queries per second, that is hopeless. Users also expect typo tolerance, synonyms, filters, facets ("Brand: Nike (2,341)") and the best results first. Search engines such as Elasticsearch, OpenSearch and Solr (built on Lucene) are designed for exactly this.

## 2. Intuition

The index at the back of a textbook. You don't read the whole book to find "photosynthesis"; you look it up alphabetically and get the page numbers 45, 112 and 260. A search engine builds that index for every word of every document, keeps how often each word appears and where, and when you search for two words it takes the page lists for both and finds pages that appear in both.

## 3. How it works

### Indexing

1. **Analysis:** each text field is run through an analyser: split into tokens, lowercase, remove stop words, stem or lemmatise ("running" to "run"), add synonyms, and for autocomplete create edge n-grams ("sho", "shoe").
2. **Inverted index:** for each term, a **postings list** of document ids, with term frequency and positions (needed for phrase queries). Lists are sorted and compressed.
3. **Doc values / columnar fields:** for sorting, filtering and aggregations (price, brand, date), stored by column.
4. **Segments:** new documents are written to small immutable segments, made searchable after a refresh (about 1 second by default in Elasticsearch: "near real-time"). Segments are merged in the background, like an LSM tree.

### Querying

1. Analyse the query with the same analyser.
2. Fetch postings lists for each term; intersect (AND) or union (OR) them; apply filters (cheap, cacheable bitsets).
3. **Score** each match. BM25 is the standard: terms that are rare across the corpus count more (IDF), repeated terms help with diminishing returns, and long documents are normalised.
4. Return the top K using a heap, plus facet counts if requested.
5. Optional second stage: re-rank the top few hundred with a learning-to-rank model or a semantic model, using signals like popularity, freshness and personalisation.

### Distribution

- The index is split into **shards** (each a Lucene index), and each shard has **replicas** for availability and read throughput.
- A query goes to a coordinating node, which fans it out to one copy of every shard (scatter), gets each shard's top K, and merges them (gather). Latency is set by the slowest shard, so keep shards balanced and replicas warm.
- Documents are routed to shards by hashing the id, or by a routing key (tenant id) so a tenant's queries hit one shard.

### Keeping it in sync with the database

The database stays the source of truth; the search index is a derived read model.

```mermaid
flowchart TB
    APP[Product service]:::svc --> DB[(Products DB<br/>source of truth)]:::db
    DB -.CDC.-> K[Kafka: product changes]:::queue
    K --> IDX[Indexer<br/>enrich, build document]:::svc
    IDX --> ES[(Search cluster<br/>shards x replicas)]:::cache
    U[User]:::client --> SAPI[Search API]:::svc --> ES
    SAPI --> RR[Re-ranker<br/>popularity, personalisation]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

### Workflow: one query

```mermaid
sequenceDiagram
    participant U as User
    participant C as Coordinating node
    participant S1 as Shard 1
    participant S2 as Shard 2
    U->>C: q = red running shoes, filter size 9, top 20
    C->>S1: analyse, match, filter, score, top 20
    C->>S2: same query in parallel
    S1-->>C: 20 doc ids with scores
    S2-->>C: 20 doc ids with scores
    C->>C: merge to global top 20, fetch stored fields
    C-->>U: results and facet counts in 40 ms
```

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Refresh interval | 1 s: new items searchable quickly; longer: higher indexing throughput |
| More shards | More parallelism and capacity; more overhead and more fan-out per query |
| Stemming and synonyms | Better recall; risk of irrelevant matches ("universe" and "university") |
| Keyword (BM25) vs semantic (vector) search | BM25: exact terms, names, codes, cheap. Vectors: meaning and paraphrases. Hybrid search combines both. See [Vector search](vectors-ann.md). |
| Database full-text (Postgres `tsvector`) vs search engine | Database: no extra system, fine for modest scale. Search engine: relevance tuning, facets, scale. |

## 5. In the interview

**When to bring it up:** any "search for…" requirement, typeahead, or log search.

**30-second explanation:** "Products live in Postgres. Changes flow through CDC and Kafka to an indexer that writes to an Elasticsearch cluster with 12 shards and 1 replica each. Queries go through a search API that uses BM25 with filters and facets, then re-ranks the top 200 by popularity and conversion. New products are searchable within about 2 seconds. If the index is lost, we rebuild it from the database."

**Follow-ups interviewers ask:**

- How do you keep the index consistent with the database? (CDC with retries, versioned documents so older updates don't overwrite newer ones, periodic reindex.)
- How do you handle typos? (Fuzzy matching by edit distance, n-grams, "did you mean" suggestions from query logs.)
- How do you scale? (Shards for data size and indexing, replicas for query throughput, routing by tenant.)

## 6. Practice

<details><summary>Q1. Why is `LIKE '%shoe%'` slow, and how does an inverted index avoid it?</summary>

A B-tree index is sorted by the beginning of the value, so a pattern with a leading wildcard can't use it, and the database must scan and pattern-match every row. An inverted index stores, for each term, the list of documents containing it; the query "shoe" goes straight to that term's list, so work is proportional to the matches, not the table size. Analysis (lowercasing, stemming) also lets "Shoes" match "shoe".

</details>

<details><summary>Q2. Users complain that a product they just created doesn't show up in search for several seconds. Is that a bug?</summary>

Probably not. Changes reach the index asynchronously (CDC, Kafka, indexer), and the search engine only makes new segments searchable at each refresh (about 1 second by default). End-to-end, a few seconds is normal eventual consistency. If the creator needs to see it immediately, show the newly created item from the database on their own screens, or index synchronously with a refresh for that one request (`refresh=wait_for`), which is costly if overused.

</details>

## 7. Related

- Concepts: [Vector embeddings and ANN search](vectors-ann.md), [Storage engines (LSM)](../02-databases/storage-engines.md), [Sharding](../03-distributing-data/sharding.md), [Event sourcing and CQRS](../05-async-events/event-sourcing-cqrs.md)
- Problems: typeahead, product search, log search, social media search, web crawler and search engine

## References

- Robertson and Zaragoza, "The Probabilistic Relevance Framework: BM25 and Beyond", Foundations and Trends in IR, 2009. https://www.staff.city.ac.uk/~sbrp622/papers/foundations_bm25_review.pdf
- Elastic documentation, "Near real-time search". https://www.elastic.co/guide/en/elasticsearch/reference/current/near-real-time.html
- Elastic documentation, "Text analysis". https://www.elastic.co/guide/en/elasticsearch/reference/current/analysis.html
- Manning, Raghavan and Schütze, "Introduction to Information Retrieval", Cambridge University Press, 2008. https://nlp.stanford.edu/IR-book/
