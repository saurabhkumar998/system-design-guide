/* Visuals for Module 6: Transactions and resilience. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ---------- Two-phase commit ---------- */
  SD.register('tx-2pc', box => SD.stepper(box, {
    title: 'Two-phase commit', h: 340,
    nodes: [
      { id: 'c', label: 'Coordinator', sub: 'transaction manager', kind: 'svc', x: 130, y: 170, w: 160, badge: 'above' },
      { id: 'a', label: 'Orders DB', kind: 'db', x: 560, y: 70, w: 150, h: 56, badge: 'above' },
      { id: 'b', label: 'Payments DB', kind: 'db', x: 560, y: 270, w: 150, h: 56, badge: 'below' }
    ],
    edges: [['c', 'a'], ['c', 'b']],
    scenarios: [
      { name: 'Commit', intro: 'Phase 1 asks everyone to promise; phase 2 tells everyone the outcome.', steps: [
        { from: 'c', to: 'a', msg: 'PREPARE tx 81', text: 'Phase 1. The coordinator asks each participant whether it can commit.' },
        { at: 'a', msg: 'write to log, lock rows', state: { a: 'prepared, rows locked' }, text: 'The participant does all the work, writes it durably to its log, and holds its locks. Once it votes yes, it must be able to commit even after a crash.' },
        { from: 'a', to: 'c', msg: 'YES', res: true, text: 'It votes yes.' },
        { from: 'c', to: 'b', msg: 'PREPARE tx 81', text: 'Same for the payments database.' },
        { from: 'b', to: 'c', msg: 'YES', res: true, state: { b: 'prepared, rows locked' }, text: 'Both voted yes.' },
        { at: 'c', msg: 'log COMMIT', state: { c: 'decision: commit' }, hot: ['c'], text: 'Phase 2. The coordinator writes the decision to its own log. This is the moment the transaction is committed.' },
        { from: 'c', to: 'a', msg: 'COMMIT', state: { a: 'committed' }, text: 'It tells each participant, which commits and releases its locks.' },
        { from: 'c', to: 'b', msg: 'COMMIT', state: { b: 'committed' }, res: true, text: 'Both are committed: all or nothing across two databases.' }
      ] },
      { name: 'One votes no', intro: 'Any no (or a timeout in phase 1) aborts everyone.', steps: [
        { from: 'c', to: 'a', msg: 'PREPARE', state: { a: 'prepared' }, text: 'Orders prepares and votes yes.' },
        { from: 'c', to: 'b', msg: 'PREPARE', text: 'Payments is asked.' },
        { from: 'b', to: 'c', msg: 'NO (card declined)', bad: true, text: 'Payments cannot commit.' },
        { from: 'c', to: 'a', msg: 'ABORT', state: { a: 'rolled back', c: 'decision: abort' }, text: 'The coordinator logs abort and tells everyone to roll back.' }
      ] },
      { name: 'Coordinator dies', intro: 'The weakness of 2PC: a participant that voted yes cannot decide alone.', steps: [
        { from: 'c', to: 'a', msg: 'PREPARE', state: { a: 'prepared, rows locked' }, text: 'Orders votes yes.' },
        { from: 'c', to: 'b', msg: 'PREPARE', state: { b: 'prepared, rows locked' }, text: 'Payments votes yes.' },
        { at: 'c', msg: 'crash before phase 2', bad: true, state: { c: 'DOWN' }, text: 'The coordinator crashes before sending the decision.' },
        { at: 'a', msg: 'in doubt', bad: true, hot: ['a', 'b'], state: { a: 'in doubt: locks held', b: 'in doubt: locks held' }, text: 'Both participants promised to commit if told to, so neither may abort on its own, and neither knows the decision. They hold their locks, blocking other transactions on those rows, until the coordinator recovers.' },
        { at: 'c', msg: 'recover, read log', state: { c: 'decision from log' }, text: 'When it restarts, the coordinator reads its log and re-sends the decision. Running the coordinator on a consensus-replicated log (as Spanner does) removes this single point of failure.' }
      ] }
    ]
  }));

  /* ---------- Saga ---------- */
  SD.register('tx-saga', box => SD.stepper(box, {
    title: 'Saga with an orchestrator', h: 360,
    nodes: [
      { id: 'o', label: 'Order saga', sub: 'orchestrator', kind: 'svc', x: 130, y: 180, w: 160, badge: 'above' },
      { id: 'ord', label: 'Order service', kind: 'svc', x: 520, y: 50, w: 160, badge: 'above' },
      { id: 'inv', label: 'Inventory', kind: 'svc', x: 700, y: 140, w: 150, badge: 'above' },
      { id: 'pay', label: 'Payment', kind: 'svc', x: 700, y: 240, w: 150, badge: 'below' },
      { id: 'shp', label: 'Shipping', kind: 'svc', x: 520, y: 320, w: 160, badge: 'below' }
    ],
    edges: [['o', 'ord'], ['o', 'inv'], ['o', 'pay'], ['o', 'shp']],
    scenarios: [
      { name: 'Happy path', intro: 'Each step is a local transaction in one service. The orchestrator moves to the next step when each succeeds.', steps: [
        { from: 'o', to: 'ord', msg: 'create order (PENDING)', state: { ord: 'order 9 PENDING' }, text: 'Step 1: the order service creates the order in a pending state, in its own database.' },
        { from: 'o', to: 'inv', msg: 'reserve 2 items', state: { inv: '2 reserved' }, text: 'Step 2: inventory reserves stock.' },
        { from: 'o', to: 'pay', msg: 'charge 500', state: { pay: 'charged 500' }, text: 'Step 3: payment charges the card. This is the last step that can fail for business reasons (the pivot).' },
        { from: 'o', to: 'shp', msg: 'schedule shipment', state: { shp: 'scheduled' }, text: 'Step 4: shipping is scheduled. Steps after the pivot are retried until they succeed.' },
        { from: 'o', to: 'ord', msg: 'mark CONFIRMED', state: { ord: 'order 9 CONFIRMED', o: 'done' }, res: true, text: 'The order is confirmed. At no point were locks held across services.' }
      ] },
      { name: 'Payment fails', intro: 'Undo the completed steps with compensating transactions, in reverse order.', steps: [
        { from: 'o', to: 'ord', msg: 'create order (PENDING)', state: { ord: 'order 9 PENDING' }, text: 'Step 1 succeeds.' },
        { from: 'o', to: 'inv', msg: 'reserve 2 items', state: { inv: '2 reserved' }, text: 'Step 2 succeeds.' },
        { from: 'o', to: 'pay', msg: 'charge 500', bad: true, state: { pay: 'declined' }, text: 'Step 3 fails: the card is declined.' },
        { from: 'o', to: 'inv', msg: 'compensate: release 2', state: { inv: 'released' }, text: 'The orchestrator runs the compensation for step 2: release the reservation. Compensations must be idempotent, because they may be retried.' },
        { from: 'o', to: 'ord', msg: 'compensate: mark CANCELLED', state: { ord: 'order 9 CANCELLED', o: 'compensated' }, text: 'Then the compensation for step 1. The order is not deleted; it is visibly cancelled.' },
        { at: 'o', msg: 'not isolated', bad: true, text: 'Between steps, other users could see the reservation or the pending order. Sagas give atomicity in the end, not isolation. Use semantic locks (the PENDING state) and design screens around it.' }
      ] }
    ]
  }));

  /* ---------- Outbox ---------- */
  SD.register('outbox', box => SD.stepper(box, {
    title: 'The dual write problem and the transactional outbox', h: 330,
    nodes: [
      { id: 's', label: 'Order service', kind: 'svc', x: 110, y: 160, w: 150, badge: 'above' },
      { id: 'db', label: 'Orders DB', sub: 'orders + outbox', kind: 'db', x: 400, y: 70, w: 170, h: 60, badge: 'above' },
      { id: 'r', label: 'Outbox relay / CDC', kind: 'svc', x: 400, y: 260, w: 180 },
      { id: 'k', label: 'Message broker', kind: 'queue', x: 700, y: 160, w: 160, badge: 'above' }
    ],
    edges: [['s', 'db'], ['s', 'k'], ['db', 'r'], ['r', 'k']],
    scenarios: [
      { name: 'Dual write fails', intro: 'Writing to the database and then publishing are two separate operations.', steps: [
        { from: 's', to: 'db', msg: 'INSERT order 9, COMMIT', state: { db: 'order 9 saved' }, text: 'The order is committed.' },
        { at: 's', msg: 'crash', bad: true, text: 'The service crashes (or the broker is unreachable) before publishing.' },
        { at: 'k', msg: 'no OrderPlaced', bad: true, state: { k: 'nothing' }, text: 'The event is never sent. Email, inventory and analytics never hear about order 9. Publishing first has the opposite bug: an event for an order that was never saved.' }
      ] },
      { name: 'With an outbox', intro: 'Write the event into the same database, in the same transaction, and publish it from there.', steps: [
        { from: 's', to: 'db', msg: 'BEGIN, insert order, insert outbox row, COMMIT', state: { db: 'order 9 + outbox row' }, text: 'The order and the event are written atomically: both or neither.' },
        { at: 's', msg: 'crash (harmless)', bad: true, text: 'If the service crashes now, nothing is lost: the event is safely in the outbox table.' },
        { from: 'db', to: 'r', msg: 'poll outbox or read the WAL', text: 'A relay polls unpublished outbox rows, or a change data capture tool (Debezium) reads them from the database log.' },
        { from: 'r', to: 'k', msg: 'publish OrderPlaced', state: { k: 'OrderPlaced 9' }, text: 'It publishes the event and retries until the broker accepts it.' },
        { from: 'r', to: 'db', msg: 'mark sent', state: { db: 'outbox row sent' }, res: true, text: 'It marks the row sent. A crash between publish and mark means a re-publish, so delivery is at least once and consumers deduplicate by event id.' }
      ] }
    ]
  }));

  /* ---------- Strangler fig ---------- */
  SD.register('strangler', box => {
    const n = (id, label, kind, x, y, o = {}) => ({ id, label, kind, x, y, w: 150, ...o });
    const U = n('u', 'Clients', 'client', 90, 180, { w: 110 });
    return SD.stages(box, {
      title: 'Strangler fig migration', h: 340,
      stages: [
        { name: '1. Monolith', nodes: [U, n('m', 'Monolith', 'svc', 420, 180, { sub: 'users, orders, billing', w: 200 }), n('d', 'Shared DB', 'db', 700, 180, { h: 60 })], edges: [['u', 'm'], ['m', 'd']],
          text: '<p>Everything lives in one deployable with one database. Changing anything means redeploying everything.</p>' },
        { name: '2. Add a facade', nodes: [U, n('f', 'Routing facade', 'edge', 290, 180, { sub: 'proxy / gateway' }), n('m', 'Monolith', 'svc', 520, 180, { w: 170 }), n('d', 'Shared DB', 'db', 740, 180, { h: 60 })], edges: [['u', 'f'], ['f', 'm'], ['m', 'd']],
          text: '<p>Put a proxy in front that, for now, sends everything to the monolith. Clients only ever talk to the facade, so routes can move without them noticing.</p>' },
        { name: '3. Move one slice', nodes: [U, n('f', 'Routing facade', 'edge', 290, 180), n('m', 'Monolith', 'svc', 520, 110, { w: 170 }), n('d', 'Shared DB', 'db', 740, 110, { h: 60 }), n('o', 'Orders service', 'svc', 520, 270, { w: 170 }), n('od', 'Orders DB', 'db', 740, 270, { h: 60 })], edges: [['u', 'f'], ['f', 'm'], ['f', 'o'], ['m', 'd'], ['o', 'od']],
          text: '<p>Build the orders service, sync its data (backfill plus change data capture), and route <code>/orders</code> to it, first for a small percentage of traffic, comparing results. Roll back by flipping the route.</p>' },
        { name: '4. Retire the monolith', nodes: [U, n('f', 'API gateway', 'edge', 290, 180), n('us', 'Users service', 'svc', 520, 70, { w: 170 }), n('o', 'Orders service', 'svc', 520, 180, { w: 170 }), n('b', 'Billing service', 'svc', 520, 290, { w: 170 }), n('d1', 'Users DB', 'db', 740, 70, { h: 50 }), n('d2', 'Orders DB', 'db', 740, 180, { h: 50 }), n('d3', 'Billing DB', 'db', 740, 290, { h: 50 })], edges: [['u', 'f'], ['f', 'us'], ['f', 'o'], ['f', 'b'], ['us', 'd1'], ['o', 'd2'], ['b', 'd3']],
          text: '<p>Slice by slice, every route moves. When the monolith gets no traffic, it is switched off. No big-bang rewrite, and the system was in production the whole time.</p>' }
      ]
    });
  });

  /* ---------- Circuit breaker simulator ---------- */
  SD.register('breaker-sim', box => {
    const fig = SD.frame(box, 'Circuit breaker simulator', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Dependency failure rate<output id="o-f"></output></span><input type="range" id="f" min="0" max="100" value="0"></label>
        <label><span>Failure threshold to open<output id="o-th"></output></span><input type="range" id="th" min="10" max="90" step="5" value="50"></label>
        <label><span>Open for<output id="o-cd"></output></span><input type="range" id="cd" min="1" max="10" value="4"></label>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px 28px;margin-bottom:10px"><label class="chk"><input type="checkbox" id="on" checked> Circuit breaker enabled</label><button class="vbtn danger" id="outage">Dependency outage</button><button class="vbtn" id="heal">Dependency recovers</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 170" role="img" aria-label="Breaker states closed, open and half-open"></svg></div>
      <canvas class="spark" aria-label="Calls sent to the dependency and threads busy waiting"></canvas>
      <div class="kpis"><div class="kpi"><b id="k-st">closed</b><span>breaker state</span></div><div class="kpi"><b id="k-sent">0</b><span>calls reaching the dependency per second</span></div><div class="kpi hot"><b id="k-busy">0</b><span>threads stuck waiting (of 200)</span></div><div class="kpi"><b id="k-lat">0</b><span>caller response time</span></div></div>
      <p class="note">Failing calls hang until a 2-second timeout. Without a breaker, every request waits for that timeout, threads run out and the caller fails too. With a breaker, after enough failures the caller fails fast (or serves a fallback) and only sends a few trial calls while half-open. Red line: calls sent; blue line: threads busy.</p>`;
    const $ = id => b.querySelector('#' + id);
    let st = 'closed', win = [], openUntil = 0, t = 0, busy = 0, hs = [], hb = [], trials = 0, timer;
    const RATE = 100;
    function drawStates() {
      const box = (x, name, s, col) => `<rect x="${x}" y="40" width="190" height="70" rx="10" fill="${st === s ? col : 'none'}" stroke="${col}" stroke-width="3"/><text x="${x + 95}" y="72" text-anchor="middle" style="font:600 16px Inter;fill:${st === s ? '#fff' : 'var(--ink)'}">${name}</text><text x="${x + 95}" y="94" text-anchor="middle" style="font:12px Inter;fill:${st === s ? '#fff' : 'var(--mute)'}">${s === 'closed' ? 'calls pass through' : s === 'open' ? 'fail fast, no calls' : 'a few trial calls'}</text>`;
      b.querySelector('svg').innerHTML = box(20, 'Closed', 'closed', '#0f8b8d') + box(315, 'Open', 'open', '#e8251a') + box(610, 'Half-open', 'half', '#d9480f') +
        `<path d="M210 60 L315 60" class="ln"/><text x="262" y="52" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">failures ≥ ${$('th').value}%</text>` +
        `<path d="M505 60 L610 60" class="ln"/><text x="557" y="52" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">after ${$('cd').value} s</text>` +
        `<path d="M610 95 L505 95" class="ln"/><text x="557" y="125" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">trial fails</text>` +
        `<path d="M705 110 Q705 160 400 160 Q115 160 115 110" class="ln" fill="none"/><text x="410" y="152" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">trials succeed → close</text>`;
    }
    function tick() {
      t++;
      const fr = +$('f').value / 100, on = $('on').checked;
      let sent = 0, fails = 0;
      if (!on) st = 'closed';
      if (st === 'open' && t >= openUntil) { st = 'half'; trials = 0; }
      const n = RATE / 10;
      for (let i = 0; i < n; i++) {
        if (st === 'open') continue;
        if (st === 'half' && trials >= 3) continue;
        sent++; if (st === 'half') trials++;
        const fail = Math.random() < fr;
        if (fail) fails++;
        win.push(fail ? 1 : 0);
      }
      if (win.length > 50) win = win.slice(-50);
      // failing calls hold a thread for the 2 s timeout (20 ticks); successes for 0.05 s
      busy = Math.max(0, busy * (1 - 1 / 20) + fails * 1 + (sent - fails) * 0.05);
      busy = Math.min(200, busy);
      const rate = win.length ? win.reduce((a, x) => a + x, 0) / win.length : 0;
      if (on && st === 'closed' && win.length >= 20 && rate * 100 >= +$('th').value) { st = 'open'; openUntil = t + +$('cd').value * 10; win = []; }
      if (st === 'half' && trials >= 3) {
        if (fails > 0) { st = 'open'; openUntil = t + +$('cd').value * 10; }
        else { st = 'closed'; win = []; }
      }
      hs.push(sent * 10); hb.push(busy); if (hs.length > 300) { hs.shift(); hb.shift(); }
      $('k-st').textContent = st === 'half' ? 'half-open' : st;
      $('k-sent').textContent = sent * 10;
      $('k-busy').textContent = Math.round(busy);
      $('k-lat').textContent = busy >= 199 ? 'timeouts' : st === 'open' ? '1 ms (fallback)' : Math.round(50 + fr * 1950) + ' ms avg';
      SD.spark(fig.querySelector('canvas'), [{ values: hs, color: '#e8251a' }, { values: hb, color: '#2f6fde' }], { max: 200, len: 300, top: '200' });
      drawStates();
    }
    function labels() { $('o-f').textContent = ': ' + $('f').value + '%'; $('o-th').textContent = ': ' + $('th').value + '%'; $('o-cd').textContent = ': ' + $('cd').value + ' s'; }
    b.addEventListener('input', labels);
    $('outage').onclick = () => { $('f').value = 100; labels(); };
    $('heal').onclick = () => { $('f').value = 0; labels(); };
    labels(); drawStates();
    timer = setInterval(tick, 100);
    autostop(fig, () => clearInterval(timer));
  });

  /* ---------- Retry amplification ---------- */
  SD.register('retry-storm', box => {
    const fig = SD.frame(box, 'Retry amplification', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Layers that retry<output id="o-l"></output></span><input type="range" id="l" min="1" max="5" value="3"></label>
        <label><span>Retries per layer<output id="o-r"></output></span><input type="range" id="r" min="0" max="5" value="3"></label>
      </div>
      <label class="chk" style="margin-bottom:8px"><input type="checkbox" id="edge"> Retry only at the edge (one layer)</label>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Attempts at each layer"></svg></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const L = +$('l').value, r = +$('r').value, edge = $('edge').checked;
      let s = '', total = 1;
      for (let i = 0; i <= L; i++) {
        const v = i === 0 ? 1 : edge ? (r + 1) : Math.pow(r + 1, i);
        total = v;
        const x = 30 + i * (760 / (L + 1)), w = 760 / (L + 1) - 20, hgt = Math.max(4, Math.log10(v + 1) / Math.log10(Math.pow(6, 5) + 1) * 150);
        s += `<rect x="${x}" y="${190 - hgt}" width="${w}" height="${hgt}" rx="5" fill="${v > 10 ? '#e8251a' : 'var(--k-svc)'}"/><text x="${x + w / 2}" y="${182 - hgt}" text-anchor="middle" style="font:600 14px Inter;fill:var(--ink)">${SD.fmt(v)}×</text><text x="${x + w / 2}" y="212" text-anchor="middle" style="font:12px Inter;fill:var(--mute)">${i === 0 ? 'user request' : i === L ? 'database' : 'service ' + i}</text>`;
      }
      b.querySelector('svg').innerHTML = s;
      $('o-l').textContent = ': ' + L; $('o-r').textContent = ': ' + r;
      $('msg').innerHTML = edge ? `Only the outermost layer retries, so the database sees at most <b>${r + 1}</b> attempts per user request. Inner layers fail fast and pass the error up.` : `When the database is failing, one user request becomes <b>${SD.fmt(total)}</b> database attempts: (${r} + 1)<sup>${L}</sup>. The retries arrive exactly when it is least able to cope. Retry at one layer, use backoff with jitter, and cap retries with a budget.`;
    }
    b.addEventListener('input', draw); draw();
  });

  /* ---------- Load shedding simulator ---------- */
  SD.register('shed-sim', box => {
    const fig = SD.frame(box, 'Overload: queue everything vs shed load', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Offered load<output id="o-a"></output></span><input type="range" id="a" min="200" max="3000" step="100" value="800"></label>
        <label>Server policy<select id="m"><option value="none">Unbounded queue</option><option value="bound">Bounded queue, reject when full</option><option value="smart">Bounded queue, drop expired, critical first</option></select></label>
      </div>
      <canvas class="spark" aria-label="Goodput and latency over time"></canvas>
      <div class="kpis"><div class="kpi"><b id="k-good">0</b><span>useful responses per second (goodput)</span></div><div class="kpi"><b id="k-lat">0</b><span>latency of those responses</span></div><div class="kpi hot"><b id="k-waste">0</b><span>work wasted on timed-out requests per second</span></div><div class="kpi"><b id="k-rej">0</b><span>rejected fast (429 or 503) per second</span></div></div>
      <p class="note">The server can process 1,000 requests per second; clients give up after 1 second. Push offered load above 1,000. With an unbounded queue, latency climbs until every response is too late and goodput collapses to zero, although the server is 100% busy. Shedding keeps goodput near capacity. Red line: goodput; blue line: latency (0 to 3 s).</p>`;
    const $ = id => b.querySelector('#' + id);
    const CAP = 100, TO = 10;
    let q = [], t = 0, hg = [], hl = [], timer;
    function tick() {
      t++;
      const arr = +$('a').value / 10, mode = $('m').value;
      let rej = 0, good = 0, waste = 0, lat = [];
      const crit = Math.round(arr * 0.2);
      const add = (n, c) => { if (n > 0) q.push({ t, n, c }); };
      add(crit, true); add(arr - crit, false);
      if (mode !== 'none') {
        const lim = CAP * 3; let tot = q.reduce((a, x) => a + x.n, 0);
        if (mode === 'smart') { q.sort((x, y) => (y.c - x.c) || (x.t - y.t)); }
        while (tot > lim) { const last = q[q.length - 1]; const d = Math.min(last.n, tot - lim); last.n -= d; tot -= d; rej += d; if (!last.n) q.pop(); }
      }
      let cap = CAP;
      while (cap > 0 && q.length) {
        const h = q[0];
        if (mode === 'smart' && t - h.t >= TO) { q.shift(); continue; }
        const d = Math.min(cap, h.n); h.n -= d; cap -= d;
        if (t - h.t < TO) { good += d; lat.push(t - h.t); } else waste += d;
        if (!h.n) q.shift();
      }
      const waitLat = q.length ? (t - q[0].t) * 100 : 0;
      hg.push(good * 10); hl.push(Math.min(3000, waitLat)); if (hg.length > 300) { hg.shift(); hl.shift(); }
      $('k-good').textContent = SD.fmt(good * 10);
      $('k-lat').textContent = lat.length ? Math.round(Math.max(...lat) * 100 + 5) + ' ms' : '—';
      $('k-waste').textContent = SD.fmt(waste * 10);
      $('k-rej').textContent = SD.fmt(rej * 10);
      $('o-a').textContent = ': ' + SD.fmt(+$('a').value) + ' req/s';
      SD.spark(fig.querySelector('canvas'), [{ values: hg, color: '#e8251a' }, { values: hl.map(v => v / 3), color: '#2f6fde' }], { max: 1100, len: 300, top: '1,000 req/s · 3 s' });
    }
    $('m').onchange = () => { q = []; };
    timer = setInterval(tick, 100);
    autostop(fig, () => clearInterval(timer));
  });
}
