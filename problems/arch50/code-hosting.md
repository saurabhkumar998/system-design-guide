# Design a code hosting platform

> Tier: Arch 50 · Difficulty: hard · Concepts: [replication](../../concepts/03-distributing-data/replication.md), [quorums](../../concepts/03-distributing-data/quorums.md), [sharding](../../concepts/03-distributing-data/sharding.md), [message queues](../../concepts/05-async-events/message-queues.md), [search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

**In one line:** host millions of git repositories with push, pull, browsing, pull requests and webhooks, keeping every commit safe and clones fast.

<!-- anim: ch-objects -->

## 1. Clarify requirements

**Functional**

- Create repositories; push and fetch/clone over SSH and HTTPS.
- Browse files, commits, blame and diffs in the web UI.
- Pull requests: compare branches, comment, review, merge.
- Forks; access control (public, private, org teams, branch protection).
- Webhooks and events that trigger CI.
- Code search (mention, can be a separate system).

**Non-functional**

- Durability: an acknowledged push must never be lost.
- Availability for reads and pushes of 99.95% or better.
- Clone and fetch speed, including very large repositories and monorepos.
- Scale: 100M repositories, a few very hot ones (popular open source, company monorepos).

**Out of scope:** CI runners, package registry, issues and wikis (they are ordinary relational data).

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Repositories | 100M, median 5 MB, a few at 10+ GB | About 1 PB of git data, times 3 replicas |
| Pushes | 20M per day | About 250 per second, peaks of 1,000 |
| Fetches and clones | CI clones on every build: 500M per day | About 6,000 per second, mostly from CI |
| Clone bandwidth | 6,000 per second × 2 MB incremental average | About 12 GB/s egress |
| Web page views | 10K per second | Rendered from git data plus relational metadata |
| Hot repo | One monorepo fetched 50K times an hour by CI | Needs caching and replicas |

<!-- anim: est-calc -->

Reads (fetches, clones, page views) outnumber pushes by more than 20 to 1, and CI is the biggest reader.

## 3. API design

```text
git push / fetch over SSH:  ssh git@host org/repo.git   (git-receive-pack / git-upload-pack)
git over HTTPS:             GET  /org/repo.git/info/refs?service=git-upload-pack
                            POST /org/repo.git/git-upload-pack     (protocol v2)
REST:
GET  /repos/{org}/{repo}/contents/{path}?ref=main
GET  /repos/{org}/{repo}/compare/{base}...{head}
POST /repos/{org}/{repo}/pulls        {head, base, title}
PUT  /repos/{org}/{repo}/pulls/{n}/merge  {method: squash, expected_head_sha}
POST /repos/{org}/{repo}/hooks        {url, events: [push, pull_request]}
```

`expected_head_sha` makes merges safe against a branch moving between review and merge.

## 4. Data model

```mermaid
erDiagram
    REPOSITORY {
        bigint repo_id PK
        string owner
        string name
        string visibility
        bigint network_id "fork network"
        string default_branch
    }
    REPLICA_PLACEMENT {
        bigint network_id PK
        string file_servers "3 replicas"
        string checksum
    }
    PULL_REQUEST {
        bigint pr_id PK
        bigint repo_id FK
        string head_ref
        string base_ref
        string head_sha
        string state
    }
    REVIEW_COMMENT {
        bigint id PK
        bigint pr_id FK
        string path
        int line
        string commit_sha
        string body
    }
    WEBHOOK {
        bigint hook_id PK
        bigint repo_id FK
        string url
        string events
    }
    REPOSITORY ||--|| REPLICA_PLACEMENT : "stored on"
    REPOSITORY ||--o{ PULL_REQUEST : has
    PULL_REQUEST ||--o{ REVIEW_COMMENT : has
    REPOSITORY ||--o{ WEBHOOK : notifies
```

Git data itself (objects, packfiles, refs) lives as bare repositories on file servers, not in the relational database. Metadata (users, permissions, pull requests, comments) lives in a sharded relational database.

## 5. High-level design

```mermaid
flowchart TB
    DEV[Developers, CI]:::client --> LB[Load balancers]:::edge
    LB --> GFE[Git frontends<br/>SSH and HTTPS, auth]:::svc
    LB --> WEB[Web and API servers]:::svc
    GFE --> RT[(Repo router<br/>network to replicas)]:::cache
    WEB --> RT
    GFE --> FS1[(File server A<br/>bare repos)]:::db
    GFE --> FS2[(File server B)]:::db
    GFE --> FS3[(File server C)]:::db
    WEB --> GRPC[Git RPC service<br/>diff, blame, tree]:::svc
    GRPC --> FS1
    WEB --> MDB[(Metadata DB<br/>sharded MySQL)]:::db
    GFE --> EV[[Events queue]]:::queue
    EV --> HK[Webhook and CI dispatch]:::svc
    EV --> CS[Code search indexer]:::svc
    WEB --> C[(Caches: rendered diffs, trees)]:::cache
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: ch-flow -->

### A push

```mermaid
sequenceDiagram
    participant D as Developer
    participant G as Git frontend
    participant R as Repo router
    participant F as File servers A B C
    participant E as Events
    D->>G: git push (refs and packfile)
    G->>G: authenticate, check branch protection
    G->>R: replicas for repo network
    R-->>G: A, B, C
    G->>F: stream pack to all three
    F-->>G: objects stored
    G->>F: propose ref update main old to new
    F-->>G: votes from A and B and C
    G->>F: commit ref update
    G-->>D: ok main
    G->>E: push event
```

1. The git frontend authenticates the user (SSH key or token) and checks permissions and branch protection (required reviews, no force push).
2. The router finds the three file servers that hold this repository's fork network.
3. The pack is streamed to all replicas; objects are content-addressed, so this is safe to repeat.
4. The ref update is the only mutable step: replicas vote, and the update commits if a majority agrees and the old value matches (compare and swap).
5. Failure path: a replica that fails the vote is marked stale for that repo and repaired in the background; if fewer than two replicas agree, the push fails and the client can retry safely.

## 6. Deep dives

### Deep dive 1: storing and replicating git data

<!-- anim: quorum-lab -->

- Git is a content-addressed object store (blobs, trees, commits) plus refs (branch names pointing at commits). Objects never change, which makes replication easy; refs change, which needs coordination.
- Replicate whole repositories to three file servers in different racks or zones, coordinated at the application level (as in GitHub's Spokes): stream objects to all, then a quorum vote on ref updates with a checksum of all refs per replica to detect drift.
- Alternatively, keep git on a distributed file system or build an object-store backend for git (as some hosts do). Simpler operations, but git's many small random reads suffer from network latency.
- Background maintenance repacks objects into packfiles with deltas, and builds bitmap and commit-graph indexes so clones don't need to walk history.

### Deep dive 2: forks and very large or very hot repositories

<!-- anim: hdfs-write -->

- **Forks:** all forks of a repository form a network stored together in one shared object pool; each fork has its own refs. A fork costs almost nothing, and pull requests between forks are local operations.
- **Monorepos:** partial clone (fetch objects on demand) and sparse checkout reduce what clients download; commit-graph and bitmap indexes keep server CPU low.
- **CI storms:** thousands of CI jobs cloning the same commit. Serve pack responses from a cache keyed by (wants, haves), offer shallow clones, and put read-only replicas or caching proxies near CI runners.

### Deep dive 3: pull requests, merges and events

<!-- anim: outbox -->

- A pull request is metadata (in the relational DB) pointing at two refs. The diff is computed by git RPC calls on the file servers and cached by (base sha, head sha).
- Mergeability is computed asynchronously after each push to either branch; merging uses `expected_head_sha` so a late push can't be merged without review.
- Merge itself creates a commit in a temporary worktree on the file server and updates the base ref through the same voting path as a push.
- Events (push, PR opened, merged) are published after the ref update commits and delivered to webhooks with retries, signatures and per-hook backoff; a slow customer endpoint must not delay others.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      U1[Users]:::client --> S1[App server with repos on local disk]:::svc --> D1[(MySQL)]:::db
    end
    subgraph X100[100x]
      U2[Users and CI]:::client --> G2[Stateless git frontends]:::svc
      G2 --> R2[(Router)]:::cache
      R2 --> F2[(Thousands of file servers<br/>3 replicas per network)]:::db
      G2 --> PC[(Pack cache near CI)]:::cache
      G2 --> Q2[[Events]]:::queue --> H2[Webhook workers]:::svc
      W2[Web tier]:::svc --> M2[(Sharded metadata DB)]:::db
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Clone CPU | CI clones big repos constantly | Bitmaps, commit-graph, pack caching, shallow and partial clones |
| Hot repository | One repo on three servers | Extra read replicas for hot networks |
| Ref update conflicts | Many pushes to one branch | Compare-and-swap with fast rejection; merge queues |
| Webhook delivery | Slow or failing endpoints | Per-hook queues, retries with backoff, disable after failures |
| Metadata DB | Billions of comments and events | Shard by repository or organisation |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Bare repos on file servers, app-level replication | Git on a network file system | Git's access pattern needs local disk speed |
| Quorum vote on ref updates | Async replication | An acknowledged push survives a server loss |
| Fork networks share objects | Copy on fork | Forks are free; PRs between forks are local |
| Async mergeability and diffs | Compute on page load | Big diffs are expensive; cache by commit pair |
| Events after ref commit | Events from the frontend before commit | No phantom pushes in CI |

## 9. Senior signals

- Separates immutable objects from mutable refs and replicates them differently.
- Places fork networks together and explains why.
- Identifies CI as the dominant reader and designs for it.
- Uses compare-and-swap for ref updates and safe merges.
- Mentions repacking, bitmaps and partial clone for large repos.
- Keeps webhooks isolated per destination.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify git operations, PRs, scale, durability |
| 5 to 10 | Estimate repos, storage, push vs fetch rates |
| 10 to 15 | Git internals: objects and refs |
| 15 to 25 | Architecture: frontends, router, file servers, metadata DB |
| 25 to 33 | Push path with replication and ref voting |
| 33 to 40 | Forks, monorepos, CI load |
| 40 to 45 | Pull requests, events, trade-offs |

**Common mistakes:** storing every object as a row in a database; treating git as plain file storage on S3 without considering latency; ignoring CI clone load; copying the whole repository on fork.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Store code | Plus push and PRs | Plus forks, protection, webhooks, durability |
| Estimation | None | Storage | Plus push vs fetch and CI share |
| Git model | Files | Commits | Objects vs refs, content addressing |
| Replication | Backups | Replicas | Synchronous objects + quorum ref updates + repair |
| Read scaling | Bigger servers | Caches | Bitmaps, pack caches, partial clone, hot replicas |
| Pull requests | Ignored | Diff on request | Async mergeability, safe merge with expected sha |
| Events | Ignored | Webhooks | After commit, retries, per-hook isolation |

## 12. Concepts used

- [Replication](../../concepts/03-distributing-data/replication.md)
- [Quorums](../../concepts/03-distributing-data/quorums.md)
- [Sharding](../../concepts/03-distributing-data/sharding.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)
- [Search and inverted index](../../concepts/08-specialised/search-inverted-index.md)

## References

- GitHub Engineering, "Introducing DGit" (later called Spokes). https://github.blog/2016-04-05-introducing-dgit/
- Pro Git book, "Git Internals: Git Objects". https://git-scm.com/book/en/v2/Git-Internals-Git-Objects
- Git documentation, "Partial clone". https://git-scm.com/docs/partial-clone
