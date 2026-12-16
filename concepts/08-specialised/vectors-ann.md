# Vector embeddings and ANN search

> Module 8: Specialised systems and operations · Depth: standard · Used in: semantic search, recommendations, retrieval-augmented generation (RAG) for chatbots, image similarity, duplicate detection, typeahead with meaning

**In one line:** a model turns items into vectors so that similar meaning means nearby vectors; an approximate nearest neighbour (ANN) index then finds the closest vectors among millions in milliseconds by checking only a small, well-chosen fraction of them.

<!-- anim: ann-ivf -->

## 1. The problem it solves

Keyword search fails when words differ but meaning matches: "cheap flights" vs "budget airfare", or a photo of a red sneaker vs another photo of a red sneaker. Recommendations need "items like the ones this user enjoyed". AI assistants need to fetch the passages most relevant to a question before answering. All of these become one operation: given a query vector, find the K most similar vectors. Comparing against every vector (exact search) costs N distance computations per query; at 100 million vectors of 768 dimensions that is far too slow and expensive.

## 2. Intuition

Imagine every song placed on a huge map where similar songs sit close together. To find songs like the one you're playing, you don't measure the distance to every song in the world. You go to the right neighbourhood and look around there. You might miss one great match that happens to sit just across a neighbourhood boundary; that is the "approximate" in ANN, and you can look in more neighbourhoods if you need higher accuracy.

## 3. How it works

### Embeddings

- An **embedding model** maps text, images or users to a fixed-length vector (for example 384, 768 or 1,536 numbers).
- Similarity is measured with **cosine similarity** or **dot product** (or Euclidean distance). Normalised vectors make cosine and dot product equivalent.
- The same model must embed both the stored items and the queries. Changing the model means re-embedding everything.

### ANN index types

| Index | Idea | Strengths | Weaknesses |
| --- | --- | --- | --- |
| Flat (exact) | Compare with every vector | Perfect recall, simple | O(N) per query; fine up to roughly 1 million with GPUs or SIMD |
| IVF (inverted file) | Cluster vectors with k-means; search only the nprobe closest clusters | Simple, memory-light, works well with compression | Recall drops for queries near cluster edges; needs training |
| HNSW (graph) | Multi-layer graph where each vector links to its near neighbours; search greedily walks the graph | Excellent recall and speed; supports inserts | Memory hungry (graph links); slower to build |
| Product quantisation (PQ) | Compress each vector into a few bytes of codes | 10 to 50 times less memory | Lower accuracy; often paired with re-ranking on full vectors |
| DiskANN and similar | Graph index designed for SSDs | Billions of vectors on one machine | More complex |

Tuning knobs trade **recall** (share of true neighbours found) against **latency and cost**: nprobe for IVF, `ef_search` for HNSW. Recall of 95% to 99% is typical.

### Filtering and hybrid search

- Real queries add filters: "similar products **in stock, under ₹2,000**". Filtering after ANN can return too few results; filtering during the search (supported by most vector databases) or partitioning the index by a common filter (tenant, language) works better.
- **Hybrid search** combines BM25 keyword scores and vector similarity (for example with reciprocal rank fusion), because vectors miss exact matches like product codes and names.

### Diagram: retrieval for a support chatbot (RAG)

```mermaid
flowchart TB
    DOCS[Help articles]:::client --> CH[Chunker<br/>split into passages]:::svc --> EM[Embedding model]:::svc --> VDB[(Vector index<br/>HNSW + metadata)]:::cache
    Q[User question]:::client --> EQ[Embed the question]:::svc --> VDB
    VDB -->|top 20 passages| RR[Re-ranker<br/>cross-encoder]:::svc
    KW[(Keyword index BM25)]:::db --> RR
    EQ --> KW
    RR -->|top 5 passages| LLM[Language model<br/>answers with citations]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

### Workflow: one semantic search

1. Embed the query (5 to 50 ms on a model server, cacheable for repeated queries).
2. Search the ANN index with filters for the top 100 candidates (1 to 10 ms).
3. Optionally re-rank with a more precise but slower model, plus business signals.
4. Return the top 10 with their metadata.

## 4. Variants and trade-offs

| Choice | Trade-off |
| --- | --- |
| Dedicated vector database (Pinecone, Milvus, Weaviate, Qdrant) vs extension (pgvector, Elasticsearch, OpenSearch) | Dedicated: scale and features. Extension: one less system, transactional with your data, fine to tens of millions. |
| HNSW vs IVF-PQ | HNSW: best recall and latency, needs RAM (vectors plus about 1.5 times for links). IVF-PQ: far less memory, lower recall, good for billions. |
| Dimensions | More dimensions capture more but cost memory and time; many models allow shortened vectors. |
| Freshness | HNSW supports inserts; deletes are often marked and cleaned up later; heavy churn needs periodic rebuilds. |

Memory estimate: 100 million vectors × 768 dimensions × 4 bytes = about 307 GB for raw float32, plus HNSW links. With 8-bit quantisation, about 77 GB; with PQ at 64 bytes each, about 6.4 GB.

## 5. In the interview

**When to bring it up:** semantic or "similar items" search, recommendations (candidate generation), RAG for chatbots, image or duplicate detection.

**30-second explanation:** "Items are embedded with a 768-dimension model and stored in an HNSW index sharded by category, with metadata filters for stock and price. A query is embedded, we fetch the top 100 by cosine similarity at about 97% recall, merge with BM25 results, re-rank and return 10. New items are embedded by a stream consumer within a minute. Model changes trigger a full re-embed into a new index, then a switch."

**Follow-ups interviewers ask:**

- Why approximate? (Exact is O(N) per query; ANN gives 95%+ recall at a tiny fraction of the cost.)
- How do you measure quality? (Recall against exact search on a sample, plus offline relevance labels and online click-through.)
- What if you change the embedding model? (Vectors aren't comparable across models; re-embed everything into a new index and switch over.)

## 6. Practice

<details><summary>Q1. You need "similar products" for 50 million products, 2,000 queries per second, under 50 ms. Sketch it.</summary>

Embed product titles, descriptions and images into 512-dimension vectors offline, and update on product changes through a stream. Store them in an HNSW index: 50 million × 512 × 4 bytes is about 100 GB raw, so shard by category (or use 8-bit quantisation to fit on fewer nodes) and add replicas to reach 2,000 queries per second. At query time, look up the product's own vector (no model call needed), search its shard for the top 50 with filters (in stock, same region), re-rank by popularity and margin, and cache results for popular products since "similar to X" changes slowly.

</details>

<details><summary>Q2. In your IVF index, users searching for items near cluster boundaries get worse results. Why, and what are your options?</summary>

IVF searches only the nprobe clusters whose centroids are closest to the query. A query near a boundary has true neighbours in clusters that weren't probed, so recall drops. Options: raise nprobe (more clusters scanned, higher latency), use more clusters with a higher nprobe for finer partitions, switch to a graph index such as HNSW that doesn't have hard boundaries, or add overlap by assigning vectors near boundaries to more than one cluster.

</details>

## 7. Related

- Concepts: [Search and inverted index](search-inverted-index.md), [Geospatial indexing](geospatial.md), [Caching patterns](../04-performance/caching.md), [Sharding](../03-distributing-data/sharding.md)
- Problems: recommendation system, semantic search, chatbot with retrieval, image search, duplicate content detection

## References

- Malkov and Yashunin, "Efficient and robust approximate nearest neighbor search using Hierarchical Navigable Small World graphs", IEEE TPAMI, 2018. https://arxiv.org/abs/1603.09320
- Jégou, Douze and Schmid, "Product Quantization for Nearest Neighbor Search", IEEE TPAMI, 2011. https://ieeexplore.ieee.org/document/5432202
- Johnson, Douze and Jégou, "Billion-scale similarity search with GPUs" (FAISS), 2017. https://arxiv.org/abs/1702.08734
- Subramanya et al., "DiskANN: Fast Accurate Billion-point Nearest Neighbor Search on a Single Node", NeurIPS 2019. https://papers.nips.cc/paper/2019/hash/09853c7fb1d3f8ee67a61b6bf4a7f8e6-Abstract.html
- pgvector, "Open-source vector similarity search for Postgres". https://github.com/pgvector/pgvector
