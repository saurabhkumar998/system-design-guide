# Block, file and object storage

> Module 7: Storage internals · Depth: short explainer · Used in: image hosting, video streaming, file sharing (Dropbox-style), backup service, data lake, database hosting

**In one line:** block storage gives a server a raw disk, file storage gives many servers a shared folder tree, and object storage gives everyone a huge, cheap bucket of whole files addressed by key over HTTP.

<!-- anim: storage-kinds -->

## 1. The problem it solves

Every system stores bytes, but the access pattern decides what kind of storage fits. A database rewrites small 8 KB pages thousands of times a second and needs sub-millisecond latency. A legacy app expects a folder it can open and append to from several servers. A photo app stores billions of images written once and read many times. Using the wrong kind costs either performance (a database on object storage) or money and scale (petabytes of photos on block volumes).

## 2. Intuition

Block storage is a blank notebook with numbered pages that only one person writes in: fast to flip to any page and change a line. File storage is a shared filing cabinet with labelled folders that the whole office can open, with rules so two people don't edit the same file at once. Object storage is a warehouse with a counter: you hand over a sealed box with a label and get it back by its label. You can't change something inside a box; you hand in a new box.

## 3. How it works

| | Block | File | Object |
| --- | --- | --- | --- |
| Unit | Fixed-size block (512 B to 4 KB) by number | File in a directory tree | Whole object (bytes plus metadata) by key |
| Interface | Disk device (iSCSI, NVMe); a file system or database sits on top | POSIX or NFS/SMB: open, seek, write, rename, lock | HTTP API: PUT, GET, DELETE, LIST by prefix |
| Updates | In place, any block | In place, appends, renames | Replace the whole object (multipart upload for large ones) |
| Sharing | Usually one server at a time | Many servers mount the same share | Any number of clients, anywhere |
| Latency | About 0.1 to 1 ms | About 1 to 10 ms | About 10 to 100 ms for the first byte |
| Scale | One volume up to tens of TB | Up to petabytes, metadata limits | Practically unlimited objects and bytes |
| Durability | Replicated in a zone | Replicated, often across zones | 11 nines by design, erasure coded across zones |
| Cost (cloud, rough) | Highest per GB | Middle | Lowest, with colder tiers cheaper still |
| Examples | AWS EBS, GCP Persistent Disk, local NVMe | AWS EFS, NFS, Azure Files, HDFS (file-like) | Amazon S3, Google Cloud Storage, Azure Blob, MinIO, Ceph |
| Use for | Databases, boot disks, message broker logs | Shared app data, legacy software, home folders | Media, backups, logs, data lakes, static websites |

Object storage details that come up in interviews:

- **Flat namespace:** "folders" are just key prefixes (`photos/u7/9f2.jpg`). Listing by prefix is fine; renaming a "folder" means copying every object.
- **Multipart upload:** large files are uploaded in parallel parts (5 MB to 5 GB each) and combined; failed parts are retried alone.
- **Presigned URLs:** the server signs a short-lived URL so clients upload or download directly to the bucket, without the bytes passing through app servers.
- **Storage classes and lifecycle rules:** move objects to cheaper tiers (infrequent access, archive) after N days automatically.
- **Consistency:** S3 now gives strong read-after-write consistency for new and overwritten objects.

```mermaid
flowchart TB
    U[User app]:::client -->|1 request upload URL| API[API server]:::svc
    API -->|2 presigned PUT URL| U
    U -->|3 PUT photo directly| S3[(Object store<br/>photos bucket)]:::db
    S3 -->|4 event: object created| Q[Queue]:::queue --> W[Thumbnail worker]:::svc
    W --> S3
    API --> DB[(Metadata DB on block storage<br/>photo id, owner, key)]:::db
    CDN[CDN]:::edge -->|GET on miss| S3
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

## 4. Variants and trade-offs

| Trade-off | Notes |
| --- | --- |
| Local NVMe vs network block volume | Local is faster and cheaper but lost when the instance dies; network volumes survive and can be reattached |
| Object store vs file share for media | Object store is cheaper, scales further and works with CDNs; file share only when software needs POSIX |
| Hot vs cold tiers | Cold tiers cost far less to store but charge to read and may take minutes to hours to restore |
| Metadata in object tags vs a database | Keep searchable metadata (owner, size, created) in a database; object metadata is not queryable |

## 5. In the interview

Say it in one line per box: "Photos go to object storage via presigned URLs and are served through a CDN; metadata lives in a database on block volumes; a lifecycle rule moves originals older than 90 days to a cheaper tier." Interviewers mainly check that you don't put large blobs in the database and don't route uploads through your app servers.

## 6. Practice

<details><summary>Q1. Why not store user-uploaded images as BLOBs in the main SQL database?</summary>

It bloats the database: backups, replication and restores get much slower, the buffer pool fills with image bytes instead of hot rows, and database storage costs several times more per GB than object storage. Serving images through the database also puts read load on your most precious component. Store the image in object storage, keep only its key and metadata in the database, and serve it through a CDN.

</details>

<details><summary>Q2. A team runs Kafka brokers. Which storage type do the brokers use, and why not object storage?</summary>

Block storage (local disks or network volumes), because brokers append to log files and read them back with low latency, and they need a normal file system with fast sequential I/O and fsync. Object storage cannot append, and its per-request latency is far too high for the hot path. Many Kafka setups now use tiered storage: recent segments on block disks, older segments offloaded to object storage, which suits long retention cheaply.

</details>

## 7. Related

- Concepts: [RAID and durability](raid.md), [Distributed file systems](distributed-file-systems.md), [Write-ahead log](wal.md), [CDN and edge delivery](../04-performance/cdn.md)
- Problems: image hosting, video streaming, file sharing service, backup system

## References

- AWS documentation, "What is Amazon S3?". https://docs.aws.amazon.com/AmazonS3/latest/userguide/Welcome.html
- AWS documentation, "Amazon S3 strong consistency". https://aws.amazon.com/s3/consistency/
- AWS documentation, "Uploading objects with presigned URLs". https://docs.aws.amazon.com/AmazonS3/latest/userguide/PresignedUrlUploadObject.html
- AWS documentation, "Amazon EBS volume types". https://docs.aws.amazon.com/ebs/latest/userguide/ebs-volume-types.html
