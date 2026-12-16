# Design a container orchestration control plane

> Tier: Arch 75 · Difficulty: hard · Concepts: [consensus](../../concepts/03-distributing-data/consensus.md), [microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md), [load balancing](../../concepts/04-performance/load-balancing.md), [gossip](../../concepts/03-distributing-data/gossip.md), [observability](../../concepts/08-specialised/observability.md)

**In one line:** the brain of a Kubernetes-like system: engineers declare "run 6 copies of this container", and the control plane places them on machines, keeps them running through failures, and rolls out new versions safely.

<!-- anim: co-reconcile -->

## 1. Clarify requirements

**Functional**

- Accept declarative specs: deployments (replicas, image, resources), services, config, secrets.
- Schedule containers (pods) onto nodes that have enough CPU and memory and match constraints (zones, affinity, taints).
- Keep actual state equal to desired state: restart crashed containers, replace pods on dead nodes.
- Rolling updates and rollbacks; autoscaling of replicas.
- Service discovery and load balancing to healthy pods.

**Non-functional**

- Scale: 5,000 nodes and 150,000 pods per cluster.
- The control plane may be briefly unavailable without stopping running workloads (data plane keeps going).
- Reactions within seconds (failover, scaling); API latency under 1 s at p99.
- Strong consistency for cluster state: two schedulers must never think a pod is on two nodes.
- Extensible: custom resources and controllers.

**Out of scope:** container runtime internals, the network plugin details (mention), multi-cluster federation.

## 2. Estimate

| Quantity | Arithmetic | Result |
| --- | --- | --- |
| Objects | 150K pods + services, endpoints, config, events | About 1M objects, a few GB in the store |
| Node heartbeats | 5,000 nodes every 10 s (lightweight leases) | 500 writes per second |
| Pod status updates | 150K pods, a few updates per pod per hour, bursts on deploys | Hundreds to thousands of writes per second |
| Watches | Every kubelet, controller and proxy watches some objects | Tens of thousands of open watch streams |
| Scheduling | A deploy of 5,000 pods | Must schedule at least 100 pods per second |
| Store limits | Consensus store handles a few thousand writes per second | Writes must be minimised; reads served from caches |

<!-- anim: est-calc -->

The consensus store is the bottleneck by design. The architecture keeps it small and fronts it with one API layer that caches and fans out changes as watches.

## 3. API design

Every object has the same shape: metadata, `spec` (desired) and `status` (observed). The API is REST plus watch:

```text
POST   /apis/apps/v1/namespaces/shop/deployments          {spec: {replicas: 6, template: {...}}}
GET    /api/v1/namespaces/shop/pods?labelSelector=app=web
GET    /api/v1/pods?watch=true&resourceVersion=881234     (stream of ADDED, MODIFIED, DELETED)
PATCH  /api/v1/namespaces/shop/pods/web-7/status          {phase: Running}   (from the kubelet)
POST   /api/v1/namespaces/shop/pods/web-7/binding         {target: node-3}  (from the scheduler)
PUT    ...  with metadata.resourceVersion                  (optimistic concurrency: 409 if stale)
```

`resourceVersion` provides compare-and-swap on every object and a resume point for watches.

## 4. Data model

```mermaid
erDiagram
    DEPLOYMENT {
        string name PK
        int replicas
        string template "pod spec"
        string strategy "rolling update"
        bigint resource_version
    }
    REPLICA_SET {
        string name PK
        string owner FK "deployment"
        string template_hash
        int replicas
    }
    POD {
        string name PK
        string owner FK "replica set"
        string node_name "empty until scheduled"
        string phase "Pending, Running, Failed"
        string resources "cpu, memory requests"
        bigint resource_version
    }
    NODE {
        string name PK
        string capacity
        string allocatable
        string taints
        timestamp lease_renewed
    }
    DEPLOYMENT ||--o{ REPLICA_SET : owns
    REPLICA_SET ||--o{ POD : owns
    NODE ||--o{ POD : runs
```

All objects are stored as key-value pairs in etcd under keys such as `/registry/pods/shop/web-7`, with etcd's revision used as `resourceVersion`.

## 5. High-level design

```mermaid
flowchart TB
    U[kubectl, CI, operators]:::client --> API[API servers<br/>stateless, many replicas]:::svc
    API --> ETCD[(etcd cluster<br/>3 or 5 members, Raft)]:::db
    API --> WC[Watch cache<br/>in each API server]:::cache
    CM[Controller manager<br/>deployment, replica set, node, endpoints]:::svc --> API
    SCH[Scheduler<br/>filter and score]:::svc --> API
    subgraph NODES[Worker nodes]
      KL[Kubelet<br/>runs pods, reports status]:::edge
      KP[Service proxy<br/>routing rules]:::edge
    end
    KL --> API
    KP --> API
    CM -.leader election via lease.-> API
    SCH -.leader election via lease.-> API
    classDef client fill:#ffffff,stroke:#1d2329,color:#1d2329
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef cache fill:#0f8b8d,stroke:#0b6e70,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

<!-- anim: co-flow -->

### Scheduling one pod

```mermaid
sequenceDiagram
    participant C as Replica set controller
    participant A as API server
    participant E as etcd
    participant S as Scheduler
    participant K as Kubelet node 3
    C->>A: create pod web-7 (no node)
    A->>E: write pod
    A-->>S: watch event pod pending
    S->>S: filter nodes, score, pick node 3
    S->>A: bind web-7 to node 3
    A->>E: update pod node name
    A-->>K: watch event pod for node 3
    K->>K: pull image, start containers
    K->>A: status Running and Ready
```

1. Clients write desired state through the API server, which authenticates, validates, runs admission plugins and persists to etcd.
2. Controllers watch the objects they own and reconcile: create, update or delete child objects until observed state matches the spec.
3. The scheduler watches unscheduled pods and binds each to a node.
4. Kubelets watch pods bound to their node, run them, and report status; service proxies watch endpoints to update routing.
5. Failure path: if the control plane is down, nodes keep running existing containers; when it returns, controllers resume from their watch positions. If a node dies, its lease expires and controllers replace its pods elsewhere.

## 6. Deep dives

### Deep dive 1: level-triggered reconciliation

- Controllers don't react to events as commands ("pod died, start one"). They compare whole desired and actual state ("want 6, have 5") every time anything changes, and periodically even when nothing does. Missed events, restarts and duplicates are therefore harmless.
- Each controller is a loop: watch → put keys in a work queue (deduplicated) → reconcile one key → requeue on failure with backoff.
- Only one instance of each controller acts at a time, chosen by leader election on a lease object; standbys take over within seconds.
- Custom resources plus custom controllers ("operators") extend the system with the same pattern.

### Deep dive 2: the store and the API server

<!-- anim: raft -->

- etcd replicates every write through Raft to a majority, giving linearisable reads and writes and a global revision number. It is small by design (a few GB) and is the only stateful component.
- API servers are stateless and horizontally scaled. Each keeps a watch cache: it watches etcd once and serves thousands of client watches and list requests from memory.
- Optimistic concurrency: every update carries the `resourceVersion` it read; a stale write gets 409 and the controller retries with fresh state. Two schedulers can't both bind the same pod.
- Protect the store: rate limits and priority-and-fairness queues in the API server so a misbehaving client can't starve kubelet heartbeats.

### Deep dive 3: scheduling

<!-- anim: lb-sim -->

- Two phases: **filter** nodes that can run the pod (resources free, node selector, taints and tolerations, volume zone), then **score** the rest (spread across zones, least or most allocated, image already present, affinity).
- For large clusters, score only a sample of feasible nodes; the result is good enough and much faster.
- The scheduler assumes the bind will succeed (updates its cache immediately) to schedule the next pod without waiting, and forgets the assumption if the bind fails.
- Preemption: a high-priority pod that doesn't fit can evict lower-priority pods.

## 7. Bottlenecks and scaling

```mermaid
flowchart TB
    subgraph X1[1x]
      A1[One API server]:::svc --> E1[(Single etcd)]:::db
    end
    subgraph X100[100x]
      LB2[Load balancer]:::edge --> A2[API servers with watch caches]:::svc
      A2 --> E2[(etcd 5 members on fast disks)]:::db
      A2 --> E3[(Separate etcd for events)]:::db
      K2[Node leases, not full status]:::edge --> A2
    end
    classDef svc fill:#1d2329,stroke:#8a96a3,color:#ffffff
    classDef db fill:#2f5fd0,stroke:#2448a6,color:#ffffff
    classDef edge fill:#59636e,stroke:#434b53,color:#ffffff
```

| What breaks | When | Fix |
| --- | --- | --- |
| etcd write rate | Heartbeats and status floods | Lightweight lease objects, separate store for events |
| LIST storms | Many clients re-listing after restarts | Watch cache, pagination, resume from resourceVersion |
| One noisy client | Buggy controller in a loop | API priority and fairness, per-client limits |
| Scheduler throughput | Big deploys | Node sampling, assumed binds, parallel filters |
| Very large clusters | Beyond 5,000 nodes | Multiple clusters with a fleet manager |

## 8. Trade-offs made

| Decision | Alternative rejected | Why |
| --- | --- | --- |
| Declarative specs + reconciliation | Imperative commands | Self-healing, idempotent, survives missed events |
| Single strongly consistent store | Each component keeps its own state | One source of truth; no split-brain |
| All components talk only to the API server | Components talk to each other | Loose coupling, uniform auth and audit |
| Watches instead of polling | Periodic polling | Seconds-level reactions with less load |
| Data plane independent of control plane | Nodes depend on masters for every action | Outages of the brain don't kill workloads |

## 9. Senior signals

- Explains level-triggered reconciliation and why it is robust.
- Puts the consensus store at the centre and protects it.
- Uses optimistic concurrency with resource versions.
- Describes filter-and-score scheduling with real constraints.
- Separates control plane availability from workload availability.
- Knows leader election for controllers.

## 10. 45-minute script

| Minutes | What to do |
| --- | --- |
| 0 to 5 | Clarify workloads, scale, failure expectations |
| 5 to 10 | Estimate objects, write rates, watches |
| 10 to 18 | Object model, spec vs status, API with watch |
| 18 to 26 | Components: API server, etcd, controllers, scheduler, kubelets |
| 26 to 33 | Reconcile loops and failure handling |
| 33 to 40 | Scheduling |
| 40 to 45 | Scaling the store and API, trade-offs |

**Common mistakes:** a scheduler that pushes commands to nodes; no single source of truth; event-driven controllers that break on a missed message; letting control-plane outages stop running containers.

## 11. Self-scoring rubric

Score 0 to 2 per line. 11 or more out of 14 is a strong signal.

| Area | 0 | 1 | 2 |
| --- | --- | --- | --- |
| Requirements | Run containers | Plus scheduling | Plus self-healing, rollouts, scale, extensibility |
| State model | Ad hoc | Desired state | Spec/status, resource versions, owners |
| Store | Database | Replicated | Raft store, small, protected by API layer |
| Controllers | Scripts | Event handlers | Level-triggered loops, work queues, leader election |
| Scheduling | Random | Resource fit | Filter, score, constraints, preemption |
| Failures | Ignored | Restart pods | Node leases, eviction, control-plane outage behaviour |
| Scaling | Ignored | More API servers | Watch caches, fairness, store limits |

## 12. Concepts used

- [Consensus](../../concepts/03-distributing-data/consensus.md)
- [Microservice patterns](../../concepts/06-transactions-resilience/microservice-patterns.md)
- [Load balancing](../../concepts/04-performance/load-balancing.md)
- [Gossip and failure detection](../../concepts/03-distributing-data/gossip.md)
- [Observability](../../concepts/08-specialised/observability.md)

## References

- Kubernetes documentation, "Kubernetes components" and "Controllers". https://kubernetes.io/docs/concepts/architecture/controller/
- Burns et al., "Borg, Omega, and Kubernetes" (ACM Queue). https://queue.acm.org/detail.cfm?id=2898444
- Kubernetes documentation, "Scheduling framework". https://kubernetes.io/docs/concepts/scheduling-eviction/scheduling-framework/
