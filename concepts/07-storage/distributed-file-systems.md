# Distributed file systems: GFS, HDFS

> Module 7: Storage internals · Depth: short explainer · Used in: data lake, log storage, batch analytics (MapReduce, Spark), web crawler storage, ML training data

**In one line:** a distributed file system splits huge files into large blocks, stores several copies of each block on cheap machines, and keeps all the metadata on a central master that tells clients where to read and write.

<!-- anim: hdfs-write -->

## 1. The problem it solves

In the early 2000s Google needed to store and process web crawls and logs measured in petabytes, made of files many gigabytes in size, on thousands of cheap servers that failed every day. No single machine could hold the data, and traditional network file systems weren't built for that scale or that failure rate. The Google File System (GFS), and later its open-source cousin HDFS, solved it by treating failure as normal and optimising for large sequential reads and appends rather than small random edits.

## 2. Intuition

A library too big for one building spreads its books across many branch libraries, tearing each giant book into 128-page volumes and keeping three copies of each volume in different branches. A central catalogue knows which branch holds which volume, but never stores books itself. To read, you ask the catalogue once, then go straight to a branch. If a branch burns down, the catalogue sees the missing copies and has other branches make new ones.

## 3. How it works

- **Master (GFS master, HDFS NameNode):** holds the namespace (directory tree), the mapping from files to blocks, and where each block's replicas live, all in memory for speed. It also handles leases, placement and re-replication. It never sits in the data path.
- **Chunk servers (HDFS DataNodes):** store blocks as ordinary local files, report the blocks they hold, and send heartbeats.
- **Large blocks:** 64 MB in GFS, 128 MB by default in HDFS. Fewer blocks means less metadata on the master and long sequential reads.
- **Replication:** 3 copies by default, placed across racks (one local, two on another rack) so a rack failure loses no data. Erasure coding is an option for colder data.
- **Writes:** pipelined from client to DataNode to DataNode, then acknowledged back (see the stepper). Files are written once and appended to; random overwrites are not supported (HDFS) or discouraged (GFS).
- **Reads:** the client asks the master for block locations, caches them, and reads from the nearest replica. Checksums on every block catch silent corruption.
- **Data locality:** batch jobs (MapReduce, Spark) are scheduled on the machines that already hold the blocks, so the computation moves to the data instead of the data moving across the network.

```mermaid
flowchart TB
    CL[Client or Spark job]:::client -->|metadata: open, locate blocks| NN[NameNode<br/>namespace + block map in RAM]:::svc
    NN -.edit log + checkpoints.-> JN[(Journal nodes<br/>HA metadata log)]:::db
    SB[Standby NameNode]:::svc -.reads the same log.-> JN
    CL -->|data: read and write blocks| DN1[(DataNode rack A)]:::db
    CL --> DN2[(DataNode rack B)]:::db
    DN1 -->|pipeline copy| DN2 --> DN3[(DataNode rack B)]:::db
    DN1 -.heartbeats, block reports.-> NN
    DN2 -.-> NN
    DN3 -.-> NN
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

## 4. Variants and trade-offs

| Strength | Limitation |
| --- | --- |
| Huge files, high sequential throughput | Bad at many small files: each file and block costs NameNode memory (roughly 150 bytes per object) |
| Tolerates constant machine failures | Single master was a bottleneck and single point of failure, fixed by HA standby and federation |
| Data locality for batch processing | Write once, append only; no random updates |
| Runs on cheap commodity hardware | Higher latency than local disks; not for serving user requests |

Where things went next: Google replaced GFS with **Colossus**, which spreads metadata across a scalable database (Bigtable) instead of one master. Many companies now use **object storage** (S3, GCS) as the data lake instead of HDFS, separating storage from compute, with table formats such as Apache Iceberg, Delta Lake and Hudi on top for transactions and schema.

## 5. In the interview

Bring it up for batch analytics, a web crawler's raw page store or large log archives. Explain the split: one metadata service, many data servers, large blocks, 3 replicas across racks, clients reading data directly from data servers. Mention the small-files problem and that a modern design would often use object storage with Spark and a table format instead.

## 6. Practice

<details><summary>Q1. A team stores 500 million small JSON files (10 KB each) in HDFS and the NameNode runs out of memory. Why, and what do you suggest?</summary>

The NameNode keeps an in-memory object for every file and every block. 500 million files means at least a billion objects, around 150 GB of heap, even though the data is only 5 TB. Combine the small files into large ones: write them as batched, columnar files (Parquet or ORC) of hundreds of MB, or container formats such as SequenceFiles or HAR archives. Better still, buffer the incoming records (for example in Kafka) and write them in hourly batches. Alternatively, move to object storage, which has no single metadata server limit.

</details>

<details><summary>Q2. Why does the client send data through a pipeline of DataNodes instead of sending three copies itself?</summary>

Sending three copies would use three times the client's upload bandwidth and make the client the bottleneck. In a pipeline the client sends each packet once; each DataNode stores it and forwards it to the next, so the data crosses the client's link once and the copies are made in parallel inside the cluster. Placing the second and third replicas on the same remote rack means only one transfer crosses between racks.

</details>

## 7. Related

- Concepts: [Block, file and object storage](storage-types.md), [RAID and durability](raid.md), [Replication](../03-distributing-data/replication.md), [OLTP vs OLAP](../02-databases/oltp-vs-olap.md)
- Problems: web crawler, log aggregation, data lake, search engine indexing

## References

- Ghemawat, Gobioff and Leung, "The Google File System", SOSP 2003. https://research.google/pubs/the-google-file-system/
- Shvachko et al., "The Hadoop Distributed File System", IEEE MSST 2010. https://ieeexplore.ieee.org/document/5496972
- Apache Hadoop documentation, "HDFS Architecture". https://hadoop.apache.org/docs/stable/hadoop-project-dist/hadoop-hdfs/HdfsDesign.html
- Google Cloud blog, "A peek behind Colossus, Google's file system". https://cloud.google.com/blog/products/storage-data-transfer/a-peek-behind-colossus-googles-file-system
