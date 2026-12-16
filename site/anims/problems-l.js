/* Visuals for Arch 50 problems: CDC pipeline, feature flags, log aggregation, code hosting. */
{
  const h32 = s => { let h = 2166136261; for (let i = 0; i < s.length; i++) { h ^= s.charCodeAt(i); h = Math.imul(h, 16777619); } return h >>> 0; };

  /* ================= CDC pipeline ================= */
  SD.register('cdc-dual', box => {
    const fig = SD.frame(box, 'Dual writes vs change data capture', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Approach</span><select id="m"><option value="dual">Dual write: DB, then index</option><option value="cdc" selected>CDC from the commit log</option></select></label>
      <label><span>Chance the second write fails or the app crashes<output id="o-f"></output></span><input type="range" id="f" min="0" max="5" step=".1" value="1"></label>
      <label><span>Concurrent writers racing on the same rows<output id="o-r"></output></span><input type="range" id="r" min="0" max="10" value="3"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Run 10,000 updates</button></div>
      <div class="kpis"><div class="kpi" id="kk-miss"><b id="k-miss">0</b><span>rows missing or stale in search</span></div><div class="kpi" id="kk-ord"><b id="k-ord">0</b><span>rows where an older value won</span></div><div class="kpi"><b id="k-lag">0</b><span>typical delay before search sees a change</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function label() { $('o-f').textContent = ': ' + (+$('f').value).toFixed(1) + '%'; $('o-r').textContent = ': ' + $('r').value + '%'; }
    function run() {
      label();
      const dual = $('m').value === 'dual', F = +$('f').value / 100, R = +$('r').value / 100, N = 10000;
      let miss = 0, ord = 0;
      for (let i = 0; i < N; i++) { if (!dual) continue; if (Math.random() < F) miss++; else if (Math.random() < R * 0.5) ord++; }
      $('k-miss').textContent = SD.fmt(miss); $('k-ord').textContent = SD.fmt(ord); $('k-lag').textContent = dual ? 'instant' : '100 ms to 2 s';
      $('kk-miss').classList.toggle('hot', miss > 0); $('kk-ord').classList.toggle('hot', ord > 0);
      $('msg').textContent = dual ? 'Two separate writes can\'t be atomic. Some updates never reach the index, and when two requests race, the index can apply them in the opposite order to the database. These errors are silent and permanent until a full re-index.'
        : 'The database commit log is the single source of truth. The connector reads it in commit order and publishes every change, so the index converges to exactly what the database holds, a little later. A crashed connector resumes from its saved log position.';
    }
    $('go').onclick = run; b.addEventListener('input', label); b.addEventListener('change', run); run();
  });

  SD.register('cdc-flow', box => SD.stepper(box, {
    title: 'From a committed row to every consumer', h: 380,
    nodes: [
      { id: 'app', label: 'Orders service', kind: 'client', x: 90, y: 80, w: 150, badge: 'above' },
      { id: 'db', label: 'Postgres', sub: 'WAL / binlog', kind: 'db', x: 90, y: 250, w: 150, badge: 'below' },
      { id: 'cn', label: 'CDC connector', sub: 'Debezium-style', kind: 'svc', x: 330, y: 250, w: 170, badge: 'below' },
      { id: 'k', label: 'Kafka', sub: 'topic per table, key = PK', kind: 'queue', x: 560, y: 250, w: 190, badge: 'below' },
      { id: 'sr', label: 'Schema registry', kind: 'edge', x: 330, y: 80, w: 160, badge: 'above' },
      { id: 'es', label: 'Search index', kind: 'cache', x: 760, y: 90, w: 140, badge: 'above' },
      { id: 'dw', label: 'Warehouse', kind: 'db', x: 760, y: 330, w: 130, badge: 'below' }
    ],
    w: 880,
    edges: [['app', 'db'], ['db', 'cn'], ['cn', 'sr'], ['cn', 'k'], ['k', 'es'], ['k', 'dw']],
    scenarios: [
      { name: 'Stream a change', intro: 'The app only writes its own database.', steps: [
        { from: 'app', to: 'db', msg: 'UPDATE orders SET status=shipped', text: 'A normal transaction. The application knows nothing about CDC.' },
        { from: 'db', to: 'cn', msg: 'logical replication: LSN 0/3A9F, before + after', text: 'The connector acts as a replication client and receives row changes in commit order, with the old and new values.' },
        { from: 'cn', to: 'sr', msg: 'register schema v7', text: 'The change is encoded (Avro or Protobuf) with a schema id, so consumers can handle columns being added.' },
        { from: 'cn', to: 'k', msg: 'key order 881, op u, after {...}', state: { k: 'partition by order id' }, text: 'Keying by primary key keeps all changes to one row in order on one partition.' },
        { from: 'k', to: 'es', msg: 'upsert order 881', text: 'Consumers apply changes idempotently (upsert by key, ignore older versions), so replays are safe.' },
        { from: 'k', to: 'dw', msg: 'micro-batch merge', res: true, text: 'The warehouse merges batches of changes every few minutes. One log, many consumers, each at its own pace.' }
      ] },
      { name: 'New consumer, connector crash', intro: 'Backfill first, then follow the log.', steps: [
        { at: 'cn', msg: 'initial snapshot of orders table', text: 'A new pipeline first reads a consistent snapshot of the table (chunked, so it doesn\'t lock it), noting the log position.' },
        { from: 'cn', to: 'k', msg: 'snapshot rows, then live changes', text: 'Then it streams changes from that position. Watermark-based snapshotting interleaves the two without a gap.' },
        { at: 'cn', msg: 'connector restarts', bad: true, state: { cn: 'DOWN' }, text: 'A deploy or crash stops the connector.' },
        { at: 'db', msg: 'replication slot holds WAL since LSN 0/3A9F', text: 'The database keeps log segments the slot hasn\'t confirmed. Watch this: a long-dead connector can fill the database disk.' },
        { from: 'db', to: 'cn', msg: 'resume from saved offset', res: true, state: { cn: 'running' }, text: 'It resumes from the last offset it stored in Kafka. A few changes may be sent twice (at-least-once), which idempotent consumers absorb.' }
      ] }
    ]
  }));

  /* ================= Feature flags ================= */
  SD.register('ff-rollout', box => {
    const fig = SD.frame(box, 'Percentage rollout by hashing user ids', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Rollout percentage<output id="o-p"></output></span><input type="range" id="p" min="0" max="100" value="20"></label>
      <label><span>Bucketing</span><select id="mode"><option value="hash">Hash of flag key + user id</option><option value="rand">Random per request (wrong)</option></select></label>
      <label><span>Always on for</span><select id="tgt"><option value="none">Nobody extra</option><option value="staff">Employees (rule first)</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Users"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-on">0</b><span>users seeing the new checkout</span></div><div class="kpi" id="kk-flip"><b id="k-flip">0</b><span>users who flipped since last change</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const N = 200, users = Array.from({ length: N }, (_, i) => ({ id: 'u' + (1000 + i * 37), staff: i % 23 === 0 }));
    let prev = null;
    function on(u) { if ($('tgt').value === 'staff' && u.staff) return true; const P = +$('p').value; return $('mode').value === 'hash' ? h32('new-checkout:' + u.id) % 100 < P : Math.random() * 100 < P; }
    function draw() {
      const st = users.map(on); let s = '', flips = 0;
      st.forEach((v, i) => { const x = 30 + (i % 25) * 31, y = 20 + Math.floor(i / 25) * 26, fl = prev && prev[i] !== v; if (fl) flips++;
        s += `<circle cx="${x}" cy="${y}" r="10" fill="${v ? 'var(--k-cache)' : 'var(--panel2)'}" stroke="${fl ? 'var(--red)' : users[i].staff ? 'var(--k-queue)' : 'var(--line)'}" stroke-width="${fl || users[i].staff ? 3 : 1}"/>`; });
      b.querySelector('svg').innerHTML = s; prev = st;
      const n = st.filter(Boolean).length;
      $('k-on').textContent = n + ' of ' + N; $('k-flip').textContent = flips; $('kk-flip').classList.toggle('hot', $('mode').value === 'rand' && flips > 0);
      $('o-p').textContent = ': ' + $('p').value + '%';
      $('msg').textContent = $('mode').value === 'rand' ? 'Random per request: the same user sees the new checkout, then the old one, then the new one again. Metrics are useless and users are confused. Red rings show users who flipped.'
        : 'Each user lands in a fixed bucket from 0 to 99. Raising the percentage only adds users (teal); nobody who had the feature loses it. Hashing with the flag key gives each flag a different set of early users. Purple rings are employees.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('ff-flow', box => SD.stepper(box, {
    title: 'Changing a flag and how apps see it', h: 360,
    nodes: [
      { id: 'ui', label: 'Flag console', kind: 'client', x: 90, y: 80, w: 140, badge: 'above' },
      { id: 'fs', label: 'Flag service', sub: 'rules, audit', kind: 'svc', x: 310, y: 80, w: 150, badge: 'above' },
      { id: 'db', label: 'Flag store', kind: 'db', x: 310, y: 260, w: 130, badge: 'below' },
      { id: 'ed', label: 'Streaming relay', sub: 'SSE fan-out', kind: 'edge', x: 540, y: 160, w: 160 },
      { id: 'svc', label: 'Checkout service', sub: 'SDK, rules in memory', kind: 'svc', x: 760, y: 80, w: 170, badge: 'above' },
      { id: 'mob', label: 'Mobile app', sub: 'evaluated server-side', kind: 'client', x: 760, y: 260, w: 160, badge: 'below' }
    ],
    w: 880,
    edges: [['ui', 'fs'], ['fs', 'db'], ['fs', 'ed'], ['ed', 'svc'], ['ed', 'mob']],
    scenarios: [
      { name: 'Roll out to 20%', intro: 'Evaluation happens inside the app, not over the network.', steps: [
        { from: 'ui', to: 'fs', msg: 'new-checkout: 5% → 20%', text: 'A product manager changes the rollout. The change is validated, needs approval in production, and is written to an audit log.' },
        { from: 'fs', to: 'db', msg: 'save ruleset version 42', text: 'Flag configs are versioned, so a bad change can be rolled back in one click.' },
        { from: 'fs', to: 'ed', msg: 'publish version 42', text: 'The change is pushed to relays near the apps.' },
        { from: 'ed', to: 'svc', msg: 'SSE: ruleset v42', state: { svc: 'rules v42 in memory' }, text: 'Server SDKs hold a streaming connection and keep all rules in memory. Each isEnabled() call is a local hash and compare: microseconds, no network.' },
        { from: 'ed', to: 'mob', msg: 'user\'s evaluated flags only', res: true, text: 'Client SDKs receive only their own evaluated results, so rules and other users\' targeting never leak to devices.' }
      ] },
      { name: 'Kill switch', intro: 'The fastest rollback is a flag.', steps: [
        { at: 'svc', msg: 'error rate up 4x on new checkout', bad: true, text: 'Monitoring links the spike to the flag (its exposure events are tagged).' },
        { from: 'ui', to: 'fs', msg: 'new-checkout OFF', text: 'On-call turns the flag off. No deploy, no build.' },
        { from: 'ed', to: 'svc', msg: 'ruleset v43 in under a second', res: true, state: { svc: 'old checkout' }, text: 'Every instance switches within a second. If the flag service itself is down, SDKs keep the last rules and fall back to coded defaults.' }
      ] }
    ]
  }));

  /* ================= Log aggregation ================= */
  SD.register('la-calc', box => {
    const fig = SD.frame(box, 'How much log data, and what it costs to keep', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Service instances<output id="o-i"></output></span><input type="range" id="i" min="100" max="20000" step="100" value="5000"></label>
      <label><span>Log lines per second per instance<output id="o-l"></output></span><input type="range" id="l" min="1" max="500" value="50"></label>
      <label><span>Bytes per line<output id="o-b"></output></span><input type="range" id="b" min="100" max="2000" step="50" value="400"></label>
      <label><span>Days in fast (indexed) storage<output id="o-h"></output></span><input type="range" id="h" min="1" max="30" value="7"></label>
      <label><span>Share of DEBUG lines kept<output id="o-s"></output></span><input type="range" id="s" min="0" max="100" step="5" value="10"></label>
      <label><span>Index</span><select id="ix"><option value="full">Full-text, every word</option><option value="labels">Labels only, scan chunks</option></select></label></div>
      <div class="kpis"><div class="kpi"><b id="k-in">0</b><span>ingest (after sampling)</span></div><div class="kpi"><b id="k-day">0</b><span>per day, compressed</span></div><div class="kpi hot"><b id="k-hot">0</b><span>fast storage incl. index</span></div><div class="kpi"><b id="k-cold">0</b><span>one year in object storage</span></div></div>
      <p class="note">Assumes 60% of raw lines are DEBUG, 8x compression, a full-text index about as large as the compressed data, and a label-only index around 2% of it. Sampling DEBUG and indexing only labels are the two biggest levers on cost.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const I = +$('i').value, L = +$('l').value, B = +$('b').value, H = +$('h').value, S = +$('s').value / 100, full = $('ix').value === 'full';
      const raw = I * L * B, kept = raw * (0.4 + 0.6 * S), day = kept * 86400 / 8, idx = full ? 1 : 0.02;
      $('k-in').textContent = SD.bytes(kept) + '/s'; $('k-day').textContent = SD.bytes(day); $('k-hot').textContent = SD.bytes(day * H * (1 + idx) * 2); $('k-cold').textContent = SD.bytes(day * 365);
      $('o-i').textContent = ': ' + SD.fmt(I); $('o-l').textContent = ': ' + L; $('o-b').textContent = ': ' + B; $('o-h').textContent = ': ' + H; $('o-s').textContent = ': ' + $('s').value + '%';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('la-flow', box => SD.stepper(box, {
    title: 'A log line from a pod to a search result', h: 380,
    nodes: [
      { id: 'pod', label: 'App pod', sub: 'writes to stdout', kind: 'client', x: 90, y: 90, w: 140, badge: 'above' },
      { id: 'ag', label: 'Node agent', sub: 'tail, parse, buffer', kind: 'edge', x: 300, y: 90, w: 160, badge: 'above' },
      { id: 'k', label: 'Kafka', sub: 'buffer, 3 days', kind: 'queue', x: 520, y: 90, w: 140, badge: 'above' },
      { id: 'ix', label: 'Indexers', kind: 'svc', x: 730, y: 90, w: 130, badge: 'above' },
      { id: 'hot', label: 'Hot store', sub: 'indexed, 7 days', kind: 'db', x: 730, y: 280, w: 150, badge: 'below' },
      { id: 'obj', label: 'Object storage', sub: '1 year', kind: 'db', x: 520, y: 280, w: 150, badge: 'below' },
      { id: 'q', label: 'Query UI', kind: 'client', x: 260, y: 280, w: 120, badge: 'below' }
    ],
    w: 880,
    edges: [['pod', 'ag'], ['ag', 'k'], ['k', 'ix'], ['ix', 'hot'], ['ix', 'obj'], ['q', 'hot'], ['q', 'obj']],
    scenarios: [
      { name: 'Ingest and search', intro: 'Decouple the producers from the indexers with a buffer.', steps: [
        { from: 'pod', to: 'ag', msg: '{"level":"error","order":881,...}', text: 'Apps log structured JSON to stdout. A per-node agent tails container log files; the app never blocks on logging.' },
        { from: 'ag', to: 'k', msg: 'batch + compress, add pod, service, trace id', text: 'The agent parses, adds metadata, drops or samples noisy DEBUG lines, and ships compressed batches.' },
        { from: 'k', to: 'ix', msg: 'consume by partition', text: 'Kafka absorbs spikes and lets indexers fall behind and catch up without losing data.' },
        { from: 'ix', to: 'hot', msg: 'write time-partitioned index (per day)', state: { hot: 'today\'s index' }, text: 'Indexes are split by time and tenant, so old ones can be dropped whole and queries touch only the hours they need.' },
        { from: 'ix', to: 'obj', msg: 'compressed chunks for archive', text: 'Everything also goes to cheap object storage for compliance and rare long-range searches.' },
        { from: 'q', to: 'hot', msg: 'service=checkout level=error last 15m', res: true, text: 'A query filters by time and labels first, then searches text. Recent, narrow queries return in seconds.' }
      ] },
      { name: 'Incident spike', intro: 'Logs grow 10x exactly when you need them most.', steps: [
        { at: 'pod', msg: 'error storm: 10x log volume', bad: true, text: 'A failing dependency makes every request log a stack trace.' },
        { at: 'ag', msg: 'rate limit per service, keep first N of each message', text: 'Agents cap each service\'s rate and collapse repeats ("same error 12,000 times").' },
        { at: 'k', msg: 'lag grows, nothing lost', state: { k: 'lag 4 min' }, text: 'Kafka holds the surplus. Indexers scale out on lag.' },
        { from: 'k', to: 'ix', msg: 'catch up', res: true, text: 'Search is a few minutes behind for a while, but the apps never slowed down and no logs were dropped.' }
      ] }
    ]
  }));

  /* ================= Code hosting ================= */
  SD.register('ch-objects', box => {
    const fig = SD.frame(box, 'Git stores content by hash: a commit adds only what changed', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><label class="chk"><input type="checkbox" data-f="README.md"> edit README.md</label><label class="chk"><input type="checkbox" data-f="src/app.js" checked> edit src/app.js</label><label class="chk"><input type="checkbox" data-f="src/util.js"> edit src/util.js</label><label class="chk"><input type="checkbox" data-f="docs/guide.md"> edit docs/guide.md</label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Commit</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="cols2"><ol class="feed" id="log" style="align-content:start;max-height:280px;overflow:auto"></ol><div><div class="kpis"><div class="kpi"><b id="k-obj">0</b><span>objects stored in total</span></div><div class="kpi"><b id="k-new">0</b><span>new objects in last commit</span></div></div><p class="note" id="msg"></p></div></div>`;
    const $ = id => b.querySelector('#' + id);
    const short = s => h32(s).toString(16).padStart(8, '0').slice(0, 7);
    let files, store, n, parent;
    function commit(first) {
      const changed = first ? Object.keys(files) : [...b.querySelectorAll('[data-f]:checked')].map(c => c.dataset.f);
      changed.forEach(f => { files[f] = files[f] + (first ? '' : ' v' + (n + 1)); });
      const before = store.size, add = (k, label) => { if (!store.has(k)) { store.set(k, label); return true; } return false; };
      const created = [];
      Object.entries(files).forEach(([f, c]) => { const k = 'blob ' + short(c); if (add(k)) created.push(`blob ${short(c)} ← ${f}`); });
      const tree = dir => short(Object.entries(files).filter(([f]) => dir ? f.startsWith(dir + '/') : true).map(([f, c]) => f + short(c)).join('|') + dir);
      ['src', 'docs'].forEach(d => { const k = 'tree ' + tree(d); if (add(k)) created.push(`tree ${tree(d)} ← ${d}/`); });
      const root = 'tree ' + tree(''); if (add(root)) created.push(`tree ${tree('')} ← root /`);
      const c = short(root + parent + n); add('commit ' + c); created.push(`commit ${c} (parent ${parent || 'none'})`); parent = c; n++;
      $('log').innerHTML = `<li class="new"><b>Commit ${n}${first ? ' (initial)' : ''}: ${created.length} new object(s)</b><br>${created.join('<br>')}</li>` + $('log').innerHTML;
      $('k-obj').textContent = store.size; $('k-new').textContent = store.size - before;
      $('msg').textContent = first ? 'Initial commit: every file is a blob, every folder a tree, plus one commit object.' : changed.length ? `Only ${changed.length} changed file(s) made new blobs; their folders and the root got new trees; everything else is shared with the previous commit by hash. This is why branches and forks are cheap and why pushes send only missing objects.` : 'Nothing changed: same root tree, so only a new commit object was needed.';
    }
    function reset() { files = { 'README.md': 'readme', 'src/app.js': 'app', 'src/util.js': 'util', 'docs/guide.md': 'guide' }; store = new Map(); n = 0; parent = ''; $('log').innerHTML = ''; commit(true); }
    $('go').onclick = () => commit(false); $('reset').onclick = reset; reset();
  });

  SD.register('ch-flow', box => SD.stepper(box, {
    title: 'A git push to a hosted repository', h: 380,
    nodes: [
      { id: 'dev', label: 'Developer', sub: 'git push', kind: 'client', x: 90, y: 90, w: 130, badge: 'above' },
      { id: 'fe', label: 'Git frontend', sub: 'SSH / HTTPS, auth', kind: 'edge', x: 300, y: 90, w: 170, badge: 'above' },
      { id: 'rt', label: 'Repo router', sub: 'repo → replicas', kind: 'cache', x: 300, y: 270, w: 160, badge: 'below' },
      { id: 'r1', label: 'Replica A', kind: 'db', x: 560, y: 60, w: 120, badge: 'above' },
      { id: 'r2', label: 'Replica B', kind: 'db', x: 560, y: 170, w: 120 },
      { id: 'r3', label: 'Replica C', kind: 'db', x: 560, y: 280, w: 120, badge: 'below' },
      { id: 'ev', label: 'Events', sub: 'CI, webhooks, PR view', kind: 'queue', x: 780, y: 170, w: 160, badge: 'above' }
    ],
    w: 880,
    edges: [['dev', 'fe'], ['fe', 'rt'], ['fe', 'r1'], ['fe', 'r2'], ['fe', 'r3'], ['r2', 'ev']],
    scenarios: [
      { name: 'Push', intro: 'Git data lives on file servers as real repositories, replicated three ways.', steps: [
        { from: 'dev', to: 'fe', msg: 'push main: 3 new objects (pack)', text: 'The client negotiates which objects the server lacks and sends only those, as a compressed packfile.' },
        { from: 'fe', to: 'rt', msg: 'where is repo 4412?', text: 'Authorisation checks push rights and branch protection. The router maps the repository to its replica set.' },
        { from: 'fe', to: 'r1', msg: 'receive-pack to all 3 replicas', state: { r1: 'objects written', r2: 'objects written', r3: 'objects written' }, text: 'The pack is streamed to all replicas. Objects are immutable and content-addressed, so writing them is safe to repeat.' },
        { at: 'r2', msg: 'vote: update main a1b2 → c3d4', text: 'The only mutable thing is the ref (branch pointer). Replicas agree on the ref update with a quorum vote, then all apply it (a three-phase commit on refs).' },
        { from: 'r2', to: 'ev', msg: 'push event: main c3d4', res: true, text: 'After the ref update commits, events start CI, webhooks and pull request updates.' }
      ] },
      { name: 'Replica falls behind', intro: 'Checksums decide who is right.', steps: [
        { at: 'r3', msg: 'disk slow, missed ref update', bad: true, state: { r3: 'stale' }, text: 'Replica C failed the vote. The push still succeeds because A and B agreed.' },
        { at: 'rt', msg: 'mark C unhealthy for repo 4412', text: 'The router stops sending reads for this repo to C.' },
        { from: 'r1', to: 'r3', msg: 'repair: copy missing objects + refs', res: true, state: { r3: 'repaired' }, text: 'A background job compares checksums of refs and repairs C from a healthy replica. Reads are served from any up-to-date replica.' }
      ] }
    ]
  }));
}
