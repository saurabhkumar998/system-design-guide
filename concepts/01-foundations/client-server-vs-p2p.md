# Client-server vs peer-to-peer

> Module 1: Foundations and interview method · Depth: short explainer · Used in: P2P file transfer, video conferencing, chat, CDN, multiplayer game

**In one line:** in client-server, a central service does the work and clients ask it; in peer-to-peer, every participant both asks and serves, so capacity grows with the number of users.

## 1. The problem it solves

Every distributed system has to decide who holds the data and who does the work. Putting it all on servers you control is simple and safe, but your servers must carry every byte for every user. Spreading the work across users' own machines adds their bandwidth and storage, but you lose control and gain a lot of complexity. Knowing both models lets you explain why almost every product is client-server, and spot the few places where peer-to-peer pays off.

## 2. Intuition

A library is client-server: one building holds the books, and readers come to it. If a million people want the same book, the library needs a million copies or a very long queue. A group of friends passing a book around is peer-to-peer: after the first person reads it, they hand it on, and with chapters copied in parallel, the more friends there are, the faster everyone gets it.

## 3. How it works

<!-- anim: p2p-distribution -->

```mermaid
flowchart TB
    subgraph CS[Client-server]
      direction TB
      S[(Server)]:::db --> C1[Client]:::client
      S --> C2[Client]:::client
      S --> C3[Client]:::client
    end
    subgraph P2P[Peer-to-peer]
      direction TB
      T[Tracker:<br/>who has which chunks]:::svc -.-> P1[Peer]:::client
      T -.-> P2[Peer]:::client
      T -.-> P3[Peer]:::client
      P1 <--> P2
      P2 <--> P3
      P1 <--> P3
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
```

- **Client-server:** clients send requests; servers hold the data and logic. The server side scales by adding machines behind a load balancer. Almost all web and mobile products work this way.
- **Peer-to-peer:** peers find each other (through a tracker, a distributed hash table, or a signalling server) and then exchange data directly. A file is split into chunks so peers can upload pieces they already have while still downloading the rest.
- **Hybrid:** most real "P2P" products keep a central part for discovery, login and coordination, and use direct connections only for the heavy data. Video calls use a signalling server to set up the call, then send media peer to peer (WebRTC) when the network allows, falling back to a relay server when it does not.

Why P2P scales for distribution: to send a file of size F to N users, the server alone needs at least N × F / server upload. With peers, the total upload capacity is the server's plus N × each peer's, so time stops growing in line with N. Try it:

<!-- anim: p2p-calc -->

## 4. Variants and trade-offs

| | Client-server | Peer-to-peer |
| --- | --- | --- |
| Capacity | Grows with the servers you pay for | Grows with the number of peers |
| Control and security | Full: you enforce rules and check data | Weak: peers can lie, cheat or leave |
| Consistency | Easy: one source of truth | Hard: no central authority |
| Availability | Depends on your servers | Data disappears when the peers holding it go offline |
| Network reach | Clients reach a public server easily | NAT and firewalls block many direct connections |
| Cost | You pay for all bandwidth | Users contribute bandwidth |
| Examples | Web apps, APIs, databases | BitTorrent, WebRTC media, blockchains, IPFS |

## 5. In the interview

**When to bring it up:** for large file distribution (game patches, OS updates), one-to-one or small-group video calls, or when the question explicitly mentions peer-to-peer. Otherwise assume client-server and do not spend time on it.

**30-second version:** "We'll keep login, discovery and metadata on our servers. For the heavy media between two users, we connect them directly with WebRTC to cut our bandwidth bill and latency, and we fall back to a TURN relay when NAT blocks a direct path, which happens for a meaningful minority of users."

**Follow-ups:** How do peers find each other? (Tracker, DHT or signalling server.) What if a peer sends corrupt data? (Hash every chunk, for example with a [Merkle tree](../03-distributing-data/merkle-tree.md).) What about NAT? (STUN to discover public addresses, TURN to relay.)

## 6. Practice

<details><summary>Q1. Why does a video conferencing app with 50 participants not send video peer to peer between everyone?</summary>

A full mesh needs each participant to upload their video 49 times, which no home connection can handle, and each device would decode 49 streams. Large calls use a selective forwarding unit (SFU): each participant uploads once to the server, which forwards streams to the others, often at lower quality for thumbnails. Peer to peer only works well for 1-to-1 or very small calls.

</details>

<details><summary>Q2. A game company ships a 50 GB update to 10 million players on launch day. How could peer-to-peer help, and what is still needed centrally?</summary>

Players who have already downloaded chunks upload them to others, taking load off the CDN and making the launch spike cheaper. Centrally you still need the manifest of chunk hashes (so peers can verify every chunk), a tracker or discovery service, and the CDN as a fallback and seed. Blizzard's launcher used this approach for years.

</details>

## 7. Related

- Concepts: [network protocols](network-protocols.md), [CDN and edge delivery](../04-performance/cdn.md), [Merkle tree](../03-distributing-data/merkle-tree.md)
- Problems: P2P file transfer, video conferencing, multiplayer game

## References

- Kurose and Ross, "Computer Networking: A Top-Down Approach", chapter 2 (distribution time for client-server vs P2P). https://gaia.cs.umass.edu/kurose_ross/index.php
- Bram Cohen, "Incentives Build Robustness in BitTorrent", 2003. https://www.bittorrent.org/bittorrentecon.pdf
- MDN, "WebRTC connectivity" (signalling, ICE, STUN, TURN). https://developer.mozilla.org/en-US/docs/Web/API/WebRTC_API/Connectivity
