# Merkle tree

> Module 3: Distributing data · Depth: short explainer · Used in: key-value store (anti-entropy repair), cloud file storage (Dropbox-style sync), P2P file transfer, code hosting (Git), backup systems

**In one line:** a tree of hashes where each parent is the hash of its children, so two parties can find exactly which parts of a large dataset differ by comparing a handful of hashes instead of the data itself.

## 1. The problem it solves

Two replicas each hold 500 GB and should be identical, but a few keys differ because one replica missed some writes. Sending all the data, or even a hash of every key, to compare them costs a lot of network and time. A Merkle tree lets the replicas compare one root hash; if it matches, they are done. If not, they walk down only the branches that differ and end up with the exact ranges to sync. The same idea lets a downloader verify a file chunk from an untrusted peer, and lets Git tell instantly whether two directories are identical.

## 2. Intuition

Two librarians want to check that their copies of a 30-volume encyclopedia match. Instead of reading every page aloud, each computes one fingerprint for the whole set. Different? Then compare a fingerprint for volumes 1 to 15 and one for 16 to 30. Only the half that differs is split again, then again, until they find the one volume, and then the one page, that is different.

## 3. How it works

1. Split the data into leaves: key ranges, file chunks or blocks.
2. Hash each leaf.
3. Each parent node stores the hash of its children's hashes, up to a single **root hash**.
4. To compare two trees, compare roots. If they match, everything matches. If not, compare the children and follow only the mismatches down to the leaves.
5. To prove one leaf belongs to a tree with a known root, you need only the sibling hashes along its path (log₂ N hashes), not the whole dataset.

Change some ranges on replica B and compare: only mismatching branches are explored.

<!-- anim: merkle-compare -->

```mermaid
flowchart TB
    R["root = H(H12 + H34)"]:::bad --> H12["H12 = H(H1 + H2)"]:::cache
    R --> H34["H34 = H(H3 + H4)"]:::bad
    H12 --> L1[H1: keys 0–249]:::db
    H12 --> L2[H2: keys 250–499]:::db
    H34 --> L3[H3: keys 500–749]:::db
    H34 --> L4[H4: keys 750–999<br/>differs: sync this range]:::bad
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

With 1 million leaves, a single differing leaf is found by comparing about 2 × 20 = 40 hashes.

## 4. Variants and trade-offs

| Use | What the leaves are | Note |
| --- | --- | --- |
| Replica repair (Cassandra, Riak, Dynamo) | Hash ranges of keys | Trees are built per range; rebuilding them is expensive, so repair is scheduled |
| File sync and dedupe | Content-defined chunks of files | Only changed chunks are uploaded |
| Git | Files (blobs) and directories (trees) | A commit hash covers the whole snapshot |
| Integrity proofs (BitTorrent v2, certificate transparency, blockchains) | Data blocks or records | Prove membership with a short path of hashes |

Trade-off: the tree must be kept up to date as data changes (or rebuilt periodically), and very fine leaves cost memory while very coarse leaves mean syncing more data per difference.

## 5. In the interview

**When to bring it up:** in a key-value store design when you discuss how replicas that missed writes catch up (anti-entropy), and in file-sync or backup systems when you discuss what to upload.

**30-second version:** "Read repair and hinted handoff fix most gaps, but for replicas that were down for a long time we run anti-entropy: each node builds a Merkle tree over each key range, and two replicas compare trees from the root down. Only ranges whose hashes differ are streamed, so a repair over terabytes moves only the few MB that actually differ."

## 6. Practice

<details><summary>Q1. Why compare hashes level by level instead of sending a list of all key hashes?</summary>

A list of every key's hash is proportional to the number of keys (billions), even when the replicas are almost identical. Walking the tree costs only a few hashes per differing leaf (about 2 × log₂ N each), and a single matching root ends the comparison immediately when nothing differs.

</details>

<details><summary>Q2. A peer sends you chunk 37 of a file. How can you check it is genuine without downloading the whole file?</summary>

You hold the trusted root hash (from the publisher's metadata). The peer sends the chunk plus the sibling hashes along its path to the root. You hash the chunk, combine it with the siblings up the path, and check you get the trusted root. A forged chunk produces a different root.

</details>

## 7. Related

- Concepts: [quorums and conflict resolution](quorums.md) (anti-entropy), [gossip](gossip.md), [client-server vs P2P](../01-foundations/client-server-vs-p2p.md), [Bloom filter](../08-specialised/bloom-filter.md)
- Problems: key-value store, cloud file storage, P2P file transfer, code hosting

## References

- Ralph Merkle, "A Digital Signature Based on a Conventional Encryption Function", CRYPTO 1987. https://link.springer.com/chapter/10.1007/3-540-48184-2_32
- Apache Cassandra documentation, "Repair". https://cassandra.apache.org/doc/latest/cassandra/managing/operating/repair.html
- Git documentation, "Git Internals: Git Objects". https://git-scm.com/book/en/v2/Git-Internals-Git-Objects
