/* Visuals for Arch 25 problems: consensus system, API gateway, key-value store, relational database. */
{
  /* ================= Consensus / coordination service ================= */
  SD.register('cs-flow', box => SD.stepper(box, {
    title: 'A coordination service (ZooKeeper or etcd style)', h: 360,
    nodes: [
      { id: 'a', label: 'Client A', sub: 'job runner', kind: 'svc', x: 90, y: 90, w: 130, badge: 'above' },
      { id: 'b', label: 'Client B', sub: 'job runner', kind: 'svc', x: 90, y: 280, w: 130, badge: 'below' },
      { id: 'l', label: 'Server 1', sub: 'Raft leader', kind: 'edge', x: 400, y: 180, w: 150, badge: 'above' },
      { id: 'f1', label: 'Server 2', sub: 'follower', kind: 'edge', x: 620, y: 90, w: 140, badge: 'above' },
      { id: 'f2', label: 'Server 3', sub: 'follower', kind: 'edge', x: 620, y: 280, w: 140, badge: 'below' },
      { id: 's', label: 'Storage', sub: 'protected resource', kind: 'db', x: 830, y: 180, w: 120, h: 56, badge: 'above' }
    ],
    edges: [['a', 'l'], ['b', 'l'], ['l', 'f1'], ['l', 'f2'], ['a', 's'], ['b', 's']],
    scenarios: [
      { name: 'Take a lock', intro: 'A lock is a key created with a lease; writes go through the Raft log.', steps: [
        { from: 'a', to: 'l', msg: 'grant lease 10 s → lease 7', text: 'Client A opens a session: a lease that stays alive only while A sends keep-alives.' },
        { from: 'a', to: 'l', msg: 'txn: if /lock missing, create with lease 7', text: 'A asks to create /lock only if it does not exist (compare-and-set), tied to its lease.' },
        { from: 'l', to: 'f1', msg: 'append entry 51', text: 'The leader appends the request to its log and replicates it.' },
        { from: 'l', to: 'f2', msg: 'append entry 51', state: { l: 'committed 51 (2 of 3)' }, text: 'Once a majority (2 of 3) have it, entry 51 is committed and applied to every server\'s key-value state.' },
        { from: 'l', to: 'a', msg: 'OK, revision 51', res: true, state: { a: 'holds lock, token 51' }, text: 'A holds the lock. The revision number 51 doubles as a fencing token: it only ever increases.' }
      ] },
      { name: 'Wait with a watch', intro: 'Waiters subscribe to changes instead of polling.', state: { a: 'holds lock, token 51' }, steps: [
        { from: 'b', to: 'l', msg: 'create /lock → exists', text: 'Client B tries and fails because A holds it.' },
        { from: 'b', to: 'l', msg: 'watch /lock from revision 51', state: { b: 'waiting (watch)' }, text: 'B registers a watch. The server will push an event when /lock changes; no polling.' },
        { from: 'a', to: 'l', msg: 'delete /lock', text: 'A finishes and releases the lock.' },
        { from: 'l', to: 'b', msg: 'event: /lock deleted at 60', text: 'B is notified and retries. To avoid a herd, each waiter watches only the waiter ahead of it in line.' },
        { from: 'b', to: 'l', msg: 'create /lock → OK, revision 61', res: true, state: { b: 'holds lock, token 61', a: 'idle' }, text: 'B now holds the lock with token 61.' }
      ] },
      { name: 'Paused holder (why fencing)', intro: 'A lease can expire while the holder is frozen, so storage must check tokens.', state: { a: 'holds lock, token 51' }, steps: [
        { at: 'a', msg: '30 s garbage-collection pause', bad: true, state: { a: 'frozen, thinks it holds lock' }, text: 'A freezes and misses its keep-alives.' },
        { at: 'l', msg: 'lease 7 expires → /lock deleted', text: 'The cluster revokes A\'s lease and deletes its lock.' },
        { from: 'b', to: 'l', msg: 'create /lock → token 61', state: { b: 'holds lock, token 61' }, text: 'B takes the lock legitimately.' },
        { from: 'b', to: 's', msg: 'write with token 61', state: { s: 'highest token 61' }, text: 'B writes; storage remembers the highest token it has seen.' },
        { from: 'a', to: 's', msg: 'write with token 51', bad: true, text: 'A wakes up and writes, still believing it holds the lock.' },
        { at: 's', msg: 'reject: 51 < 61', res: true, text: 'The storage rejects the stale token. A lock without fencing is only a hint.' }
      ] },
      { name: 'Leader fails', intro: 'Raft elects a new leader; committed data survives.', steps: [
        { at: 'l', msg: 'server 1 crashes', bad: true, state: { l: 'DOWN' }, text: 'The leader dies. Followers stop getting heartbeats.' },
        { at: 'f1', msg: 'election timeout → candidate, term 4', hot: ['f1'], text: 'Server 2\'s randomised election timeout fires first; it asks for votes.' },
        { from: 'f1', to: 'f2', msg: 'vote for me (log up to 51)', text: 'Server 3 votes yes only if server 2\'s log is at least as up to date, so a new leader always has every committed entry.' },
        { at: 'f1', msg: 'leader, term 4', res: true, state: { f1: 'LEADER term 4' }, text: 'With 2 of 3 votes server 2 leads. Clients reconnect; sessions survive if they reconnect before their lease runs out. Unavailable for about one election timeout.' }
      ] }
    ]
  }));

  SD.register('cs-size', box => {
    const fig = SD.frame(box, 'Cluster size: tolerance vs write cost', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Voting servers<output id="o-n"></output></span><input type="range" id="n" min="1" max="9" value="3"></label>
      <label><span>Placement<output id="o-p"></output></span><input type="range" id="p" min="0" max="1" value="0"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Servers and majority"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-m">0</b><span>majority needed</span></div><div class="kpi hot"><b id="k-f">0</b><span>failures tolerated</span></div><div class="kpi"><b id="k-l">0</b><span>commit latency (wait for the majority)</span></div><div class="kpi"><b id="k-w">0</b><span>replication messages per write</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const n = +$('n').value, cross = +$('p').value === 1, m = Math.floor(n / 2) + 1, f = n - m;
      let s = '';
      for (let i = 0; i < n; i++) { const x = 60 + i * 80; s += `<circle cx="${x}" cy="60" r="26" fill="${i < m ? 'var(--k-edge)' : 'var(--k-db)'}"/><text x="${x}" y="65" text-anchor="middle" style="font:600 13px Inter;fill:#fff">S${i + 1}</text>`; if (cross) s += `<text x="${x}" y="110" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">${['Mumbai', 'Singapore', 'Frankfurt'][i % 3]}</text>`; }
      s += `<text x="30" y="140" style="font:12px Inter;fill:var(--mute)">Dark: a majority that must store each write · blue: servers that may be down or slow</text>`;
      b.querySelector('svg').innerHTML = s;
      const lat = cross ? (m <= 1 ? 1 : m === 2 ? 60 : 160) : (m <= 1 ? 1 : 2 + m * .3);
      $('k-m').textContent = m; $('k-f').textContent = f; $('k-l').textContent = '≈ ' + lat.toFixed(lat < 10 ? 1 : 0) + ' ms'; $('k-w').textContent = (n - 1) * 2;
      $('o-n').textContent = ': ' + n; $('o-p').textContent = cross ? ': three regions' : ': one region, three zones';
      $('msg').textContent = n % 2 === 0 ? `An even count adds a server but no tolerance: ${n} servers survive ${f} failures, the same as ${n - 1}. Use odd sizes.` : n === 1 ? 'One server is not fault tolerant at all.' : n >= 7 ? 'Bigger clusters tolerate more failures but every write waits for more servers and the leader sends more messages. 3 or 5 is typical; add non-voting read replicas (learners or observers) for read load.' : cross ? 'Across regions, every write waits for a round trip to the nearest other region that completes the majority. Keep the cluster in one region unless you need to survive a region loss.' : 'Inside one region, spread servers across availability zones so one zone outage leaves a majority.';
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= API gateway ================= */
  SD.register('gw-flow', box => SD.stepper(box, {
    title: 'A request through an API gateway', h: 360,
    nodes: [
      { id: 'c', label: 'Mobile app', kind: 'client', x: 80, y: 180, w: 120 },
      { id: 'g', label: 'Gateway node', sub: 'filter chain', kind: 'edge', x: 300, y: 180, w: 150, badge: 'above' },
      { id: 'auth', label: 'Auth', sub: 'JWT keys cached', kind: 'svc', x: 300, y: 50, w: 140, badge: 'above' },
      { id: 'rl', label: 'Rate-limit store', sub: 'Redis', kind: 'cache', x: 300, y: 310, w: 160, badge: 'below' },
      { id: 'o', label: 'Orders service', kind: 'svc', x: 600, y: 110, w: 150, badge: 'above' },
      { id: 'u', label: 'Users service', kind: 'svc', x: 600, y: 260, w: 150, badge: 'below' },
      { id: 'cp', label: 'Control plane', sub: 'routes, keys, config', kind: 'edge', x: 820, y: 180, w: 160, badge: 'above' }
    ],
    edges: [['c', 'g'], ['g', 'auth'], ['g', 'rl'], ['g', 'o'], ['g', 'u'], ['cp', 'g']],
    scenarios: [
      { name: 'Normal request', intro: 'Cross-cutting work happens once, at the edge.', steps: [
        { from: 'c', to: 'g', msg: 'GET /v2/orders/9 + JWT', text: 'The app calls one public host. TLS ends at the gateway.' },
        { at: 'g', msg: 'route match: /v2/orders/* → orders', text: 'The gateway matches the path against its routing table (a trie or radix tree), loaded from the control plane.' },
        { from: 'g', to: 'auth', msg: 'verify JWT signature locally', text: 'It checks the token signature with cached public keys: no network call per request. Opaque tokens would need an introspection call (cached briefly).' },
        { from: 'g', to: 'rl', msg: 'INCR user:42:min (limit 600)', text: 'It checks the per-user, per-route quota in a shared counter store; local token buckets cut that cost further.' },
        { from: 'g', to: 'o', msg: 'GET /orders/9, X-User-Id: 42, trace id', text: 'It forwards to a healthy orders instance with a timeout, adding identity and tracing headers so services do not re-check auth.' },
        { from: 'o', to: 'c', msg: '200 (gzip)', res: true, text: 'Response passes back through: compression, header clean-up, metrics and an access log line.' }
      ] },
      { name: 'Over the limit', intro: 'Rejected cheaply before any backend work.', steps: [
        { from: 'c', to: 'g', msg: 'request 601 this minute', text: 'A script hammers the API.' },
        { from: 'g', to: 'rl', msg: 'INCR → 601 > 600', bad: true, text: 'The quota is exceeded.' },
        { from: 'g', to: 'c', msg: '429, Retry-After: 12', res: true, text: 'The gateway answers 429 immediately; backends never see it.' }
      ] },
      { name: 'Backend failing', intro: 'Circuit breaking protects the gateway\'s own threads.', steps: [
        { from: 'g', to: 'u', msg: 'GET /users/42', bad: true, state: { u: 'timeouts 60%' }, text: 'The users service is slow and timing out.' },
        { at: 'g', msg: 'breaker for users: OPEN', hot: ['g'], text: 'After the error rate crosses a threshold the gateway opens the circuit for that upstream.' },
        { from: 'g', to: 'c', msg: '503 fast (or cached fallback)', res: true, text: 'Requests fail fast instead of piling up waiting connections, so other routes keep working. A probe request later tests recovery.' }
      ] },
      { name: 'Config change', intro: 'Routes change without restarts.', steps: [
        { from: 'cp', to: 'g', msg: 'push: 10% of /v2/orders → orders-v3', text: 'A team ships a canary. The control plane pushes the new route table to every gateway node (xDS-style).' },
        { at: 'g', msg: 'atomic swap of route table', res: true, state: { g: 'canary 10% → v3' }, text: 'Each node swaps its table atomically; in-flight requests finish on the old one. Bad config can be rolled back the same way.' }
      ] }
    ]
  }));

  SD.register('gw-budget', box => {
    const fig = SD.frame(box, 'Gateway latency budget', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const F = [['TLS (resumed session)', .3, true], ['Routing match', .02, true], ['JWT check (local keys)', .05, true], ['Opaque token introspection', 4, false], ['Rate limit (Redis)', .6, true], ['Rate limit (local bucket)', .01, false], ['Request transform / validation', .2, false], ['Response cache lookup', .4, false], ['Access log + metrics', .05, true]];
    b.innerHTML = `<div class="cols2" id="chk">${F.map((f, i) => `<label class="chk"><input type="checkbox" data-i="${i}" ${f[2] ? 'checked' : ''}> ${f[0]} (${f[1]} ms)</label>`).join('')}</div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="Latency bar"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-t">0</b><span>added per request</span></div><div class="kpi"><b id="k-c">0</b><span>gateway nodes at 100k req/s (20k req/s each)</span></div></div>
      <p class="note" id="msg"></p>`;
    const cols = ['#2f5fd0', '#0f8b8d', '#7a4fd6', '#e8251a', '#59636e', '#0f8b8d', '#2f5fd0', '#7a4fd6', '#59636e'];
    function draw() {
      const on = [...b.querySelectorAll('[data-i]')].filter(x => x.checked).map(x => +x.dataset.i);
      const tot = on.reduce((a, i) => a + F[i][1], 0), sc = 760 / Math.max(5, tot); let x = 30, s = '';
      on.forEach(i => { const w = F[i][1] * sc; s += `<rect x="${x}" y="25" width="${Math.max(1, w)}" height="36" fill="${cols[i]}"/>`; if (w > 70) s += `<text x="${x + w / 2}" y="48" text-anchor="middle" style="font:11px Inter;fill:#fff">${F[i][0].split(' (')[0]}</text>`; x += w; });
      b.querySelector('svg').innerHTML = s;
      b.querySelector('#k-t').textContent = tot.toFixed(2) + ' ms'; b.querySelector('#k-c').textContent = Math.ceil(100000 / 20000 * 1.5);
      b.querySelector('#msg').textContent = on.includes(3) ? 'A network call per request (token introspection) dominates the budget. Cache introspection results for the token\'s lifetime, or use signed tokens checked locally.' : 'Every filter runs on every request, so the gateway must stay cheap: local checks, cached keys, and asynchronous logging. Keep business logic out of it.';
    }
    b.addEventListener('change', draw); draw();
  });

  /* ================= Key-value store ================= */
  SD.register('kv-flow', box => SD.stepper(box, {
    title: 'A leaderless key-value store (Dynamo style), N=3, W=2, R=2', h: 380,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'co', label: 'Node A', sub: 'coordinator for key', kind: 'db', x: 300, y: 190, w: 150, h: 56, badge: 'above' },
      { id: 'b', label: 'Node B', sub: 'replica', kind: 'db', x: 560, y: 70, w: 140, h: 56, badge: 'above' },
      { id: 'cc', label: 'Node C', sub: 'replica', kind: 'db', x: 560, y: 190, w: 140, h: 56, badge: 'above' },
      { id: 'd', label: 'Node D', sub: 'replica', kind: 'db', x: 560, y: 310, w: 140, h: 56, badge: 'below' },
      { id: 'e', label: 'Node E', sub: 'next on ring', kind: 'db', x: 820, y: 310, w: 140, h: 56, badge: 'below' }
    ],
    edges: [['c', 'co'], ['co', 'b'], ['co', 'cc'], ['co', 'd'], ['co', 'e']],
    scenarios: [
      { name: 'Put and get', intro: 'Quorums: W + R > N, so a read overlaps the latest write.', steps: [
        { from: 'c', to: 'co', msg: 'PUT cart:7 = [book]', text: 'Any node can coordinate. It hashes the key onto the ring; the next three distinct nodes (B, C, D) are the replicas.' },
        { from: 'co', to: 'b', msg: 'write v1', state: { b: 'cart:7 v1' }, text: 'The coordinator sends the write to all three replicas in parallel. Each appends to its commit log and memtable.' },
        { from: 'co', to: 'cc', msg: 'write v1', state: { cc: 'cart:7 v1' }, text: 'Two acks (W=2) are enough to answer.' },
        { from: 'co', to: 'c', msg: 'OK', text: 'The client gets success while D is still catching up.' },
        { from: 'co', to: 'd', msg: 'write v1 (late)', state: { d: 'cart:7 v1' }, text: 'D gets the write a few milliseconds later.' },
        { from: 'c', to: 'co', msg: 'GET cart:7', text: 'A read asks replicas and waits for R=2 answers.' },
        { from: 'co', to: 'b', msg: 'read', res: true, text: 'Because 2 + 2 > 3, at least one replica that answers has the latest acknowledged write. The newest version wins.' }
      ] },
      { name: 'Replica down: hinted handoff', intro: 'Writes stay available when a replica is down.', steps: [
        { at: 'd', msg: 'node D down', bad: true, state: { d: 'DOWN' }, text: 'Node D is unreachable.' },
        { from: 'c', to: 'co', msg: 'PUT cart:7 = [book, pen]', text: 'A new write arrives.' },
        { from: 'co', to: 'b', msg: 'write v2', state: { b: 'v2' }, text: 'B and C take it as usual.' },
        { from: 'co', to: 'e', msg: 'write v2 + hint "for D"', state: { e: 'holds hint for D' }, hot: ['e'], text: 'Instead of failing, the coordinator writes D\'s copy to the next healthy node E, with a hint (a "sloppy quorum").' },
        { at: 'd', msg: 'D recovers', state: { d: 'stale v1' }, text: 'D comes back missing v2.' },
        { from: 'e', to: 'd', msg: 'hand off v2', res: true, state: { d: 'v2', e: 'hint delivered' }, text: 'E passes the write on and deletes the hint. Anti-entropy with Merkle trees catches anything hints missed.' }
      ] },
      { name: 'Conflict', intro: 'Concurrent writes produce siblings that must be merged.', steps: [
        { at: 'co', msg: 'two clients write at once', text: 'Client 1 adds a pen via node A; client 2 removes the book via another coordinator, during a network split.' },
        { at: 'b', msg: 'vector clocks: neither newer', bad: true, state: { b: '{A:3} vs {F:1}' }, text: 'Their version vectors show neither write saw the other: a real conflict, not just an old value.' },
        { from: 'co', to: 'c', msg: 'GET returns 2 siblings', text: 'The store keeps both and returns them on read.' },
        { from: 'c', to: 'co', msg: 'PUT merged, context {A:3,F:1}', res: true, text: 'The application merges (union of carts) and writes back. Simpler stores use last-write-wins by timestamp and accept losing one write; CRDTs merge automatically.' }
      ] }
    ]
  }));

  SD.register('kv-tune', box => {
    const fig = SD.frame(box, 'Tuning N, W and R', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Replicas N<output id="o-n"></output></span><input type="range" id="n" min="1" max="7" value="3"></label>
      <label><span>Write acks W<output id="o-w"></output></span><input type="range" id="w" min="1" max="7" value="2"></label>
      <label><span>Read replies R<output id="o-r"></output></span><input type="range" id="r" min="1" max="7" value="2"></label></div>
      <div class="kpis"><div class="kpi hot"><b id="k-c">-</b><span>reads see latest write?</span></div><div class="kpi"><b id="k-wa">0</b><span>nodes down and writes still work</span></div><div class="kpi"><b id="k-ra">0</b><span>nodes down and reads still work</span></div><div class="kpi"><b id="k-l">0</b><span>p99 write latency (each replica: p50 2 ms, p99 20 ms)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const n = +$('n').value; ['w', 'r'].forEach(k => { $(k).max = n; if (+$(k).value > n) $(k).value = n; });
      const w = +$('w').value, r = +$('r').value, ok = w + r > n;
      // p99 of the w-th fastest of n replicas: rough model, slow replicas hide when w < n
      const lat = w === n ? 20 + (n - 1) * 2 : w === 1 ? 2.5 : 2 + (w / n) * 8;
      $('k-c').textContent = ok ? 'Yes' : 'No'; $('k-c').parentElement.classList.toggle('hot', !ok);
      $('k-wa').textContent = n - w; $('k-ra').textContent = n - r; $('k-l').textContent = '≈ ' + lat.toFixed(1) + ' ms';
      $('o-n').textContent = ': ' + n; $('o-w').textContent = ': ' + w; $('o-r').textContent = ': ' + r;
      $('msg').textContent = (ok ? `W + R = ${w + r} > N = ${n}: every read quorum overlaps every write quorum. ` : `W + R = ${w + r} ≤ N = ${n}: a read can miss the latest write (eventual consistency), in exchange for lower latency and higher availability. `) + (w === n ? 'W = N means one slow or dead replica stalls every write.' : 'Waiting for fewer than N replicas hides the slowest one, which is why p99 drops.');
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= Relational database ================= */
  SD.register('rdb-flow', box => SD.stepper(box, {
    title: 'Inside a relational database: one UPDATE', h: 380,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 70, w: 110, badge: 'above' },
      { id: 'q', label: 'Parser + planner', sub: 'cost-based', kind: 'svc', x: 300, y: 70, w: 170, badge: 'above' },
      { id: 'x', label: 'Executor', sub: 'locks / MVCC', kind: 'svc', x: 300, y: 200, w: 150 },
      { id: 'bp', label: 'Buffer pool', sub: 'cached 8 KB pages', kind: 'cache', x: 560, y: 200, w: 170, badge: 'above' },
      { id: 'wal', label: 'WAL', sub: 'append-only log', kind: 'queue', x: 300, y: 330, w: 150, badge: 'below' },
      { id: 'disk', label: 'Data files', sub: 'B+tree pages', kind: 'db', x: 560, y: 330, w: 160, h: 56, badge: 'below' },
      { id: 'rep', label: 'Replica', kind: 'db', x: 820, y: 330, w: 120, h: 56, badge: 'below' }
    ],
    edges: [['c', 'q'], ['q', 'x'], ['x', 'bp'], ['x', 'wal'], ['bp', 'disk'], ['wal', 'rep']],
    scenarios: [
      { name: 'Commit', intro: 'UPDATE accounts SET balance = balance - 100 WHERE id = 7', steps: [
        { from: 'c', to: 'q', msg: 'UPDATE … WHERE id = 7', text: 'The parser checks syntax and names; the planner compares plans with table statistics and picks a primary-key index lookup.' },
        { from: 'q', to: 'x', msg: 'plan: index scan on accounts_pkey', text: 'The executor runs the plan inside the client\'s transaction.' },
        { from: 'x', to: 'bp', msg: 'find page of id 7', text: 'It walks the B+tree: root, inner page, leaf. Hot pages are already in the buffer pool, so this is memory access.' },
        { at: 'x', msg: 'row lock id 7; new row version', state: { bp: 'page 812 dirty' }, text: 'It locks the row against other writers and writes a new version (MVCC) so readers keep seeing the old one without blocking.' },
        { from: 'x', to: 'wal', msg: 'append redo record, then COMMIT record', text: 'The change is described in the write-ahead log. On COMMIT, the log is flushed with fsync: this is the moment the change becomes durable.' },
        { from: 'wal', to: 'c', msg: 'COMMIT OK', text: 'The client is told it succeeded. The data page itself is still only in memory.' },
        { from: 'bp', to: 'disk', msg: 'checkpoint writes dirty pages later', res: true, state: { bp: 'page 812 clean' }, text: 'A background checkpointer writes dirty pages in bulk. Turning random page writes into sequential log appends is why the WAL makes commits fast.' },
        { from: 'wal', to: 'rep', msg: 'stream WAL', res: true, state: { rep: 'replayed' }, text: 'Replicas replay the same log, asynchronously or synchronously (then commit waits for them).' }
      ] },
      { name: 'Crash recovery', intro: 'The WAL rebuilds anything that never reached the data files.', steps: [
        { at: 'bp', msg: 'power cut: dirty pages lost', bad: true, state: { bp: 'empty' }, text: 'Memory is gone. Data files are missing changes committed since the last checkpoint.' },
        { from: 'wal', to: 'bp', msg: 'redo from last checkpoint', state: { bp: 'pages rebuilt' }, text: 'On restart the database replays the log from the last checkpoint, redoing every logged change.' },
        { at: 'x', msg: 'uncommitted transactions rolled back', res: true, text: 'Transactions with no COMMIT record are undone (or simply invisible under MVCC). Committed data is all there: durability.' }
      ] }
    ]
  }));

  SD.register('rdb-plan', box => {
    const fig = SD.frame(box, 'Why the planner picks a plan', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Table rows<output id="o-n"></output></span><input type="range" id="n" min="3" max="9" step=".1" value="7"></label>
      <label><span>Rows matching the WHERE clause<output id="o-s"></output></span><input type="range" id="s" min="0" max="100" step=".5" value="1"></label>
      <label class="chk" style="align-self:end"><input type="checkbox" id="idx" checked> Index on the filtered column</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 130" role="img" aria-label="Plan costs"></svg></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = 10 ** +$('n').value, sel = +$('s').value / 100, idx = $('idx').checked, rowsPerPage = 100;
      const seq = N / rowsPerPage * 1 + N * .01; // sequential page reads + CPU
      const ix = idx ? Math.log2(N) * 4 + N * sel * .2 : Infinity; // random page per match
      const best = ix < seq ? 'index' : 'seq', max = Math.max(seq, isFinite(ix) ? ix : 0);
      const bar = (y, v, lab, on) => `<text x="30" y="${y + 16}" style="font:12px Inter;fill:var(--ink)">${lab}</text><rect x="200" y="${y}" width="${isFinite(v) ? Math.max(2, v / max * 520) : 0}" height="24" rx="3" fill="${on ? 'var(--k-cache)' : 'var(--k-edge)'}"/><text x="${isFinite(v) ? 208 + Math.max(2, v / max * 520) : 208}" y="${y + 16}" style="font:600 12px Inter;fill:var(--ink)">${isFinite(v) ? SD.fmt(Math.round(v)) + ' cost units' + (on ? '  ← chosen' : '') : 'no index'}</text>`;
      b.querySelector('svg').innerHTML = bar(25, seq, 'Sequential scan', best === 'seq') + bar(75, ix, 'Index scan', best === 'index');
      $('o-n').textContent = ': ' + SD.fmt(Math.round(N)); $('o-s').textContent = ': ' + (+$('s').value) + '% (' + SD.fmt(Math.round(N * sel)) + ' rows)';
      $('msg').textContent = !idx ? 'Without an index the only option is to read every page.' : best === 'index' ? 'Few rows match, so jumping through the index to each one is far cheaper than reading the whole table.' : 'So many rows match that random page reads through the index cost more than one sequential pass. The planner ignores the index: this surprises people, and it\'s correct.';
    }
    b.addEventListener('input', draw); draw();
  });
}
