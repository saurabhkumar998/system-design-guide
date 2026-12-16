/* Visuals for Arch 75 problems: container orchestration, social graph, search cluster, live comments. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Container orchestration ================= */
  SD.register('co-reconcile', box => {
    const fig = SD.frame(box, 'The reconcile loop: desired state vs actual state', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Desired replicas of "web"<output id="o-d"></output></span><input type="range" id="d" min="0" max="14" value="6"></label></div>
      <div class="inrow"><button class="vbtn danger" id="kp">Kill a pod</button><button class="vbtn danger" id="kn">Node 2 fails</button><button class="vbtn" id="rn">Bring node 2 back</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Nodes and pods"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-d">0</b><span>desired</span></div><div class="kpi" id="kk-r"><b id="k-r">0</b><span>running</span></div><div class="kpi"><b id="k-p">0</b><span>pending (no room)</span></div></div>
      <ol class="feed" id="log" style="align-content:start;max-height:150px;overflow:auto"></ol>`;
    const $ = id => b.querySelector('#' + id);
    const CAP = 4; let nodes = [{ up: true, pods: [] }, { up: true, pods: [] }, { up: true, pods: [] }], pending = 0, seq = 1, timer;
    const log = t => { $('log').innerHTML = `<li class="new">${t}</li>` + $('log').innerHTML; };
    const running = () => nodes.reduce((a, n) => a + (n.up ? n.pods.filter(p => p.s === 'run').length : 0), 0);
    const all = () => nodes.reduce((a, n) => a + (n.up ? n.pods.length : 0), 0);
    function tick() {
      const D = +$('d').value;
      nodes.forEach(n => n.pods.forEach(p => { if (p.s === 'start' && --p.t <= 0) p.s = 'run'; }));
      const have = all();
      if (have < D) {
        const free = nodes.map((n, i) => [n, i]).filter(([n]) => n.up && n.pods.length < CAP).sort((a, c) => a[0].pods.length - c[0].pods.length);
        if (free.length) { const [n, i] = free[0]; n.pods.push({ id: seq++, s: 'start', t: 3 }); log(`Controller: ${have} of ${D} exist → create pod. Scheduler: node ${i + 1} has the most room.`); }
        pending = D - all();
      } else if (have > D) {
        const n = nodes.filter(x => x.up && x.pods.length).sort((a, c) => c.pods.length - a.pods.length)[0]; n.pods.pop(); log(`Controller: ${have} exist, want ${D} → delete one pod.`); pending = 0;
      } else pending = 0;
      draw();
    }
    function draw() {
      let s = '';
      nodes.forEach((n, i) => {
        const x = 30 + i * 265;
        s += `<rect x="${x}" y="20" width="240" height="160" rx="10" fill="var(--panel2)" stroke="${n.up ? 'var(--line)' : 'var(--red)'}" stroke-width="${n.up ? 1 : 3}" ${n.up ? '' : 'stroke-dasharray="6 4"'}/><text x="${x + 12}" y="42" style="font:600 13px Inter;fill:var(--ink)">Node ${i + 1}${n.up ? '' : ' (unreachable)'}</text>`;
        if (n.up) n.pods.forEach((p, j) => { const px = x + 14 + (j % 2) * 110, py = 58 + Math.floor(j / 2) * 58; s += `<rect x="${px}" y="${py}" width="100" height="48" rx="6" fill="${p.s === 'run' ? 'var(--k-cache)' : 'var(--k-queue)'}"/><text x="${px + 50}" y="${py + 22}" text-anchor="middle" style="font:600 12px Inter;fill:#fff">web-${p.id}</text><text x="${px + 50}" y="${py + 38}" text-anchor="middle" style="font:11px Inter;fill:#fff">${p.s === 'run' ? 'running' : 'starting'}</text>`; });
      });
      b.querySelector('svg').innerHTML = s;
      const D = +$('d').value, r = running();
      $('k-d').textContent = D; $('k-r').textContent = r; $('k-p').textContent = pending; $('kk-r').classList.toggle('hot', r < D);
      $('o-d').textContent = ': ' + D;
    }
    $('kp').onclick = () => { const n = nodes.find(x => x.up && x.pods.length); if (n) { n.pods.splice(Math.floor(Math.random() * n.pods.length), 1); log('A pod crashed and is gone.'); draw(); } };
    $('kn').onclick = () => { if (nodes[1].up) { nodes[1].up = false; nodes[1].pods = []; log('Node 2 stopped sending heartbeats. After the grace period its pods are marked lost.'); draw(); } };
    $('rn').onclick = () => { if (!nodes[1].up) { nodes[1].up = true; log('Node 2 is back with no pods. Existing pods are not moved; new ones may land there.'); draw(); } };
    timer = setInterval(tick, 700); autostop(fig, () => clearInterval(timer)); draw();
  });

  SD.register('co-flow', box => SD.stepper(box, {
    title: 'From "kubectl apply" to a running container', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Engineer / CI', sub: 'kubectl apply', kind: 'client', x: 90, y: 80, w: 150, badge: 'above' },
      { id: 'api', label: 'API server', sub: 'auth, validation', kind: 'svc', x: 330, y: 80, w: 160, badge: 'above' },
      { id: 'etcd', label: 'etcd', sub: 'Raft, desired + actual state', kind: 'db', x: 330, y: 280, w: 190, badge: 'below' },
      { id: 'ctl', label: 'Controllers', sub: 'deployment, replica set', kind: 'svc', x: 590, y: 80, w: 180, badge: 'above' },
      { id: 'sch', label: 'Scheduler', kind: 'svc', x: 590, y: 280, w: 140, badge: 'below' },
      { id: 'kl', label: 'Kubelet on node 3', sub: 'runs containers', kind: 'edge', x: 800, y: 180, w: 160 }
    ],
    edges: [['u', 'api'], ['api', 'etcd'], ['ctl', 'api'], ['sch', 'api'], ['kl', 'api']],
    scenarios: [
      { name: 'Deploy', intro: 'Every component watches the API server and moves actual state towards desired state.', steps: [
        { from: 'u', to: 'api', msg: 'Deployment web: replicas 6, image v42', text: 'The engineer declares what they want, not the steps to get there.' },
        { from: 'api', to: 'etcd', msg: 'store desired state (revision 881)', text: 'The API server authenticates, validates, runs admission checks and writes the object to etcd, the only database.' },
        { from: 'api', to: 'ctl', msg: 'watch event: deployment changed', text: 'The deployment controller watches for changes, creates a new replica set and scales it up while scaling the old one down (rolling update).' },
        { from: 'ctl', to: 'api', msg: 'create 6 pods (unscheduled)', text: 'Pods are created as objects with no node yet.' },
        { from: 'api', to: 'sch', msg: 'watch: 6 pods pending', text: 'The scheduler filters nodes that fit (CPU, memory, affinity, taints) and scores them (spread, bin packing).' },
        { from: 'sch', to: 'api', msg: 'bind web-7 → node 3', text: 'Binding is just another write to the API server.' },
        { from: 'api', to: 'kl', msg: 'watch: pod assigned to me', state: { kl: 'pull image, start' }, text: 'The kubelet on node 3 sees the pod, pulls the image, starts containers, and runs health checks.' },
        { from: 'kl', to: 'api', msg: 'status: Running, Ready', res: true, text: 'Status flows back the same way. When readiness passes, the pod joins the service\'s load balancing.' }
      ] },
      { name: 'Node dies', intro: 'Nobody "handles" the failure; the loops just notice the gap.', steps: [
        { at: 'kl', msg: 'heartbeats stop', bad: true, state: { kl: 'NotReady' }, text: 'Node 3 loses power. Its kubelet stops renewing its lease.' },
        { from: 'ctl', to: 'api', msg: 'node lifecycle: mark NotReady, evict pods', text: 'After a grace period the node controller marks the node unhealthy and its pods for deletion.' },
        { from: 'ctl', to: 'api', msg: 'replica set: 4 of 6 → create 2', text: 'The replica set controller sees fewer pods than desired and creates replacements.' },
        { from: 'sch', to: 'api', msg: 'bind to nodes 1 and 2', res: true, text: 'The scheduler places them elsewhere. Desired state was never changed; the system healed by reconciling.' }
      ] }
    ]
  }));

  /* ================= Social graph ================= */
  SD.register('sg-hops', box => {
    const fig = SD.frame(box, 'Why multi-hop graph queries explode', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Average friends per user<output id="o-k"></output></span><input type="range" id="k" min="10" max="1000" step="10" value="200"></label>
      <label><span>Hops<output id="o-h"></output></span><input type="range" id="h" min="1" max="3" value="2"></label>
      <label><span>Shards (users spread by hash)<output id="o-s"></output></span><input type="range" id="s" min="1" max="4096" step="1" value="512"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Fan-out per hop"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-v">0</b><span>edges read</span></div><div class="kpi"><b id="k-sh">0</b><span>shards touched</span></div><div class="kpi" id="kk-t"><b id="k-t">0</b><span>rough latency (parallel per hop)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const K = +$('k').value, H = +$('h').value, S = +$('s').value;
      let tot = 0, s = '', per = [];
      for (let i = 1; i <= H; i++) { const v = Math.pow(K, i); per.push(v); tot += v; }
      const shards = Math.min(S, Math.round(S * (1 - Math.pow(1 - 1 / S, per[H - 1]))));
      const lat = per.reduce((a, v) => a + 2 + Math.log2(Math.min(S, v) + 1) * 1.5 + v / 20000, 0);
      per.forEach((v, i) => { const w = Math.max(4, Math.log10(v + 1) / Math.log10(Math.pow(1000, 3) + 1) * 600), y = 15 + i * 42;
        s += `<text x="20" y="${y + 18}" style="font:600 12px Inter;fill:var(--ink)">Hop ${i + 1}</text><rect x="80" y="${y + 4}" width="${w}" height="20" rx="4" fill="${i === 2 ? 'var(--red)' : 'var(--k-db)'}"/><text x="${88 + w}" y="${y + 19}" style="font:12px Inter;fill:var(--mute)">${SD.fmt(v)} users</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('k-v').textContent = SD.fmt(tot); $('k-sh').textContent = SD.fmt(shards) + ' of ' + SD.fmt(S); $('k-t').textContent = lat.toFixed(0) + ' ms';
      $('kk-t').classList.toggle('hot', lat > 100);
      $('o-k').textContent = ': ' + K; $('o-h').textContent = ': ' + H; $('o-s').textContent = ': ' + SD.fmt(S);
      $('msg').textContent = H === 1 ? 'One hop is a single list read from one shard if edges are stored with their source user. This is the query to make fast.'
        : H === 2 ? 'Two hops ("friends of friends") read tens of thousands of edges across almost every shard. Do it offline (precompute "people you may know") or sample, not on every page load.'
        : 'Three hops touch a large fraction of the whole graph. No online store answers this per request; it is a batch graph-processing job.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('sg-flow', box => SD.stepper(box, {
    title: 'Reads and writes through a graph cache (TAO-style)', h: 380, w: 880,
    nodes: [
      { id: 'web', label: 'Web servers', kind: 'client', x: 90, y: 180, w: 130 },
      { id: 'fc', label: 'Follower cache', sub: 'region, many copies', kind: 'cache', x: 320, y: 90, w: 180, badge: 'above' },
      { id: 'lc', label: 'Leader cache', sub: 'one per shard', kind: 'cache', x: 560, y: 90, w: 170, badge: 'above' },
      { id: 'db', label: 'MySQL shard', sub: 'objects + edge lists', kind: 'db', x: 560, y: 290, w: 170, badge: 'below' },
      { id: 'rep', label: 'Other region', sub: 'async replica', kind: 'db', x: 790, y: 290, w: 150, badge: 'below' }
    ],
    edges: [['web', 'fc'], ['fc', 'lc'], ['lc', 'db'], ['db', 'rep'], ['lc', 'fc']],
    scenarios: [
      { name: 'Read friend list', intro: 'Almost every read is served from memory.', steps: [
        { from: 'web', to: 'fc', msg: 'assoc_range(user 42, FRIEND, 0, 50)', text: 'The graph API has two kinds of things: objects (users, posts) and associations (typed edges like FRIEND, LIKES), stored per source id.' },
        { at: 'fc', msg: 'hit: 99% of reads', text: 'Follower caches in each region hold hot edge lists. Many web servers share them.' },
        { from: 'fc', to: 'lc', msg: 'miss → leader for shard 17', text: 'On a miss, the follower asks the leader cache for that shard, which protects the database from thundering herds.' },
        { from: 'lc', to: 'db', msg: 'SELECT edges WHERE id1=42 AND type=FRIEND ORDER BY time', res: true, text: 'Edges for one user live on one shard (sharded by source id), so a one-hop list is one indexed range read.' }
      ] },
      { name: 'Add a friend', intro: 'Writes go through the leader to keep caches consistent.', steps: [
        { from: 'web', to: 'fc', msg: 'assoc_add(42, FRIEND, 77)', text: 'The write goes to the follower, which forwards it.' },
        { from: 'fc', to: 'lc', msg: 'forward write', text: 'The leader cache for user 42\'s shard serialises writes for that shard.' },
        { from: 'lc', to: 'db', msg: 'insert 42→77 and inverse 77→42', state: { db: 'edge stored' }, text: 'Both directions are written (they may live on different shards); the inverse edge is written by a second call and repaired if it fails.' },
        { from: 'lc', to: 'fc', msg: 'invalidate / refill edge list', text: 'Leaders send invalidations to followers, so other users soon see the new friendship.' },
        { from: 'db', to: 'rep', msg: 'replicate', res: true, text: 'Other regions receive the change asynchronously. Users read their own writes because their region\'s follower was updated directly.' }
      ] }
    ]
  }));

  /* ================= Search cluster ================= */
  SD.register('sc-tail', box => {
    const fig = SD.frame(box, 'Scatter-gather: the slowest shard sets the latency', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Shards per query<output id="o-s"></output></span><input type="range" id="s" min="1" max="200" value="20"></label>
      <label><span>Chance a shard is slow (GC, merge, busy disk)<output id="o-p"></output></span><input type="range" id="p" min="0" max="5" step="0.1" value="1"></label></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="hedge"> Hedged requests: after 20 ms, ask another replica too</label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="140" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi"><b id="k-50">0</b><span>median query latency</span></div><div class="kpi" id="kk-99"><b id="k-99">0</b><span>p99 query latency</span></div><div class="kpi"><b id="k-f">0</b><span>queries that hit a slow shard</span></div></div>
      <p class="note" id="msg"></p><p class="note">Histogram of 4,000 simulated queries (bar height on a square-root scale so the slow tail is visible). Red bars are queries over 100 ms.</p>`;
    const $ = id => b.querySelector('#' + id);
    const shardLat = (p, hedge) => { const one = () => (Math.random() < p ? 150 + Math.random() * 150 : 5 + Math.random() * 10); const a = one(); return hedge && a > 20 ? Math.min(a, 20 + one()) : a; };
    function draw() {
      const S = +$('s').value, P = +$('p').value / 100, hedge = $('hedge').checked, N = 4000, qs = [];
      let slow = 0;
      for (let i = 0; i < N; i++) { let m = 0; for (let j = 0; j < S; j++) m = Math.max(m, shardLat(P, hedge)); qs.push(m + 3); if (m > 100) slow++; }
      qs.sort((a, c) => a - c);
      const c = b.querySelector('canvas'), x = c.getContext('2d'), W = c.width, H = c.height; x.clearRect(0, 0, W, H);
      const bins = new Array(60).fill(0); qs.forEach(v => bins[Math.min(59, Math.floor(v / 5))]++); const mx = Math.max(...bins);
      const css = getComputedStyle(b); bins.forEach((v, i) => { const h = v ? Math.max(2, Math.sqrt(v / mx) * (H - 20)) : 0; x.fillStyle = i * 5 > 100 ? css.getPropertyValue('--red').trim() || '#e8251a' : css.getPropertyValue('--k-db').trim() || '#2f5fd0'; x.fillRect(10 + i * 12.8, H - 15 - h, 10, h); });
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('0 ms', 10, H - 2); x.fillText('150 ms', 10 + 30 * 12.8, H - 2); x.fillText('300 ms', W - 50, H - 2);
      $('k-50').textContent = qs[N / 2].toFixed(0) + ' ms'; $('k-99').textContent = qs[Math.floor(N * 0.99)].toFixed(0) + ' ms'; $('k-f').textContent = (slow / N * 100).toFixed(0) + '%';
      $('kk-99').classList.toggle('hot', qs[Math.floor(N * 0.99)] > 100);
      $('o-s').textContent = ': ' + S; $('o-p').textContent = ': ' + (+$('p').value).toFixed(1) + '%';
      $('msg').textContent = hedge ? 'Hedging sends a second copy of a slow shard request to another replica and takes whichever answers first. A few percent extra load removes most of the tail.'
        : `Each shard is usually fast, but a query waits for all ${S}. The chance that at least one is slow is 1 − (1 − p)^${S} = ${((1 - Math.pow(1 - P, S)) * 100).toFixed(0)}%. More shards means a worse tail.`;
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('sc-flow', box => SD.stepper(box, {
    title: 'Indexing a document and running a query', h: 380, w: 880,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 180, w: 100 },
      { id: 'co', label: 'Coordinator node', sub: 'routes, merges', kind: 'svc', x: 280, y: 180, w: 170 },
      { id: 'p1', label: 'Shard 1 primary', sub: 'translog + segments', kind: 'db', x: 540, y: 70, w: 180, badge: 'above' },
      { id: 'r1', label: 'Shard 1 replica', kind: 'db', x: 790, y: 70, w: 150, badge: 'above' },
      { id: 'p2', label: 'Shard 2', kind: 'db', x: 540, y: 200, w: 140 },
      { id: 'p3', label: 'Shard 3', kind: 'db', x: 540, y: 320, w: 140, badge: 'below' }
    ],
    edges: [['c', 'co'], ['co', 'p1'], ['co', 'p2'], ['co', 'p3'], ['p1', 'r1']],
    scenarios: [
      { name: 'Index a document', intro: 'Durable at once, searchable about a second later.', steps: [
        { from: 'c', to: 'co', msg: 'PUT /products/_doc/881', text: 'Any node can coordinate. It hashes the document id to pick the shard: shard = hash(id) mod number of primary shards.' },
        { from: 'co', to: 'p1', msg: 'route to shard 1 primary', text: 'The primary writes the document to an in-memory buffer and appends it to the translog (its write-ahead log).' },
        { from: 'p1', to: 'r1', msg: 'replicate operation', text: 'The operation is replicated to in-sync replicas before the write is acknowledged.' },
        { at: 'p1', msg: 'refresh (every 1 s): new segment', state: { p1: 'doc searchable' }, text: 'A refresh turns the buffer into a new immutable segment, making it searchable. Segments are merged in the background.' },
        { from: 'p1', to: 'c', msg: '201 created', res: true, text: 'Acknowledged once durable in translogs on primary and replicas.' }
      ] },
      { name: 'Search', intro: 'Query then fetch, across every shard.', steps: [
        { from: 'c', to: 'co', msg: 'q="wireless headphones", top 10', text: 'A query must ask every shard, because matching documents can be anywhere.' },
        { from: 'co', to: 'p2', msg: 'query phase to a copy of each shard', text: 'Each shard (primary or replica, chosen by load) scores its local matches with BM25 and returns its top 10 ids and scores.' },
        { at: 'co', msg: 'merge 3 × 10 → global top 10', text: 'The coordinator merges the partial lists. Deep pagination (page 500) is expensive because every shard must return 5,000 results.' },
        { from: 'co', to: 'p3', msg: 'fetch phase: get 10 documents', res: true, text: 'Only the shards that hold the final winners are asked for the full documents.' }
      ] }
    ]
  }));

  /* ================= Live comments ================= */
  SD.register('lc-fanout', box => {
    const fig = SD.frame(box, 'Live comments on a big stream: fan-out math', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Viewers watching live<output id="o-v"></output></span><input type="range" id="v" min="3" max="7" step="0.1" value="6"></label>
      <label><span>Comments posted per second<output id="o-c"></output></span><input type="range" id="c" min="1" max="20000" step="10" value="2000"></label>
      <label><span>Connections per gateway server<output id="o-g"></output></span><input type="range" id="g" min="10000" max="500000" step="10000" value="100000"></label></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="cap" checked> Show each viewer at most 10 comments per second (sampled, friends first)</label><label class="chk"><input type="checkbox" id="batch" checked> Batch into one push every 500 ms</label></div>
      <div class="kpis"><div class="kpi" id="kk-d"><b id="k-d">0</b><span>comments delivered per second</span></div><div class="kpi"><b id="k-p">0</b><span>pushes (frames) per second</span></div><div class="kpi"><b id="k-g">0</b><span>gateway servers</span></div><div class="kpi"><b id="k-bw">0</b><span>egress bandwidth</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const V = Math.round(10 ** +$('v').value), C = +$('c').value, G = +$('g').value, cap = $('cap').checked, batch = $('batch').checked;
      const perViewer = cap ? Math.min(C, 10) : C, delivered = V * perViewer, pushes = batch ? V * 2 : delivered;
      $('k-d').textContent = SD.fmt(delivered); $('k-p').textContent = SD.fmt(pushes); $('k-g').textContent = SD.fmt(Math.ceil(V / G)); $('k-bw').textContent = SD.bytes(delivered * 150 * 8).replace('B', 'bit') + '/s';
      $('kk-d').classList.toggle('hot', delivered > 1e9);
      $('o-v').textContent = ': ' + SD.fmt(V); $('o-c').textContent = ': ' + SD.fmt(C); $('o-g').textContent = ': ' + SD.fmt(G);
      $('msg').textContent = cap ? 'Nobody can read 2,000 comments a second. Showing a capped, ranked sample (friends, verified, high quality) keeps delivery proportional to viewers, not viewers × comments.'
        : `Every viewer gets every comment: ${SD.fmt(V)} × ${SD.fmt(C)}. This is the quadratic blow-up that sinks naive designs.`;
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('lc-flow', box => SD.stepper(box, {
    title: 'A comment reaching a million viewers', h: 380, w: 880,
    nodes: [
      { id: 'a', label: 'Commenter', kind: 'client', x: 80, y: 90, w: 120, badge: 'above' },
      { id: 'api', label: 'Comment API', sub: 'auth, filters, store', kind: 'svc', x: 280, y: 90, w: 170, badge: 'above' },
      { id: 'k', label: 'Pub/sub', sub: 'topic per live video', kind: 'queue', x: 520, y: 90, w: 160, badge: 'above' },
      { id: 'g1', label: 'Gateway A', sub: '100K sockets', kind: 'edge', x: 520, y: 290, w: 150, badge: 'below' },
      { id: 'g2', label: 'Gateway B', sub: '100K sockets', kind: 'edge', x: 740, y: 290, w: 150, badge: 'below' },
      { id: 'v', label: 'Viewers', kind: 'client', x: 300, y: 290, w: 120, badge: 'below' }
    ],
    edges: [['a', 'api'], ['api', 'k'], ['k', 'g1'], ['k', 'g2'], ['g1', 'v']],
    scenarios: [
      { name: 'Post and deliver', intro: 'Gateways subscribe to videos their viewers watch; the comment is fanned out per gateway, not per viewer.', steps: [
        { from: 'v', to: 'g1', msg: 'WebSocket: watching video 55', text: 'Each viewer holds a connection to a gateway. The gateway keeps a local map video → connections and subscribes once to that video\'s topic.' },
        { from: 'a', to: 'api', msg: 'comment "what a goal!"', text: 'The API checks rate limits and spam/abuse filters, and stores the comment (for replays and moderation).' },
        { from: 'api', to: 'k', msg: 'publish to video 55', text: 'One publish per comment, to the video\'s channel.' },
        { from: 'k', to: 'g1', msg: 'deliver to subscribed gateways', text: 'The pub/sub layer sends one copy to each gateway that has viewers of video 55: a few hundred gateways, not a million viewers.' },
        { from: 'g1', to: 'v', msg: 'batch every 500 ms (sampled)', res: true, text: 'Each gateway pushes to its local viewers, batched and capped per viewer. Fan-out happens at the edge, in memory.' }
      ] },
      { name: 'Gateway restart', intro: 'Connections are disposable; the client recovers.', steps: [
        { at: 'g2', msg: 'deploy drains gateway B', bad: true, text: 'A deploy or crash drops 100K connections at once.' },
        { from: 'v', to: 'g1', msg: 'reconnect with jitter, last seen id', text: 'Clients reconnect with random backoff so they don\'t stampede, and send the id of the last comment they saw.' },
        { from: 'g1', to: 'v', msg: 'recent comments since id (from a short buffer)', res: true, text: 'Gateways keep a short recent buffer per video, so viewers catch up. For live comments, losing a few is acceptable; for chat history, read from the store.' }
      ] }
    ]
  }));
}
