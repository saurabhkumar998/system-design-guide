/* Visuals for Arch 50 problems: workflow orchestration, cloud file storage, time-series DB, blob storage. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Workflow orchestration ================= */
  SD.register('wf-flow', box => SD.stepper(box, {
    title: 'A durable workflow: history plus replay', h: 370,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 80, w: 110, badge: 'above' },
      { id: 'o', label: 'Orchestrator', sub: 'history + task queues', kind: 'edge', x: 320, y: 80, w: 190, badge: 'above' },
      { id: 'db', label: 'History store', sub: 'events per workflow', kind: 'db', x: 320, y: 310, w: 190, h: 56, badge: 'below' },
      { id: 'w', label: 'Workflow worker', sub: 'deterministic code', kind: 'svc', x: 620, y: 80, w: 190, badge: 'above' },
      { id: 'a', label: 'Activity worker', sub: 'side effects', kind: 'svc', x: 620, y: 230, w: 180 },
      { id: 'ext', label: 'Payment API', kind: 'edge', x: 860, y: 230, w: 130, badge: 'above' }
    ],
    edges: [['c', 'o'], ['o', 'db'], ['o', 'w'], ['o', 'a'], ['a', 'ext']],
    scenarios: [
      { name: 'Run an order workflow', intro: 'Code looks sequential; every step is recorded so it can resume anywhere.', steps: [
        { from: 'c', to: 'o', msg: 'start OrderWorkflow(id=order-51)', state: { db: '1 WorkflowStarted' }, text: 'Starting with a business id makes it idempotent: starting order-51 twice returns the same workflow.' },
        { from: 'o', to: 'w', msg: 'workflow task', text: 'A workflow worker runs the code until it needs something: here, the first activity.' },
        { from: 'w', to: 'o', msg: 'schedule ChargeCard', state: { db: '… 5 ActivityScheduled' }, text: 'The decision is recorded in history. The code itself does no I/O.' },
        { from: 'o', to: 'a', msg: 'activity task ChargeCard', text: 'An activity worker picks it up from a task queue.' },
        { from: 'a', to: 'ext', msg: 'charge, idempotency key order-51-charge', text: 'Activities do the real side effects, with retries and timeouts, and idempotency keys so retries are safe.' },
        { from: 'a', to: 'o', msg: 'completed: auth 8H2K', state: { db: '… 7 ActivityCompleted' }, text: 'The result is appended to history.' },
        { from: 'o', to: 'w', msg: 'continue → sleep(3 days)', state: { db: '… 9 TimerStarted' }, text: 'A durable timer is just another history event; no worker is busy while it waits.' },
        { at: 'o', msg: 'timer fires, workflow continues', res: true, text: 'Three days later the orchestrator wakes the workflow to send a review request.' }
      ] },
      { name: 'Worker crashes', intro: 'Replay rebuilds the in-memory state from history.', steps: [
        { at: 'w', msg: 'worker process killed', bad: true, state: { w: 'DOWN' }, text: 'The machine running the workflow code dies mid-way.' },
        { from: 'o', to: 'w', msg: 'task to another worker + full history', state: { w: 'replaying' }, text: 'Another worker gets the workflow task along with its history.' },
        { at: 'w', msg: 'replay: ChargeCard already done → skip', text: 'It re-runs the code from the top; each step whose result is in history returns that result instead of executing again.' },
        { at: 'w', msg: 'reach new code → continue', res: true, state: { w: 'running' }, text: 'Execution continues exactly where it stopped. This is why workflow code must be deterministic: no random numbers, clock reads or direct I/O outside the SDK.' }
      ] }
    ]
  }));

  SD.register('wf-dag', box => {
    const fig = SD.frame(box, 'Running a DAG of tasks', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="go">Run pipeline</button><label class="chk"><input type="checkbox" id="flaky" checked> "Transform" fails twice before succeeding</label><label class="chk"><input type="checkbox" id="dead"> "Load" always fails</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Task DAG"></svg></div>
      <div class="log" id="log" style="max-height:140px;overflow:auto"></div>`;
    const $ = id => b.querySelector('#' + id);
    const T = { extract_a: { x: 90, y: 60, dep: [] }, extract_b: { x: 90, y: 170, dep: [] }, transform: { x: 330, y: 115, dep: ['extract_a', 'extract_b'] }, validate: { x: 560, y: 60, dep: ['transform'] }, load: { x: 560, y: 170, dep: ['transform'] }, report: { x: 760, y: 115, dep: ['validate', 'load'] } };
    let st, tries, timer = null, tick = 0;
    const col = { wait: 'var(--line)', run: '#e0a100', ok: 'var(--k-cache)', retry: '#e0a100', fail: '#e8251a', blocked: 'var(--k-edge)' };
    function reset() { st = {}; tries = {}; Object.keys(T).forEach(k => { st[k] = 'wait'; tries[k] = 0; }); tick = 0; $('log').innerHTML = ''; draw(); }
    function log(m) { $('log').innerHTML = `<div>t=${tick}s ${m}</div>` + $('log').innerHTML; }
    function step() {
      tick++;
      Object.entries(T).forEach(([k, t]) => {
        if (st[k] === 'run' || st[k] === 'retry') {
          tries[k]++;
          const fail = (k === 'transform' && $('flaky').checked && tries[k] <= 2) || (k === 'load' && $('dead').checked);
          if (fail) { if (tries[k] >= 4) { st[k] = 'fail'; log(`${k} failed after ${tries[k]} attempts → dead`); } else { st[k] = 'retry'; log(`${k} attempt ${tries[k]} failed, retry with backoff`); } }
          else { st[k] = 'ok'; log(`${k} succeeded`); }
        }
      });
      Object.entries(T).forEach(([k, t]) => {
        if (st[k] !== 'wait') return;
        if (t.dep.some(d => st[d] === 'fail' || st[d] === 'blocked')) { st[k] = 'blocked'; log(`${k} blocked: upstream failed`); }
        else if (t.dep.every(d => st[d] === 'ok')) { st[k] = 'run'; log(`${k} started`); }
      });
      draw();
      if (Object.values(st).every(s => s === 'ok' || s === 'fail' || s === 'blocked')) { clearInterval(timer); timer = null; $('go').textContent = 'Run pipeline'; log(Object.values(st).every(s => s === 'ok') ? 'pipeline complete' : 'pipeline stopped: fix and resume from the failed task (completed tasks are not re-run)'); }
    }
    function draw() {
      let s = '';
      Object.entries(T).forEach(([k, t]) => t.dep.forEach(d => { const f = T[d]; s += `<line x1="${f.x + 60}" y1="${f.y}" x2="${t.x - 60}" y2="${t.y}" stroke="var(--line)" stroke-width="2" marker-end="url(#ah)"/>`; }));
      Object.entries(T).forEach(([k, t]) => { s += `<rect x="${t.x - 60}" y="${t.y - 22}" width="120" height="44" rx="8" fill="${col[st[k]]}"/><text x="${t.x}" y="${t.y - 2}" text-anchor="middle" style="font:600 12px Inter;fill:${st[k] === 'wait' ? 'var(--ink)' : '#fff'}">${k}</text><text x="${t.x}" y="${t.y + 14}" text-anchor="middle" style="font:11px Inter;fill:${st[k] === 'wait' ? 'var(--mute)' : '#fff'}">${st[k]}${tries[k] > 1 ? ' · try ' + tries[k] : ''}</text>`; });
      b.querySelector('svg').innerHTML = `<defs><marker id="ah" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0 L10 5 L0 10z" fill="var(--mute)"/></marker></defs>` + s;
    }
    $('go').onclick = () => { if (timer) return; reset(); timer = setInterval(step, 700); $('go').textContent = 'Running…'; };
    reset(); autostop(fig, () => clearInterval(timer));
  });

  /* ================= Cloud file storage ================= */
  SD.register('fs-sync', box => SD.stepper(box, {
    title: 'Syncing a file edit across devices', h: 370,
    nodes: [
      { id: 'l', label: 'Laptop client', sub: 'watcher + chunker', kind: 'client', x: 90, y: 90, w: 160, badge: 'above' },
      { id: 'm', label: 'Metadata service', sub: 'file → block list', kind: 'svc', x: 360, y: 90, w: 180, badge: 'above' },
      { id: 'mdb', label: 'Metadata DB', sub: 'sharded by namespace', kind: 'db', x: 620, y: 90, w: 190, h: 56, badge: 'above' },
      { id: 'bs', label: 'Block store', sub: 'content-addressed', kind: 'db', x: 360, y: 290, w: 180, h: 56, badge: 'below' },
      { id: 'n', label: 'Notification service', kind: 'queue', x: 620, y: 220, w: 190 },
      { id: 'p', label: 'Phone client', kind: 'client', x: 870, y: 300, w: 130, badge: 'below' }
    ],
    edges: [['l', 'm'], ['m', 'mdb'], ['l', 'bs'], ['m', 'n'], ['n', 'p'], ['p', 'm'], ['p', 'bs']],
    scenarios: [
      { name: 'Edit and sync', intro: 'Only changed blocks move; metadata commits make the new version visible.', steps: [
        { at: 'l', msg: 'report.docx changed: split into 4 MB blocks, hash each', text: 'The desktop client notices the save, splits the file into blocks and computes a SHA-256 hash for each.' },
        { from: 'l', to: 'm', msg: 'commit report.docx v8 = [h1, h2, h9, h4]', text: 'It asks to commit the new version as a list of block hashes, based on version 7.' },
        { from: 'm', to: 'l', msg: 'need h9 only', text: 'The server already has h1, h2 and h4 (unchanged blocks, or the same blocks from any user): only the new block must be uploaded. This is deduplication.' },
        { from: 'l', to: 'bs', msg: 'PUT block h9 (compressed)', state: { bs: '+ h9' }, text: 'One block uploads instead of the whole file.' },
        { from: 'm', to: 'mdb', msg: 'v8 if current = v7', state: { mdb: 'report.docx v8' }, text: 'The metadata commit is atomic and conditional on the base version.' },
        { from: 'm', to: 'n', msg: 'namespace changed, cursor 5521', text: 'Other devices of the user (and people the folder is shared with) are told something changed.' },
        { from: 'n', to: 'p', msg: 'poke', text: 'The phone holds a long-poll or push connection that just says "fetch changes".' },
        { from: 'p', to: 'm', msg: 'list changes since cursor 5510', text: 'The phone asks for changes since its last cursor and gets the new block list.' },
        { from: 'p', to: 'bs', msg: 'GET h9 only', res: true, state: { p: 'report.docx v8' }, text: 'It downloads only the blocks it lacks and rebuilds the file locally.' }
      ] },
      { name: 'Conflicting edits', intro: 'Two offline edits to the same version.', steps: [
        { at: 'l', msg: 'laptop edits v7 offline → v8?', text: 'The laptop edits while offline.' },
        { at: 'p', msg: 'phone edits v7 offline → v8?', text: 'So does the phone.' },
        { from: 'p', to: 'm', msg: 'commit based on v7', state: { mdb: 'report.docx v8 (phone)' }, text: 'The phone reconnects first and wins.' },
        { from: 'l', to: 'm', msg: 'commit based on v7', bad: true, text: 'The laptop\'s commit fails: the base version is no longer current.' },
        { from: 'm', to: 'mdb', msg: 'save as "report (laptop conflicted copy).docx"', res: true, text: 'Nothing is lost: the losing edit becomes a conflicted copy for the user to merge. Real-time co-editing (Google Docs) instead uses operational transforms or CRDTs.' }
      ] }
    ]
  }));

  SD.register('fs-chunks', box => {
    const fig = SD.frame(box, 'Fixed-size vs content-defined chunking', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="ins">Insert 3 characters near the start</button><button class="vbtn" id="edit">Change 1 character in the middle</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Chunks"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-f">0</b><span>fixed-size blocks to upload</span></div><div class="kpi"><b id="k-c">0</b><span>content-defined chunks to upload</span></div></div>
      <p class="note" id="msg">Teal blocks already exist on the server; red blocks are new and must be uploaded.</p>`;
    const $ = id => b.querySelector('#' + id);
    const base = 'the quick brown fox jumps over the lazy dog while seven wizards quietly box jugs of liquor and pack my box with five dozen jugs as the sun sets slowly over distant hills and rivers bend toward the sea';
    let text = base;
    const h = s => { let x = 0; for (const c of s) x = (x * 31 + c.charCodeAt(0)) >>> 0; return x; };
    const fixed = t => { const out = []; for (let i = 0; i < t.length; i += 16) out.push(t.slice(i, i + 16)); return out; };
    const cdc = t => { const out = []; let start = 0; for (let i = 0; i < t.length; i++) { const w = t.slice(Math.max(0, i - 3), i + 1); if ((i - start >= 6 && h(w) % 9 === 0) || i - start >= 30) { out.push(t.slice(start, i + 1)); start = i + 1; } } if (start < t.length) out.push(t.slice(start)); return out; };
    function draw(msg) {
      const fOld = new Set(fixed(base)), cOld = new Set(cdc(base)), f = fixed(text), c = cdc(text);
      const row = (chunks, old, y, label) => { let x = 30, s = `<text x="30" y="${y - 8}" style="font:12px Inter;fill:var(--mute)">${label}</text>`; const total = text.length, W = 760;
        chunks.forEach(ch => { const w = ch.length / total * W; s += `<rect x="${x}" y="${y}" width="${Math.max(2, w - 2)}" height="40" rx="3" fill="${old.has(ch) ? 'var(--k-cache)' : '#e8251a'}"/>`; x += w; }); return s; };
      b.querySelector('svg').innerHTML = row(f, fOld, 40, 'Fixed-size blocks (every 16 characters)') + row(c, cOld, 130, 'Content-defined chunks (boundaries chosen by a rolling hash of the content)');
      $('k-f').textContent = f.filter(x => !fOld.has(x)).length + ' of ' + f.length; $('k-c').textContent = c.filter(x => !cOld.has(x)).length + ' of ' + c.length;
      if (msg) $('msg').textContent = msg;
    }
    $('ins').onclick = () => { text = text.slice(0, 10) + 'XYZ' + text.slice(10); draw('An insertion shifts every later byte. Fixed-size blocks all change after the edit point; content-defined boundaries move with the content, so only the chunk around the edit changes.'); };
    $('edit').onclick = () => { const i = Math.floor(text.length / 2); text = text.slice(0, i) + (text[i] === 'Q' ? 'q' : 'Q') + text.slice(i + 1); draw('An in-place change touches only one block either way.'); };
    $('reset').onclick = () => { text = base; draw('Teal blocks already exist on the server; red blocks are new and must be uploaded.'); };
    draw();
  });

  /* ================= Time-series database ================= */
  SD.register('tsdb-flow', box => SD.stepper(box, {
    title: 'Write and query path of a time-series database', h: 360,
    nodes: [
      { id: 'ag', label: 'Agents / scrapers', kind: 'client', x: 90, y: 80, w: 160, badge: 'above' },
      { id: 'ing', label: 'Ingesters', sub: 'shard by series', kind: 'svc', x: 330, y: 80, w: 160, badge: 'above' },
      { id: 'wal', label: 'WAL', kind: 'queue', x: 330, y: 220, w: 120 },
      { id: 'head', label: 'Head block', sub: 'last 2 h in memory', kind: 'cache', x: 580, y: 80, w: 170, badge: 'above' },
      { id: 'obj', label: 'Object storage', sub: 'compressed blocks', kind: 'db', x: 580, y: 280, w: 170, h: 56, badge: 'below' },
      { id: 'q', label: 'Query engine', kind: 'svc', x: 840, y: 180, w: 140, badge: 'above' }
    ],
    edges: [['ag', 'ing'], ['ing', 'wal'], ['ing', 'head'], ['head', 'obj'], ['q', 'head'], ['q', 'obj']],
    scenarios: [
      { name: 'Write samples', intro: 'Appends to many small series, compressed by time.', steps: [
        { from: 'ag', to: 'ing', msg: 'cpu{host="a7",core="3"} 0.82 @ 12:00:10', text: 'Each sample is (series labels, timestamp, value). Series are identified by a hash of their label set.' },
        { from: 'ing', to: 'wal', msg: 'append to WAL', text: 'The sample is appended to a write-ahead log for crash recovery.' },
        { from: 'ing', to: 'head', msg: 'append to series chunk', state: { head: 'series #9 chunk: 120 samples' }, text: 'In memory, each series has an open chunk. Timestamps are delta-of-delta encoded and values XOR-compressed (Gorilla): about 1.4 bytes per sample instead of 16.' },
        { at: 'head', msg: 'index: label → series ids', text: 'An inverted index maps each label value to the series that have it, so queries can find series by labels.' },
        { from: 'head', to: 'obj', msg: 'every 2 h: cut immutable block', res: true, state: { obj: 'block 10:00–12:00' }, text: 'Old data is written out as an immutable, compressed block with its own index, then compacted into bigger blocks and downsampled for long retention.' }
      ] },
      { name: 'Run a query', intro: 'Find series by labels, then read only the needed time range.', steps: [
        { from: 'q', to: 'head', msg: 'rate(http_requests{svc="api"}[5m]) last 6 h', text: 'The query engine splits the range: recent part from ingesters, older part from blocks.' },
        { at: 'head', msg: 'postings: svc="api" → 420 series', text: 'Label matchers intersect posting lists to find matching series.' },
        { from: 'q', to: 'obj', msg: 'read chunks 06:00–10:00', text: 'Only chunks in the time range for those series are fetched (with a cache in front).' },
        { at: 'q', msg: 'decode, compute rate, aggregate', res: true, text: 'Results are computed per series then aggregated. Long ranges use pre-downsampled data (5 minute or 1 hour resolution).' }
      ] }
    ]
  }));

  SD.register('tsdb-card', box => {
    const fig = SD.frame(box, 'Cardinality: how labels multiply series', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Hosts<output id="o-h"></output></span><input type="range" id="h" min="10" max="10000" step="10" value="1000"></label>
      <label><span>Metrics per host<output id="o-m"></output></span><input type="range" id="m" min="10" max="2000" step="10" value="300"></label>
      <label><span>Values of an "endpoint" label<output id="o-e"></output></span><input type="range" id="e" min="1" max="200" value="20"></label>
      <label><span>Scrape interval<output id="o-s"></output></span><input type="range" id="s" min="5" max="60" step="5" value="15"></label></div>
      <label class="chk"><input type="checkbox" id="uid"> Someone adds a user_id label (50k users)</label>
      <div class="kpis"><div class="kpi hot"><b id="k-s">0</b><span>active series</span></div><div class="kpi"><b id="k-r">0</b><span>samples per second</span></div><div class="kpi"><b id="k-m">0</b><span>ingester memory (about 4 KB per series)</span></div><div class="kpi"><b id="k-d">0</b><span>disk per day (1.4 B per sample)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const H = +$('h').value, M = +$('m').value, E = +$('e').value, S = +$('s').value, U = $('uid').checked;
      const series = H * M * (0.8 + 0.2 * E) * (U ? 50000 * 0.01 : 1), rate = series / S;
      $('k-s').textContent = SD.fmt(Math.round(series)); $('k-r').textContent = SD.fmt(Math.round(rate)); $('k-m').textContent = SD.bytes(series * 4096); $('k-d').textContent = SD.bytes(rate * 86400 * 1.4);
      $('o-h').textContent = ': ' + SD.fmt(H); $('o-m').textContent = ': ' + M; $('o-e').textContent = ': ' + E; $('o-s').textContent = ': ' + S + ' s';
      $('msg').textContent = U ? 'An unbounded label (user ids, request ids, full URLs) explodes the series count and memory. Keep such values in logs or traces, and enforce per-tenant series limits.' : 'Every distinct combination of label values is a separate series. Memory scales with active series; disk scales with samples.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  /* ================= Blob storage ================= */
  SD.register('s3-flow', box => SD.stepper(box, {
    title: 'Storing and repairing an object', h: 370,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 80, w: 110, badge: 'above' },
      { id: 'fe', label: 'Front end', sub: 'auth, routing', kind: 'edge', x: 280, y: 80, w: 150, badge: 'above' },
      { id: 'md', label: 'Metadata', sub: 'key → chunk map', kind: 'db', x: 520, y: 80, w: 160, h: 56, badge: 'above' },
      { id: 'pl', label: 'Placement', sub: 'healthy nodes, spread', kind: 'svc', x: 280, y: 230, w: 160 },
      { id: 'sn', label: 'Storage nodes', sub: '9 fragments (6+3)', kind: 'db', x: 560, y: 260, w: 190, h: 56, badge: 'below' },
      { id: 'rp', label: 'Repair service', kind: 'svc', x: 830, y: 260, w: 150, badge: 'below' }
    ],
    edges: [['c', 'fe'], ['fe', 'md'], ['fe', 'pl'], ['fe', 'sn'], ['rp', 'sn'], ['rp', 'md']],
    scenarios: [
      { name: 'PUT an object', intro: 'Data first, then metadata: the object exists only once metadata commits.', steps: [
        { from: 'c', to: 'fe', msg: 'PUT photos/77.jpg (8 MB)', text: 'The front end authenticates (signed request), checks bucket policy, and streams the body.' },
        { from: 'fe', to: 'pl', msg: 'where should 9 fragments go?', text: 'Placement picks nodes in different racks and zones with free space.' },
        { at: 'fe', msg: 'erasure code: 6 data + 3 parity fragments', text: 'The object is split into 6 pieces plus 3 parity pieces. Any 6 of the 9 can rebuild it: 1.5× storage for tolerance of 3 lost fragments.' },
        { from: 'fe', to: 'sn', msg: 'write 9 fragments, checksums', state: { sn: '9 fragments stored' }, text: 'Fragments are written in parallel, each with a checksum. A quorum of durable writes is required before continuing.' },
        { from: 'fe', to: 'md', msg: 'commit key → version, fragment map', state: { md: 'photos/77.jpg v1' }, text: 'The metadata entry is committed last. A crash before this leaves only unreferenced fragments, which garbage collection removes.' },
        { from: 'fe', to: 'c', msg: '200, ETag', res: true, text: 'After this, any read sees the new object (strong read-after-write consistency).' }
      ] },
      { name: 'Disk fails', intro: 'Background repair keeps durability up.', steps: [
        { at: 'sn', msg: 'disk with fragment 4 dies', bad: true, state: { sn: '8 of 9 fragments' }, text: 'Disks fail constantly at this scale.' },
        { from: 'rp', to: 'md', msg: 'find objects with fragments on that disk', text: 'The repair service learns of the failure and lists affected objects.' },
        { from: 'rp', to: 'sn', msg: 'read 6 fragments, rebuild #4 elsewhere', res: true, state: { sn: '9 of 9 fragments' }, text: 'It rebuilds the missing fragment on a new node. Repair speed matters: the faster it runs, the smaller the window where more failures could lose data. Background scrubbing also catches silent corruption by re-checking checksums.' }
      ] }
    ]
  }));

  SD.register('s3-ec', box => {
    const fig = SD.frame(box, 'Replication vs erasure coding', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Scheme</span><select id="s"><option value="rep">Replication (copies)</option><option value="ec" selected>Erasure coding (k + m)</option></select></label>
      <label><span>Copies (replication) or k data fragments<output id="o-k"></output></span><input type="range" id="k" min="1" max="12" value="6"></label>
      <label><span>Parity fragments m (erasure coding)<output id="o-m"></output></span><input type="range" id="m" min="1" max="6" value="3"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="Fragments"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-o">0</b><span>raw storage per byte stored</span></div><div class="kpi"><b id="k-f">0</b><span>failures tolerated</span></div><div class="kpi"><b id="k-r">0</b><span>reads needed to rebuild one lost piece</span></div><div class="kpi"><b id="k-c">0</b><span>disk cost for 100 PB of data</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const ec = $('s').value === 'ec', k = +$('k').value, m = +$('m').value;
      const n = ec ? k + m : k, over = ec ? (k + m) / k : k, tol = ec ? m : k - 1, rb = ec ? k : 1;
      let s = ''; for (let i = 0; i < n; i++) s += `<rect x="${30 + i * 44}" y="20" width="38" height="44" rx="5" fill="${ec ? (i < k ? 'var(--k-db)' : 'var(--k-queue)') : 'var(--k-db)'}"/><text x="${49 + i * 44}" y="47" text-anchor="middle" style="font:600 11px Inter;fill:#fff">${ec ? (i < k ? 'D' + (i + 1) : 'P' + (i - k + 1)) : 'copy'}</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-o').textContent = over.toFixed(2) + '×'; $('k-f').textContent = tol; $('k-r').textContent = rb; $('k-c').textContent = SD.fmt(Math.round(100 * over)) + ' PB';
      $('o-k').textContent = ': ' + k; $('o-m').textContent = ': ' + (ec ? m : '-');
      $('msg').textContent = ec ? `Any ${k} of the ${n} fragments rebuild the object. Far less storage than 3 copies for similar or better durability, at the cost of more network and CPU on writes and repairs, and reads that touch ${k} nodes.` : `${k} full copies. Simple and fast to read and repair, but ${k}× storage. Common for small or hot objects, or as a first tier before erasure coding.`;
    }
    b.addEventListener('input', draw); draw();
  });
}
