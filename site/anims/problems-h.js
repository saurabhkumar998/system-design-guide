/* Visuals for Arch 50 problems: lock manager, event sourcing system, circuit breaker service, service discovery. */
{
  /* ================= Distributed lock manager ================= */
  SD.register('dlm-flow', box => SD.stepper(box, {
    title: 'Three ways to build a distributed lock', h: 360,
    nodes: [
      { id: 'a', label: 'Worker A', kind: 'svc', x: 90, y: 90, w: 120, badge: 'above' },
      { id: 'b', label: 'Worker B', kind: 'svc', x: 90, y: 280, w: 120, badge: 'below' },
      { id: 'r', label: 'Redis primary', kind: 'cache', x: 360, y: 90, w: 150, badge: 'above' },
      { id: 'rr', label: 'Redis replica', kind: 'cache', x: 360, y: 280, w: 150, badge: 'below' },
      { id: 'q', label: 'Lock service', sub: 'Raft group of 3 or 5', kind: 'edge', x: 620, y: 180, w: 190 },
      { id: 's', label: 'Shared resource', sub: 'checks tokens', kind: 'db', x: 860, y: 180, w: 150, h: 56, badge: 'above' }
    ],
    edges: [['a', 'r'], ['b', 'r'], ['r', 'rr'], ['a', 'q'], ['b', 'q'], ['a', 's'], ['b', 's'], ['b', 'rr']],
    scenarios: [
      { name: 'Redis lock, done right', intro: 'Fast and fine for efficiency locks, where a rare double run is tolerable.', steps: [
        { from: 'a', to: 'r', msg: 'SET lock:report A-uuid NX PX 30000', state: { r: 'lock:report = A-uuid' }, text: 'Acquire with a unique value and an expiry in one atomic command. The expiry stops a crashed holder blocking everyone forever.' },
        { from: 'b', to: 'r', msg: 'SET … NX → nil', bad: true, text: 'B fails and retries later with backoff and jitter.' },
        { at: 'a', msg: 'work takes 12 s', text: 'A does the job. Long jobs extend the lease periodically (only if they still own it).' },
        { from: 'a', to: 'r', msg: 'release: delete if value == A-uuid (Lua)', res: true, state: { r: 'free' }, text: 'Release checks ownership atomically. A plain DEL could delete a lock that already expired and was taken by B.' }
      ] },
      { name: 'Redis failover loses the lock', intro: 'Asynchronous replication means a lock can vanish.', steps: [
        { from: 'a', to: 'r', msg: 'SET lock NX → OK', state: { r: 'lock = A' }, text: 'A gets the lock on the primary.' },
        { at: 'r', msg: 'primary crashes before replicating', bad: true, state: { r: 'DOWN', rr: 'no lock' }, text: 'The write never reached the replica.' },
        { at: 'rr', msg: 'promoted to primary', state: { rr: 'PRIMARY, no lock' }, text: 'Failover promotes the replica, which has no record of A\'s lock.' },
        { from: 'b', to: 'rr', msg: 'SET lock NX → OK', bad: true, state: { b: 'also holds lock' }, text: 'Now A and B both believe they hold the lock. For correctness-critical locks you need consensus and fencing.' }
      ] },
      { name: 'Consensus lock + fencing', intro: 'Safe for correctness: the lock service is linearizable and the resource checks tokens.', steps: [
        { from: 'a', to: 'q', msg: 'acquire report-lock', state: { q: 'holder A, token 33' }, text: 'The lock is a key in a Raft-replicated store (etcd, ZooKeeper), tied to A\'s session lease. Committed on a majority, so a single server failure cannot lose it.' },
        { from: 'a', to: 's', msg: 'write with token 33', state: { s: 'max token 33' }, text: 'Every write to the resource carries the token; the resource remembers the highest token seen.' },
        { at: 'a', msg: 'long GC pause, session expires', bad: true, text: 'A freezes; its lease runs out and the lock is released.' },
        { from: 'b', to: 'q', msg: 'acquire → token 34', state: { q: 'holder B, token 34' }, text: 'B gets the lock with a strictly larger token.' },
        { from: 'b', to: 's', msg: 'write with token 34', state: { s: 'max token 34' }, text: 'B works normally.' },
        { from: 'a', to: 's', msg: 'late write with token 33', res: true, text: 'Rejected: 33 < 34. The lock alone cannot stop a paused process; the fencing check at the resource does.' }
      ] }
    ]
  }));

  /* ================= Event sourcing system ================= */
  SD.register('es-flow', box => SD.stepper(box, {
    title: 'Command in, events out, views updated', h: 370,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 90, w: 110, badge: 'above' },
      { id: 'h', label: 'Command handler', sub: 'account aggregate', kind: 'svc', x: 300, y: 90, w: 180, badge: 'above' },
      { id: 'es', label: 'Event store', sub: 'append-only streams', kind: 'db', x: 580, y: 90, w: 170, h: 56, badge: 'above' },
      { id: 'sn', label: 'Snapshots', kind: 'db', x: 300, y: 250, w: 140, h: 56, badge: 'below' },
      { id: 'bus', label: 'Subscriptions', sub: 'ordered per stream', kind: 'queue', x: 580, y: 250, w: 170 },
      { id: 'p1', label: 'Balance view', sub: 'read model', kind: 'cache', x: 830, y: 170, w: 150, badge: 'above' },
      { id: 'p2', label: 'Statement view', kind: 'cache', x: 830, y: 320, w: 150, badge: 'below' }
    ],
    edges: [['c', 'h'], ['h', 'es'], ['h', 'sn'], ['es', 'bus'], ['bus', 'p1'], ['bus', 'p2']],
    scenarios: [
      { name: 'Handle a command', intro: 'State is rebuilt from events; new facts are appended with a version check.', steps: [
        { from: 'c', to: 'h', msg: 'Withdraw ₹500 from acct-7', text: 'A command expresses intent. It can be rejected.' },
        { from: 'sn', to: 'h', msg: 'snapshot at v1000: balance ₹9,000', text: 'The handler loads the latest snapshot of the aggregate instead of replaying 1,000+ events.' },
        { from: 'es', to: 'h', msg: 'events v1001–v1004', state: { h: 'acct-7 v1004, ₹2,300' }, text: 'It replays only the events after the snapshot to get current state.' },
        { at: 'h', msg: 'rule: balance ≥ 500 ✓', text: 'Business rules run against current state.' },
        { from: 'h', to: 'es', msg: 'append MoneyWithdrawn, expected v1004', state: { es: 'acct-7 v1005' }, text: 'The append succeeds only if the stream is still at version 1004 (optimistic concurrency). A concurrent command would fail and retry.' },
        { from: 'es', to: 'bus', msg: 'v1005 published', text: 'Subscribers receive events in order per stream, at least once.' },
        { from: 'bus', to: 'p1', msg: 'balance −500', state: { p1: 'acct-7 ₹1,800 (v1005)' }, text: 'Each read model applies the event idempotently, tracking the last version it processed.' },
        { from: 'bus', to: 'p2', msg: 'add statement line', res: true, state: { p2: 'line added' }, text: 'Different views of the same facts, each shaped for its queries (CQRS).' }
      ] },
      { name: 'Concurrent commands', intro: 'Two withdrawals race; the version check stops a lost update.', steps: [
        { from: 'h', to: 'es', msg: 'cmd 1: append, expected v1005', state: { es: 'acct-7 v1006' }, text: 'Command 1 wins.' },
        { from: 'h', to: 'es', msg: 'cmd 2: append, expected v1005', bad: true, text: 'Command 2 was computed on v1005 too; the store rejects it with a concurrency error.' },
        { from: 'es', to: 'h', msg: 'reload to v1006, re-check rule', res: true, text: 'The handler reloads, re-applies the rule (maybe now insufficient funds) and retries or rejects.' }
      ] },
      { name: 'New view from history', intro: 'Add a fraud view months later and backfill it from the log.', steps: [
        { at: 'bus', msg: 'new subscription from position 0', text: 'A new projection subscribes from the start of the log.' },
        { from: 'bus', to: 'p2', msg: 'replay 2 years of events', text: 'It processes history at full speed, then keeps up live.' },
        { at: 'p2', msg: 'caught up, switch traffic', res: true, text: 'Because events are the source of truth, any number of new read models can be built later. Schema changes mean writing upcasters for old event versions.' }
      ] }
    ]
  }));

  SD.register('es-snapshot', box => {
    const fig = SD.frame(box, 'Snapshot frequency vs load time', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Events in a busy aggregate's stream<output id="o-n"></output></span><input type="range" id="n" min="2" max="6" step=".1" value="4.5"></label>
      <label><span>Snapshot every N events<output id="o-s"></output></span><input type="range" id="s" min="0" max="4" step=".1" value="2"></label>
      <label><span>Time to apply one event<output id="o-t"></output></span><input type="range" id="t" min="1" max="50" value="5"></label></div>
      <div class="kpis"><div class="kpi hot"><b id="k-l">0</b><span>worst load time per command</span></div><div class="kpi"><b id="k-c">0</b><span>snapshots stored</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = Math.round(10 ** +$('n').value), S = +$('s').value === 0 ? Infinity : Math.round(10 ** +$('s').value), T = +$('t').value;
      const replay = Math.min(N, isFinite(S) ? S : N), ms = replay * T / 1000 + (isFinite(S) ? 2 : 0);
      $('k-l').textContent = ms < 1000 ? ms.toFixed(1) + ' ms' : (ms / 1000).toFixed(1) + ' s'; $('k-c').textContent = isFinite(S) ? SD.fmt(Math.floor(N / S)) : '0';
      $('o-n').textContent = ': ' + SD.fmt(N); $('o-s').textContent = isFinite(S) ? ': ' + SD.fmt(S) : ': never'; $('o-t').textContent = ': ' + T + ' µs';
      $('msg').textContent = !isFinite(S) ? 'Without snapshots every command replays the whole stream; long-lived aggregates get slower forever.' : ms > 50 ? 'Still slow: snapshot more often, or split the aggregate (for example, one stream per account per year).' : 'Loading costs one snapshot read plus a short replay. Snapshots are a cache: they can be deleted and rebuilt from events at any time.';
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= Circuit breaker service ================= */
  SD.register('cbs-bulkhead', box => {
    const fig = SD.frame(box, 'Bulkheads: one slow dependency, shared threads', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><label class="chk"><input type="checkbox" id="slow" checked> Recommendations service is slow (5 s)</label><label class="chk"><input type="checkbox" id="bh"> Bulkheads (separate pools)</label><label class="chk"><input type="checkbox" id="cb"> Circuit breaker on recommendations</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 170" role="img" aria-label="Thread pool"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-p">0</b><span>checkout requests succeeding</span></div><div class="kpi"><b id="k-r">0</b><span>recommendation requests succeeding</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const slow = $('slow').checked, bh = $('bh').checked, cb = $('cb').checked, P = 40;
      // demand: recs 30 req/s, checkout 20 req/s, normal latency 0.1 s
      const recHold = slow && !cb ? 5 : 0.1, recNeed = 30 * recHold, payNeed = 20 * 0.1;
      let recThreads, payThreads;
      if (bh) { recThreads = Math.min(10, recNeed); payThreads = Math.min(30, payNeed); }
      else { recThreads = Math.min(P, recNeed); payThreads = Math.min(P - recThreads, payNeed); }
      const payOk = Math.round(payThreads / payNeed * 100), recOk = cb && slow ? 0 : Math.round(Math.min(1, recThreads / recNeed) * 100);
      let s = '';
      for (let i = 0; i < P; i++) { const x = 30 + (i % 20) * 38, y = 30 + Math.floor(i / 20) * 50; let col = 'var(--line)';
        if (bh) { if (i < 10) col = i < recThreads ? '#e8251a' : 'var(--line)'; else col = (i - 10) < payThreads ? 'var(--k-cache)' : 'var(--line)'; }
        else { col = i < recThreads ? '#e8251a' : i < recThreads + payThreads ? 'var(--k-cache)' : 'var(--line)'; }
        s += `<rect x="${x}" y="${y}" width="32" height="40" rx="4" fill="${col}"/>`; }
      if (bh) s += `<line x1="${30 + 10 * 38 - 3}" y1="22" x2="${30 + 10 * 38 - 3}" y2="128" stroke="var(--ink)" stroke-width="2" stroke-dasharray="4 3"/>`;
      s += `<text x="30" y="150" style="font:12px Inter;fill:var(--mute)">40 worker threads · red: waiting on recommendations · teal: serving checkout · grey: idle${bh ? ' · dashed: pool boundary (10 | 30)' : ''}</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-p').textContent = payOk + '%'; $('k-p').parentElement.classList.toggle('hot', payOk < 100); $('k-r').textContent = recOk + '%';
      $('msg').textContent = !slow ? 'Everything is fast; threads are mostly idle.' : cb ? 'The breaker is open: recommendation calls fail instantly (show a fallback), so no thread waits and checkout is unaffected.' : bh ? 'Recommendations can only exhaust their own 10 threads. Checkout keeps its pool and keeps working, while recommendations degrade.' : 'Slow recommendation calls hold every shared thread, so checkout (which never calls recommendations) fails too. One slow dependency took down the whole service.';
    }
    b.addEventListener('change', draw); draw();
  });

  SD.register('cbs-flow', box => SD.stepper(box, {
    title: 'Resilience as a platform: library, sidecar and control plane', h: 340,
    nodes: [
      { id: 'cp', label: 'Policy control plane', sub: 'thresholds per route', kind: 'edge', x: 460, y: 60, w: 210, badge: 'above' },
      { id: 'a', label: 'Orders service', kind: 'svc', x: 120, y: 200, w: 150 },
      { id: 'sc', label: 'Sidecar proxy', sub: 'breaker state', kind: 'edge', x: 360, y: 200, w: 160 },
      { id: 'd', label: 'Inventory service', sub: '3 instances', kind: 'svc', x: 640, y: 200, w: 170 },
      { id: 'm', label: 'Metrics + alerts', kind: 'queue', x: 360, y: 320, w: 160, badge: 'below' }
    ],
    edges: [['a', 'sc'], ['sc', 'd'], ['cp', 'sc'], ['sc', 'm']],
    scenarios: [
      { name: 'Trip and recover', intro: 'Each caller keeps local breaker state per destination; policies come from a central place.', steps: [
        { from: 'cp', to: 'sc', msg: 'policy: 50% errors over 20 calls → open 30 s', text: 'Teams declare breaker, timeout and retry policies centrally; sidecars or libraries enforce them locally, with no network hop per request.' },
        { from: 'a', to: 'sc', msg: 'GET /stock/9', text: 'Orders calls inventory through its local sidecar.' },
        { from: 'sc', to: 'd', msg: 'timeouts on instance 2', bad: true, state: { d: 'instance 2 sick' }, text: 'One instance starts failing. Outlier detection ejects just that instance first.' },
        { at: 'sc', msg: 'error rate 60% → OPEN', hot: ['sc'], state: { sc: 'OPEN until 12:00:30' }, text: 'When the whole destination fails past the threshold, the breaker opens: calls fail fast with a fallback.' },
        { from: 'sc', to: 'm', msg: 'state change event', text: 'Every transition is emitted as a metric and event, so dashboards show which breakers are open fleet-wide.' },
        { from: 'sc', to: 'd', msg: 'HALF-OPEN: 5 probe calls', state: { sc: 'HALF-OPEN' }, text: 'After the cool-down a few trial requests go through.' },
        { at: 'sc', msg: 'probes OK → CLOSED', res: true, state: { sc: 'CLOSED', d: 'healthy' }, text: 'Traffic resumes, often ramped gradually to avoid a thundering herd on a recovering service.' }
      ] }
    ]
  }));

  /* ================= Service discovery ================= */
  SD.register('sd-flow', box => SD.stepper(box, {
    title: 'Registering and finding service instances', h: 360,
    nodes: [
      { id: 'i1', label: 'payments-7', sub: '10.0.3.7:8080', kind: 'svc', x: 100, y: 70, w: 150, badge: 'above' },
      { id: 'i2', label: 'payments-9', sub: '10.0.4.9:8080', kind: 'svc', x: 100, y: 200, w: 150 },
      { id: 'reg', label: 'Registry', sub: 'Raft cluster', kind: 'edge', x: 400, y: 130, w: 160, badge: 'above' },
      { id: 'cl', label: 'Checkout service', sub: 'cached endpoints', kind: 'svc', x: 700, y: 130, w: 180, badge: 'above' },
      { id: 'dns', label: 'DNS interface', kind: 'edge', x: 400, y: 300, w: 150, badge: 'below' },
      { id: 'leg', label: 'Legacy client', kind: 'client', x: 700, y: 300, w: 150, badge: 'below' }
    ],
    edges: [['i1', 'reg'], ['i2', 'reg'], ['reg', 'cl'], ['cl', 'i1'], ['cl', 'i2'], ['reg', 'dns'], ['leg', 'dns']],
    scenarios: [
      { name: 'Register and discover', intro: 'Instances announce themselves; callers watch the list.', steps: [
        { from: 'i1', to: 'reg', msg: 'register payments-7, TTL lease 10 s', state: { reg: 'payments: [7]' }, text: 'On start-up (after passing readiness checks) the instance registers its address, tied to a lease it must keep alive.' },
        { from: 'i2', to: 'reg', msg: 'register payments-9', state: { reg: 'payments: [7, 9]' }, text: 'Another instance joins. In Kubernetes the platform does this for you from pod readiness.' },
        { from: 'cl', to: 'reg', msg: 'watch payments', state: { cl: 'endpoints [7, 9]' }, text: 'The caller fetches the list once and subscribes to changes; it does not ask on every request.' },
        { from: 'cl', to: 'i2', msg: 'request (client-side LB)', res: true, text: 'The caller picks an instance locally (round robin, least requests) and connects directly. No extra hop.' }
      ] },
      { name: 'Instance dies', intro: 'Heartbeats stop, the lease expires, watchers update.', steps: [
        { at: 'i1', msg: 'crash', bad: true, state: { i1: 'DOWN' }, text: 'payments-7 dies without deregistering.' },
        { at: 'reg', msg: 'lease expires after 10 s', state: { reg: 'payments: [9]' }, text: 'Missed keep-alives make the registry drop it.' },
        { from: 'reg', to: 'cl', msg: 'watch event: 7 removed', state: { cl: 'endpoints [9]' }, text: 'Watchers get the change within a second.' },
        { from: 'cl', to: 'i2', msg: 'retry other instance', res: true, text: 'Requests sent in the gap fail and are retried on another instance; caller-side health checks and outlier ejection shrink the gap further.' }
      ] },
      { name: 'Registry unavailable', intro: 'Discovery must fail static.', steps: [
        { at: 'reg', msg: 'registry loses quorum', bad: true, state: { reg: 'UNAVAILABLE' }, text: 'The registry cluster is down.' },
        { at: 'cl', msg: 'keep last known endpoints', state: { cl: 'cached [9], stale OK' }, text: 'Callers keep using their cached list. Traffic keeps flowing; only changes are delayed.' },
        { from: 'leg', to: 'dns', msg: 'payments.service.local', res: true, text: 'Clients that only speak DNS use a DNS front end with short TTLs; they also keep working from cached answers.' }
      ] }
    ]
  }));

  SD.register('sd-ttl', box => {
    const fig = SD.frame(box, 'Heartbeat interval vs detection time', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Heartbeat interval<output id="o-h"></output></span><input type="range" id="h" min="1" max="30" value="5"></label>
      <label><span>Missed heartbeats before removal<output id="o-m"></output></span><input type="range" id="m" min="1" max="6" value="3"></label>
      <label><span>Instances in the fleet<output id="o-n"></output></span><input type="range" id="n" min="3" max="5" step=".1" value="4"></label>
      <label><span>Requests per second to a dead instance's share<output id="o-q"></output></span><input type="range" id="q" min="10" max="2000" step="10" value="200"></label></div>
      <div class="kpis"><div class="kpi hot"><b id="k-d">0</b><span>time to remove a dead instance</span></div><div class="kpi"><b id="k-f">0</b><span>requests sent to it meanwhile (retried)</span></div><div class="kpi"><b id="k-l">0</b><span>heartbeat writes per second to the registry</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const H = +$('h').value, M = +$('m').value, N = Math.round(10 ** +$('n').value), Q = +$('q').value;
      const det = H * M + 0.5, fail = Math.round(det * Q), load = N / H;
      $('k-d').textContent = det.toFixed(1) + ' s'; $('k-f').textContent = SD.fmt(fail); $('k-l').textContent = SD.fmt(Math.round(load));
      $('o-h').textContent = ': ' + H + ' s'; $('o-m').textContent = ': ' + M; $('o-n').textContent = ': ' + SD.fmt(N); $('o-q').textContent = ': ' + Q;
      $('msg').textContent = (M === 1 ? 'Removing after a single missed heartbeat causes flapping on brief network hiccups. ' : '') + (load > 5000 ? 'Heartbeat load is high: lengthen the interval, or rely on caller-side health checks for fast detection. ' : '') + 'Fast detection needs frequent heartbeats, which costs registry load. Callers close the gap themselves with timeouts, retries on another instance and outlier ejection.';
    }
    b.addEventListener('input', draw); draw();
  });
}
