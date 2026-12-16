# Back-of-the-envelope estimation

> Module 1: Foundations and interview method · Depth: deep dive · Used in: every problem, first in [URL shortener](../../problems/arch25/url-shortener.md)

**In one line:** turn "lots of users" into a few rounded numbers (requests per second, bytes stored, bytes moved) and use them to pick the design.

<!-- anim: est-funnel -->

## 1. The problem it solves

Design choices only make sense at a given scale. A chat app for 1,000 people runs on one server with one database. A chat app for 500 million people needs partitioned storage, a fleet of connection servers and a fan-out system. Without numbers, you cannot tell which one you are designing, and the interviewer cannot tell whether your choices are justified or just fashionable.

Estimation gives you those numbers in about five minutes. It does not need to be accurate. It needs to be within a factor of about 10, because that is enough to decide between "one machine", "a handful" and "a fleet", and between "fits in memory" and "needs a cluster".

## 2. Intuition

Think of planning food for a wedding. You do not count every guest's appetite. You say: about 200 guests, about 3 dishes each, about 300 g a dish, so around 180 kg of food and a kitchen that can turn out 600 plates in an hour. Each number is rough, but together they tell you whether you need a home kitchen or a catering company. Estimation in system design is the same move: a chain of rough multiplications that ends in a decision.

## 3. How it works

### The chain

Every estimate follows the same chain. Start from users, convert to actions, convert to per-second rates, and then to bytes.

```mermaid
flowchart TB
    A[Daily active users]:::client --> B[Actions per user per day<br/>split into writes and reads]:::svc
    B --> C[Requests per day]:::svc
    C -->|"÷ 86,400, about 10⁵"| D[Average QPS]:::svc
    D -->|"× 2 to 10"| E[Peak QPS]:::bad
    C -->|"× bytes per write"| F[Storage per day]:::db
    F -->|"× 365 × years × replicas"| G[Total storage]:::db
    E -->|"× bytes per response"| H[Peak bandwidth]:::edge
    E -->|"÷ QPS per server"| I[Servers needed]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
    classDef bad fill:#e8251a,stroke:#b51a12,color:#ffffff
```

1. **Users.** Ask for daily active users (DAU). If the interviewer leaves it to you, pick a round number and say why, for example "a large social app, so 100 million DAU".
2. **Actions.** How many writes and reads does an average user make a day? Writes are usually far fewer than reads. The ratio between them (often 1:10 to 1:1000) shapes the whole design.
3. **Per second.** Divide daily counts by 86,400. Round it to 100,000 (10⁵) to keep the arithmetic easy: 10 million a day is about 100 per second.
4. **Peak.** Traffic is not flat. Multiply the average by 2 to 3 for a normal daily peak, and by 10 or more for events such as a sale or a match.
5. **Storage.** Writes per day × size of each write × days kept × number of replicas.
6. **Bandwidth.** Peak reads × response size. Large media usually means a CDN.
7. **Servers.** Peak QPS ÷ what one server handles, plus headroom.

### Rules that make the arithmetic fast

- **Round early.** 86,400 becomes 100,000. 365 becomes 400 if that helps. 2.7 becomes 3. Say "about" and move on.
- **Use powers of ten.** Write 2 million as 2 × 10⁶. Multiplying is then adding exponents.
- **Keep units on every number.** "20 per second", "4 TB per day". Most mistakes are unit mistakes, such as bits instead of bytes.
- **State what each number means.** "6,000 reads per second at peak is more than one database should take, so we need a cache." The conclusion is the point.

### Powers of two and ten

| Power | Exact | Approximate | Name |
| --- | --- | --- | --- |
| 2¹⁰ | 1,024 | 10³, a thousand | 1 KB |
| 2²⁰ | 1,048,576 | 10⁶, a million | 1 MB |
| 2³⁰ | about 1.07 billion | 10⁹, a billion | 1 GB |
| 2⁴⁰ | about 1.1 trillion | 10¹², a trillion | 1 TB |
| 2⁵⁰ | about 1.13 × 10¹⁵ | 10¹⁵ | 1 PB |

### Time conversions

| Per day | Per second (average) |
| --- | --- |
| 1 million | about 12 |
| 10 million | about 120 |
| 100 million | about 1,200 |
| 1 billion | about 12,000 |

A month is about 2.5 million seconds and a year about 31.5 million (call it 3 × 10⁷).

## 4. The latency ladder

The other half of estimation is knowing how long things take. You do not need exact figures, but you do need the order of magnitude, because each step down the ladder is roughly 10 to 100 times slower than the one above. Tick "human scale" to feel the gaps: if a memory read took 100 seconds, a round trip to another continent would take almost 5 years.

<!-- anim: latency-ladder -->

What this means for design:

- **Memory beats disk, and nearby beats far.** That is the whole reason for caches, CDNs and keeping data in the same region as the service.
- **Sequential beats random.** Reading 1 MB in one go from disk is far cheaper than 256 random 4 KB reads. Log-structured storage, Kafka and write-ahead logs all exploit this.
- **Round trips add up.** A page that makes 10 sequential calls to a service 1 ms away spends at least 10 ms waiting. Batch calls, or run them in parallel.
- **The speed of light is a hard floor.** About 150 ms round trip between continents, whatever you do in software. Serving global users fast means being near them.

## 5. Workflow: a worked estimate

The animation at the top walks through a photo-sharing app. Here it is as a table you can copy into an interview.

| Step | Working | Result | What it means |
| --- | --- | --- | --- |
| Users | Given | 10M DAU | Medium-large product |
| Uploads | 10M × 0.2 | 2M a day | |
| Write QPS | 2M ÷ 10⁵ | About 20/s, about 60/s peak | One database primary is fine for metadata |
| Read QPS | 20 × 100 views | About 2,000/s, about 6,000/s peak | Read-heavy: add a cache, use replicas |
| Storage | 2M × 2 MB | 4 TB a day, about 7 PB in 5 years | Images go to object storage, not a database |
| Metadata | 2M × 1 KB × 365 × 5 | About 3.7 TB | Fits on a few database nodes |
| Bandwidth | 6,000 × 200 KB thumbnails | About 1.2 GB/s peak | Serve images from a CDN |

### Failure path: when an estimate goes wrong

The common mistakes, and how to catch them:

1. **Mixing bits and bytes.** Network links are quoted in bits per second, storage in bytes. 1 Gbit/s is 125 MB/s.
2. **Forgetting replicas and overhead.** Storage with 3 replicas and 30% index and format overhead is about 4 times the raw size.
3. **Using the average for capacity.** Servers must handle the peak, not the average.
4. **Losing a factor of 1,000.** Sanity-check the result against something you know: "20,000 writes a second is about what a well-tuned single Postgres primary can take", "7 PB is far more than any single database".

Use the calculator below to check your own numbers.

<!-- anim: est-calc -->

## 6. Variants and trade-offs

There are a few styles of estimating. Pick one based on what the interviewer gives you.

| Style | Start from | Good for | Risk |
| --- | --- | --- | --- |
| Top-down | Total users, then actions per user | Consumer products | The DAU guess dominates everything |
| Bottom-up | One server's capacity, then how many are needed | Infrastructure (caches, queues, load balancers) | You need to know per-node numbers |
| Ratio-driven | A known ratio, such as reads to writes | Shaping the architecture fast | Easy to forget absolute scale |
| Skip it | The interviewer says scale is not the focus | Saving time for deep dives | Only skip when told to |

## 7. Numbers to remember

| Thing | Rough capacity |
| --- | --- |
| A stateless web or API server | 1,000 to 10,000 simple requests per second, depending on work per request |
| Relational database primary (Postgres or MySQL) on good hardware | Around 10,000 writes per second and more reads; much less for complex queries |
| Redis or Memcached node | About 100,000 operations per second or more |
| Kafka broker | Hundreds of MB per second of writes |
| One open WebSocket connection | Tens of KB of memory; a tuned server holds hundreds of thousands to about a million |
| A typical server | 32 to 128 cores, 128 to 512 GB of RAM, a few to tens of TB of SSD, 10 to 25 Gbit/s network |

| Object | Rough size |
| --- | --- |
| A row of user metadata | 1 KB |
| A tweet-like post | 300 bytes of text, about 1 KB with metadata |
| A compressed photo | 200 KB to 2 MB |
| One minute of HD video | 50 to 100 MB at upload; a few MB per resolution after encoding |
| A UUID | 16 bytes (36 as text) |

These are orders of magnitude for interview reasoning, not benchmarks. Always say "roughly".

## 8. Failure modes

| Mistake | Symptom in the interview | Fix |
| --- | --- | --- |
| Spending 15 minutes on arithmetic | No time left for the design | Cap it at about 5 minutes; round hard |
| Numbers with no conclusions | Interviewer asks "so what?" | End each line with what it implies |
| False precision | "11,574.07 QPS" | "About 12,000" |
| Ignoring the peak | Underprovisioned design | Always multiply by a peak factor |
| Estimating the wrong thing | Bandwidth for a text-only service | Estimate only what affects a decision |

## 9. Used in practice

Real capacity planning works the same way, just with measured inputs instead of guesses: load tests give the per-server QPS, analytics give the actions per user, and a headroom target (often 30 to 50%) covers peaks and failures. Large companies also plan for losing a whole data centre or region, so each remaining one must be able to take the extra load (N+1 or N+2 planning).

## 10. In the interview

**When:** right after clarifying requirements, before the API. Ask, "Should I estimate scale, or would you rather I go straight to the design?" Most interviewers want a quick estimate.

**30-second version:** "100 million daily users, each posting once and reading 50 times: that is about 1,000 writes and 50,000 reads a second, around 150,000 reads at peak. At 1 KB a post, writes add about 100 GB a day, around 180 TB over 5 years. So this is read-heavy, the data needs to be partitioned, and the read path needs a cache."

**Follow-ups:** How did you get the peak factor? What if the read to write ratio is 10 times higher? How many cache nodes would that need? What would you measure in production to replace these guesses?

## 11. Practice

<details><summary>Q1. A messaging app has 50M DAU, each sending 40 messages a day of about 200 bytes. Estimate write QPS and storage for one year.</summary>

Messages per day: 50M × 40 = 2 × 10⁹. Write QPS: 2 × 10⁹ / 10⁵ = 20,000 a second on average, about 60,000 at peak. Storage: 2 × 10⁹ × 200 B = 400 GB a day, about 150 TB a year before replication, around 450 TB with 3 replicas. Conclusion: writes are heavy enough to need a partitioned store built for writes (such as Cassandra), not a single relational primary.

</details>

<details><summary>Q2. A service gets 3,000 requests per second at peak. Each request takes 20 ms of CPU. How many 16-core servers do you need?</summary>

Each core handles 1,000 ms / 20 ms = 50 requests a second, so a 16-core server handles about 800. 3,000 / 800 ≈ 4 servers. Add headroom for failures and spikes (about 30%, and at least one spare), so 5 to 6 servers.

</details>

<details><summary>Q3. A video platform serves 1M concurrent viewers at 5 Mbit/s each. What is the egress bandwidth, and what does it imply?</summary>

1M × 5 Mbit/s = 5 Tbit/s, about 625 GB/s. No origin data centre serves that alone, so video must come from a CDN with caches near viewers. The origin only serves cache misses.

</details>

## 12. Related

- Concepts: [the interview method](interview-method.md), [scaling from 0 to 1M users](scaling-0-to-1m.md), [caching](../04-performance/caching.md)
- Problems: [URL shortener](../../problems/arch25/url-shortener.md), and every Arch 25 problem's "Estimate" section

## References

- Jeff Dean, "Designs, Lessons and Advice from Building Large Distributed Systems" (LADIS 2009 keynote, source of the original latency list). https://www.cs.cornell.edu/projects/ladis2009/talks/dean-keynote-ladis2009.pdf
- Colin Scott, "Latency Numbers Every Programmer Should Know" (interactive, by year). https://colin-scott.github.io/personal_website/research/interactive_latency.html
- Google SRE book, "Software Engineering in SRE" and capacity planning chapters. https://sre.google/sre-book/table-of-contents/
