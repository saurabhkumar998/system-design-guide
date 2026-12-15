# Bloom filter

> Module 8: Specialised systems and operations · Depth: short explainer · Used in: [URL shortener](../../problems/arch25/url-shortener.md), web crawler, key-value store, [caching](../04-performance/caching.md) (stopping cache penetration)

**In one line:** a tiny bit array that answers "have I seen this before?" with either "definitely not" or "probably yes", using a few bits per item instead of the item itself.

## 1. The problem it solves

Many systems need a fast membership check on a huge set: has this crawler already fetched this URL, does this username exist, could this key be in this file on disk? Storing the full set in memory is often too expensive. A billion URLs at around 100 bytes each is about 100 GB. Asking the database each time is too slow, and most of the answers are "no" anyway.

A Bloom filter answers the question in memory with about 10 bits per item, about 1.2 GB for that billion. The price is a small, tunable rate of false positives. It never gives a false negative: if it says "not present", the item is certainly not there.

## 2. Intuition

Picture a coat check with a wall of hooks but no tickets. When a coat arrives, three different staff members each pick a hook using their own rule based on the coat's owner's name, and each puts a pin on their hook. Later, someone asks, "Did Priya leave a coat?" The three staff apply their rules to "Priya". If any of their hooks has no pin, Priya never came. If all three hooks have pins, Priya probably came, but other guests might have pinned those same hooks by chance.

## 3. How it works

- Start with an array of **m bits**, all 0, and pick **k hash functions**, each mapping an item to a position from 0 to m−1.
- **Insert:** hash the item k times and set those k bits to 1.
- **Check:** hash the item k times. If any of those bits is 0, the item was never inserted. If all are 1, it was probably inserted.
- **No delete:** clearing a bit could erase evidence of other items that share it. Use a counting Bloom filter (small counters instead of bits) or a cuckoo filter if you need deletes.

Try it. Insert a few words, check others, and press "Find a false positive" to see how unrelated words can land on bits that are already set.

<!-- anim: bloom-play -->

```mermaid
flowchart LR
    Q[Request for key K]:::client --> BF{Bloom filter<br/>in memory}:::cache
    BF -->|any bit is 0:<br/>definitely absent| N[Answer 'not found'<br/>no disk or DB read]:::svc
    BF -->|all bits are 1:<br/>maybe present| DB[(Read disk or database)]:::db
    DB -->|found| Y[Return value]:::svc
    DB -->|not found: a false positive,<br/>costs one wasted read| N
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

## 4. The maths you need

After inserting n items, the chance that a given bit is still 0 is about e^(−kn/m). A false positive needs all k probed bits to be 1, so:

- False positive rate: **p ≈ (1 − e^(−kn/m))^k**
- Best number of hash functions: **k = (m/n) × ln 2**, about 0.7 × bits per item
- Bits needed for a target rate: **m = −n × ln(p) / (ln 2)²**

| Target false positive rate | Bits per item | Hash functions |
| --- | --- | --- |
| 10% | 4.8 | 3 |
| 1% | 9.6 | 7 |
| 0.1% | 14.4 | 10 |

The handy rule: **every extra 4.8 bits per item cuts the false positive rate by 10 times.** The rate also climbs fast if you insert more items than you sized for, so size for the future count.

<!-- anim: bloom-calc -->

In practice you do not need k truly independent hash functions. Two good hashes combined as h1 + i × h2 (for i from 0 to k−1) work just as well, which keeps inserts and checks cheap.

## 5. Variants and trade-offs

| Structure | Deletes | Space | Notes |
| --- | --- | --- | --- |
| Bloom filter | No | Smallest for a given rate | Must be sized up front; rebuild to grow |
| Counting Bloom filter | Yes | About 3 to 4 times larger (4-bit counters) | Counters can overflow in theory |
| Scalable Bloom filter | No | Grows by adding new filters | For when n is unknown; checks get a little slower |
| Cuckoo filter | Yes | Similar to or better than Bloom below about 3% false positives | Inserts can fail when it is very full |
| Hash set | Yes | Stores every item in full | Exact, but 10 to 100 times more memory |

## 6. Used in practice

- **LSM-tree databases** such as Cassandra, HBase and RocksDB keep a Bloom filter per on-disk file (SSTable). A read for a missing key skips every file whose filter says "absent", so it avoids most disk seeks.
- **Web crawlers** check "already seen this URL?" against a Bloom filter before queueing it.
- **Cache penetration defence:** put the set of valid IDs in a Bloom filter in front of the cache, so scans for made-up IDs stop before the database.
- **Redis** offers Bloom and cuckoo filters through the RedisBloom module (`BF.ADD`, `BF.EXISTS`), built into Redis Stack.

## 7. In the interview

**When to bring it up:** when a lot of lookups are for keys that do not exist, and a wasted lookup is expensive (a disk seek, a database query, a network call). Typical places are the URL shortener's custom alias check, a crawler's seen-URL check, and any "is this username taken?" check at scale.

**30-second explanation:** "I'll keep a Bloom filter of existing keys in memory. It uses about 10 bits per key for a 1% false positive rate. If it says a key is absent, we skip the database entirely. If it says present, we do the real lookup, and 1% of the time that lookup finds nothing, which is fine. It can't delete entries, so we rebuild it periodically from the database."

**Follow-ups:** How do you handle deletes? (Counting filter, cuckoo filter, or periodic rebuild.) What if the set grows past the planned size? (The false positive rate climbs quickly; use a scalable filter or rebuild bigger.) Where does it live with many servers? (A copy per server, rebuilt from a snapshot, or a shared one in Redis.)

## 8. Practice

<details><summary>Q1. You need a filter for 500 million usernames with a 0.1% false positive rate. How much memory, and how many hash functions?</summary>

About 14.4 bits per item × 500 million ≈ 7.2 billion bits ≈ 900 MB, with about 10 hash functions. It fits in memory on one server, so each app server can hold its own copy.

</details>

<details><summary>Q2. A colleague proposes using a Bloom filter to check whether a payment was already processed, so duplicates are rejected. What is wrong?</summary>

A false positive would reject a real, new payment as a duplicate, which is not acceptable. A Bloom filter is safe only where a false "yes" leads to a cheap double-check, never to a final decision. Use an exact idempotency-key table instead. A Bloom filter could sit in front of that table to skip lookups for keys that are definitely new.

</details>

## 9. Related

- Concepts: [Caching](../04-performance/caching.md) (cache penetration), storage engines (LSM trees), web crawler URL frontier
- Problems: [URL shortener](../../problems/arch25/url-shortener.md), key-value store, web crawler

## References

- Burton H. Bloom, "Space/Time Trade-offs in Hash Coding with Allowable Errors", Communications of the ACM, 1970. https://dl.acm.org/doi/10.1145/362686.362692
- Kirsch and Mitzenmacher, "Less Hashing, Same Performance: Building a Better Bloom Filter", 2006. https://www.eecs.harvard.edu/~michaelm/postscripts/rsa2008.pdf
- Fan et al., "Cuckoo Filter: Practically Better Than Bloom", CoNEXT 2014. https://www.cs.cmu.edu/~dga/papers/cuckoo-conext2014.pdf
- Redis documentation, "Bloom filter". https://redis.io/docs/latest/develop/data-types/probabilistic/bloom-filter/
