# Design a multiplayer game backend

> Tier: More problems · Difficulty: hard · Concepts: [network protocols](../../concepts/01-foundations/network-protocols.md), [load balancing](../../concepts/04-performance/load-balancing.md), [multi-region](../../concepts/08-specialised/multi-region.md), [Redis patterns](../../concepts/04-performance/redis-patterns.md), [message queues](../../concepts/05-async-events/message-queues.md)

**In one line:** the backend for a fast online game: matchmaking players of similar skill near each other, running each match on an authoritative game server that keeps everyone in sync over the internet, and handling progression, leaderboards and cheating.

<!-- anim: mg-net -->

## 1. Clarify requirements

**Functional**

- Players log in, form parties, queue for a mode; matchmaking by skill, region and party size.
- A match of 10 to 100 players runs for 5 to 30 minutes in real time.
- Results update ranks, stats, inventory and leaderboards.
- Reconnect to an ongoing match after a disconnect.

**Non-functional**

- 5M concurrent players at peak, 100K concurrent matches.
- Round-trip under 100 ms for most players; smooth movement despite jitter and packet loss.
- Server-authoritative to limit cheating.
- Matchmaking under 60 seconds for most players.

**Out of scope:** game rendering, store and payments (mention), voice chat.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Matches | 5M players ÷ 50 per match | 100K concurrent matches |
| Game servers | 4 matches per CPU core-set host | About 25K server processes |
| Bandwidth | 30 Hz × 1 KB per player snapshot | About 30 KB/s per player: 150 GB/s across all players |
| Inputs | 60 Hz × 50 bytes | Small upstream |
| Matchmaking | 5M players, 20-minute matches | About 4K players entering the queue per second |

<!-- anim: est-calc -->

## 3. API design

```text
HTTPS (platform services):
POST /v1/matchmaking/tickets {mode, party_id, regions_ping: {ap-south: 32, eu-west: 140}} -> {ticket_id}
GET  /v1/matchmaking/tickets/{id}    -> {status, server: {ip, port, session_token}}
POST /v1/matches/{id}/results        (from game server only, signed)
UDP (game protocol, custom):
client -> server: {seq, ack, inputs: [{tick, move, aim, buttons}]}           (inputs repeated until acked)
server -> client: {tick, ack, snapshot_delta: {entities}, events: [...]}       (delta against last acked snapshot)
```

## 4. Data model

```mermaid
erDiagram
    PLAYER {
        string player_id PK
        string region
        int mmr "skill rating"
    }
    TICKET {
        string ticket_id PK
        string party_id
        string mode
        int mmr_avg
        string pings
        timestamp created_at
    }
    MATCH {
        string match_id PK
        string server_address
        string region
        string state
        timestamp started_at
    }
    RESULT {
        string match_id PK
        string player_id PK
        int placement
        string stats
        int mmr_delta
    }
    PLAYER ||--o{ RESULT : earns
    MATCH ||--o{ RESULT : produces
```

## 5. High-level design

```mermaid
flowchart TB
    PL[Game clients]:::client --> GWAPI[Platform API<br/>auth, party, store]:::edge
    GWAPI --> MM[Matchmaker<br/>pools by mode and region]:::svc
    MM --> TQ[(Ticket pools in memory)]:::cache
    MM --> AL[Fleet allocator]:::svc
    AL --> FL[Game server fleets per region<br/>warm, autoscaled]:::svc
    PL -->|UDP| FL
    FL --> RES[[Match results stream]]:::queue
    RES --> PROG[Progression, ranks, stats]:::svc --> PDB[(Player DB)]:::db
    RES --> LB[(Leaderboards)]:::cache
    RES --> AC[Anti-cheat analysis]:::svc
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: mg-flow -->

### One server tick

```mermaid
sequenceDiagram
    participant C as Client
    participant S as Game server
    C->>C: read input, predict own movement
    C->>S: inputs for ticks 1203 and 1204
    S->>S: apply inputs in tick order, simulate physics
    S->>S: build per-player visible state, delta vs last ack
    S-->>C: snapshot tick 1204
    C->>C: reconcile prediction, interpolate others
```

1. Players join a matchmaking pool with their skill rating and pings to each region; the matchmaker forms balanced matches, relaxing constraints as waiting time grows.
2. The allocator gives the match a warm game server in the best region and returns its address and a session token.
3. Clients send inputs over UDP; the authoritative server simulates at a fixed tick rate and sends each player a delta-compressed snapshot of what they can see.
4. Clients predict their own movement for responsiveness, reconcile with server snapshots, and render other players slightly in the past with interpolation.
5. At the end, the server publishes signed results; progression, ranks and leaderboards update asynchronously.
6. Failure path: if a client drops, its slot is held for a reconnect window; if a game server crashes, the match is lost (state is in memory) and players are compensated and re-queued, which is why servers are kept simple and stable.

## 6. Deep dives

### Deep dive 1: networking model

- UDP with a custom reliability layer: state snapshots are unreliable (a newer one replaces an old one), important events are resent until acknowledged.
- Delta compression against the last snapshot each client acknowledged; interest management sends only what a player can see or hear.
- Client-side prediction for your own actions; server reconciliation corrects mistakes smoothly.
- Interpolation buffers for other players hide jitter; lag compensation rewinds hitboxes to what the shooter saw, within a limit.

### Deep dive 2: matchmaking

- Pools keyed by mode and region; tickets carry skill, party size, pings.
- A matching loop runs every second: group by skill bands, widen the band and allowed ping as tickets wait.
- Team balancing: split players so team average skill is close; parties stay together.
- Skill ratings (Elo, Glicko, TrueSkill-style) update from results.

### Deep dive 3: fleets, scale and cheating

- Game servers are stateful and long-lived per match; scale by allocating ready servers and draining hosts only after matches end.
- Keep a buffer of warm servers per region sized to the match start rate; scale buffers ahead of daily peaks and launches.
- Cheating: the server validates all actions (speed, cooldowns, line of sight); never trust client-reported positions or hits. Statistical detection after the fact (impossible accuracy) and client integrity checks add layers.
- Leaderboards in sorted sets; seasonal resets.

<!-- anim: redis-leaderboard -->

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      P1[Players]:::client --> H1[One host-player server]:::svc
    end
    subgraph X100[100x]
      P2[Players worldwide]:::client --> M2[Matchmaker per region]:::svc --> A2[Allocator]:::svc
      A2 --> F2[Warm fleets in many regions]:::svc
      F2 --> R2[[Results stream]]:::queue --> S2[Progression and leaderboards]:::svc
    end
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef queue fill:#7a4fd6,stroke:#5e3bb0,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| Latency | Players far from servers | Regional fleets, ping-aware matchmaking |
| Bandwidth | Large matches, high tick rates | Delta compression, interest management |
| Match start spikes | Launches, events | Warm server buffers, queue messaging |
| Long queues | Rare skill levels or regions | Widening constraints over time |
| Cheating | Modified clients | Authoritative server, validation, detection |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Authoritative dedicated servers | Peer-to-peer or player-hosted | Fairness, anti-cheat, at hosting cost |
| UDP with custom reliability | TCP | No head-of-line blocking for state |
| In-memory match state | Replicated match state | Simplicity and speed; crashes are rare |
| Prediction and interpolation | Show raw server state | Responsiveness and smoothness |

## 9. Senior signals

- Explains tick rate, snapshots, prediction, interpolation and lag compensation.
- Picks UDP and explains reliability per message type.
- Designs matchmaking with widening constraints and pings.
- Treats game servers as stateful fleets with warm buffers.
- Builds anti-cheat on server authority.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify genre, match size, latency targets |
| 5 to 10 | Estimate matches, servers, bandwidth |
| 10 to 15 | APIs and data model |
| 15 to 25 | Matchmaking and allocation |
| 25 to 35 | Networking model |
| 35 to 45 | Results, anti-cheat, scaling, trade-offs |

**Common mistakes:** sending positions from clients and trusting them; TCP for everything; no prediction; stateless thinking for game servers; ignoring region and ping in matchmaking.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Play online | Plus matchmaking | Plus latency, scale, anti-cheat, reconnect |
| Networking | Request/response | UDP | Snapshots, deltas, prediction, interpolation |
| Authority | Client trusted | Server checks | Fully authoritative with lag compensation |
| Matchmaking | Random | Skill | Skill, ping, parties, widening |
| Fleet | One server | Autoscale | Warm buffers, regional fleets, draining |
| Progression | Ignored | DB update | Async results, ratings, leaderboards |
| Cheating | Ignored | Validation | Validation plus detection layers |

## 12. Concepts used

- [Network protocols](../../concepts/01-foundations/network-protocols.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Multi-region](../../concepts/08-specialised/multi-region.md)
- [Redis patterns](../../concepts/04-performance/redis-patterns.md)
- [Message queues](../../concepts/05-async-events/message-queues.md)

## References

- Valve, "Source Multiplayer Networking". https://developer.valvesoftware.com/wiki/Source_Multiplayer_Networking
- Gabriel Gambetta, "Fast-Paced Multiplayer". https://www.gabrielgambetta.com/client-server-game-architecture.html
