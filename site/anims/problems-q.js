/* Visuals for Arch 75 problems: digital wallet, subscription billing, maps and navigation, real-time ad bidding. */
{
  /* ================= Digital wallet ================= */
  SD.register('dw-race', box => {
    const fig = SD.frame(box, 'Two payments race on one wallet', 'Step-through');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How the debit is written</span><select id="m"><option value="naive">Read balance, check, then write</option><option value="lock">SELECT … FOR UPDATE, then write</option><option value="cond">One conditional UPDATE</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="next">Next step</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Two transactions"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-b"><b id="k-b">₹500</b><span>wallet balance</span></div><div class="kpi"><b id="k-p">0</b><span>payments accepted (₹400 each)</span></div></div>
      <p class="note" id="msg">Asha has ₹500. Two ₹400 payments arrive at the same moment from two devices.</p>`;
    const $ = id => b.querySelector('#' + id);
    const P = {
      naive: [[1, 'SELECT balance → 500'], [2, 'SELECT balance → 500'], [1, '500 ≥ 400 ✓ UPDATE balance = 100'], [2, '500 ≥ 400 ✓ UPDATE balance = 100'], [0, 'Both committed. Balance 100, but ₹800 was spent from ₹500.']],
      lock: [[1, 'SELECT … FOR UPDATE → 500 (row locked)'], [2, 'SELECT … FOR UPDATE → waits for lock'], [1, 'UPDATE balance = 100, COMMIT (lock released)'], [2, '→ reads 100. 100 < 400 ✗ ROLLBACK'], [0, 'One payment succeeds, the other is declined. Correct.']],
      cond: [[1, 'UPDATE … SET balance = balance − 400 WHERE id = A AND balance ≥ 400 → 1 row'], [2, 'same UPDATE → waits on row, then re-checks: 100 ≥ 400? → 0 rows'], [1, 'INSERT ledger lines, COMMIT'], [2, '0 rows updated → decline, ROLLBACK'], [0, 'One round trip, no separate read. The database re-checks the condition on the latest row version.']]
    };
    let k = 0;
    function draw() {
      const m = $('m').value, steps = P[m].slice(0, k); let s = `<text x="200" y="20" text-anchor="middle" style="font:600 13px Inter;fill:var(--k-db)">Payment 1 (phone)</text><text x="620" y="20" text-anchor="middle" style="font:600 13px Inter;fill:var(--k-queue)">Payment 2 (laptop)</text><line x1="410" x2="410" y1="30" y2="220" stroke="var(--line)"/>`;
      steps.forEach(([who, t], i) => { const y = 40 + i * 38; if (who === 0) s += `<rect x="20" y="${y}" width="780" height="30" rx="6" fill="${m === 'naive' ? 'var(--red)' : 'var(--k-cache)'}"/><text x="410" y="${y + 20}" text-anchor="middle" style="font:600 12px Inter;fill:#fff">${t}</text>`;
        else { const x = who === 1 ? 20 : 420; s += `<rect x="${x}" y="${y}" width="380" height="30" rx="6" fill="var(--panel2)" stroke="${who === 1 ? 'var(--k-db)' : 'var(--k-queue)'}"/><text x="${x + 10}" y="${y + 20}" style="font:11px Inter;fill:var(--ink)">${t}</text>`; } });
      b.querySelector('svg').innerHTML = s;
      const done = k >= 5; $('k-b').textContent = done || k >= 3 ? '₹100' : '₹500'; $('k-p').textContent = done ? (m === 'naive' ? '2 (₹800!)' : '1') : (k >= 3 ? '1' : '0');
      $('kk-b').classList.toggle('hot', done && m === 'naive');
    }
    $('next').onclick = () => { if (k < 5) k++; draw(); }; $('reset').onclick = () => { k = 0; draw(); }; $('m').onchange = () => { k = 0; draw(); }; draw();
  });

  SD.register('dw-flow', box => SD.stepper(box, {
    title: 'Top-up and pay a friend', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'Wallet app', kind: 'client', x: 80, y: 180, w: 120 },
      { id: 'api', label: 'Wallet API', sub: 'limits, KYC, idempotency', kind: 'svc', x: 300, y: 80, w: 190, badge: 'above' },
      { id: 'pg', label: 'Payment gateway', sub: 'UPI / cards', kind: 'edge', x: 560, y: 80, w: 170, badge: 'above' },
      { id: 'led', label: 'Ledger', sub: 'double entry', kind: 'db', x: 300, y: 290, w: 150, badge: 'below' },
      { id: 'risk', label: 'Risk checks', kind: 'svc', x: 560, y: 290, w: 140, badge: 'below' },
      { id: 'n', label: 'Notifications', kind: 'queue', x: 780, y: 190, w: 150 }
    ],
    edges: [['app', 'api'], ['api', 'pg'], ['api', 'led'], ['api', 'risk'], ['led', 'n'], ['pg', 'api']],
    scenarios: [
      { name: 'Top-up', intro: 'Money enters only when the bank confirms.', steps: [
        { from: 'app', to: 'api', msg: 'top up ₹2,000 via UPI (key t-81)', text: 'The API checks KYC level limits (how much a wallet may hold or receive per month) and creates a pending top-up.' },
        { from: 'api', to: 'pg', msg: 'collect request ₹2,000', text: 'The user approves in their bank app. Nothing is credited yet.' },
        { from: 'pg', to: 'api', msg: 'webhook: success (signed)', text: 'The gateway calls back. The webhook is verified, and de-duplicated by the gateway\'s transaction id, because webhooks are retried.' },
        { from: 'api', to: 'led', msg: 'Bank settlement −2,000 · Asha +2,000', state: { led: 'top-up posted' }, text: 'A balanced journal entry credits the wallet. If the webhook never arrives, a status poll and the daily settlement file reconcile it.' },
        { from: 'led', to: 'n', msg: 'credited ₹2,000', res: true, text: 'Events after commit drive notifications and the transaction history.' }
      ] },
      { name: 'Pay a friend', intro: 'Inside the wallet, a transfer is one database transaction.', steps: [
        { from: 'app', to: 'api', msg: 'send ₹400 to Ben (key p-17)', text: 'The idempotency key makes double taps and retries safe.' },
        { from: 'api', to: 'risk', msg: 'velocity, new payee, device', text: 'Risk checks run first: unusual amounts or new devices may need a PIN or be blocked.' },
        { from: 'api', to: 'led', msg: 'conditional debit Asha, credit Ben', state: { led: 'Asha −400 · Ben +400' }, text: 'Debit with a condition (balance ≥ 400), credit, insert ledger lines, all in one transaction. Wallets on different shards use a saga through a transit account.' },
        { from: 'led', to: 'n', msg: 'notify both', res: true, text: 'Both users see the transfer instantly; the money never left the platform\'s bank account.' }
      ] }
    ]
  }));

  /* ================= Subscription billing ================= */
  SD.register('sb-prorate', box => {
    const fig = SD.frame(box, 'Upgrading mid-cycle: proration', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Current plan per month<output id="o-a"></output></span><input type="range" id="a" min="0" max="5000" step="100" value="500"></label>
      <label><span>New plan per month<output id="o-n"></output></span><input type="range" id="n" min="0" max="5000" step="100" value="1500"></label>
      <label><span>Day of change in a 30-day cycle<output id="o-d"></output></span><input type="range" id="d" min="1" max="29" value="12"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 110" role="img" aria-label="Billing period"></svg></div>
      <ol class="feed" id="inv" style="align-content:start"></ol>
      <p class="note">Simple daily proration. Real systems also handle tax per line, currency rounding, and whether to charge now or add to the next invoice. Downgrades usually take effect at the end of the period instead.</p>`;
    const $ = id => b.querySelector('#' + id);
    const r = v => '₹' + Math.round(v).toLocaleString('en-IN');
    function draw() {
      const A = +$('a').value, N = +$('n').value, D = +$('d').value, left = (30 - D) / 30;
      const credit = A * left, charge = N * left, net = charge - credit, x = 20 + D / 30 * 780;
      $('o-a').textContent = ': ' + r(A); $('o-n').textContent = ': ' + r(N); $('o-d').textContent = ': ' + D;
      b.querySelector('svg').innerHTML = `<rect x="20" y="25" width="${x - 20}" height="34" fill="var(--k-edge)"/><rect x="${x}" y="25" width="${800 - x}" height="34" fill="var(--k-db)"/>
        <text x="28" y="47" style="font:600 12px Inter;fill:#fff">Old plan, days 1 to ${D}</text><text x="${x + 8}" y="47" style="font:600 12px Inter;fill:#fff">New plan, days ${D + 1} to 30</text>
        <text x="20" y="85" style="font:11px Inter;fill:var(--mute)">Paid ${r(A)} on day 1</text><text x="800" y="85" text-anchor="end" style="font:11px Inter;fill:var(--mute)">Renews at ${r(N)} on day 31</text>`;
      $('inv').innerHTML = `<li>Credit: unused ${30 - D} days of old plan  −${r(credit)}</li><li>Charge: ${30 - D} days of new plan  +${r(charge)}</li><li class="${net > 0 ? 'new' : ''}"><b>${net >= 0 ? 'Due now: ' + r(net) : 'Credit carried to next invoice: ' + r(-net)}</b></li>`;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('sb-flow', box => SD.stepper(box, {
    title: 'A renewal, a failed card, and dunning', h: 380, w: 880,
    nodes: [
      { id: 'sch', label: 'Billing scheduler', sub: 'due subscriptions', kind: 'svc', x: 100, y: 90, w: 170, badge: 'above' },
      { id: 'inv', label: 'Invoicing', sub: 'lines, tax, credits', kind: 'svc', x: 350, y: 90, w: 170, badge: 'above' },
      { id: 'pay', label: 'Payments', kind: 'edge', x: 600, y: 90, w: 130, badge: 'above' },
      { id: 'dun', label: 'Dunning', sub: 'retries, emails', kind: 'queue', x: 600, y: 290, w: 150, badge: 'below' },
      { id: 'ent', label: 'Entitlements', sub: 'what the user may use', kind: 'cache', x: 350, y: 290, w: 190, badge: 'below' },
      { id: 'cust', label: 'Customer', kind: 'client', x: 820, y: 190, w: 120 }
    ],
    edges: [['sch', 'inv'], ['inv', 'pay'], ['pay', 'dun'], ['dun', 'pay'], ['inv', 'ent'], ['dun', 'ent'], ['dun', 'cust']],
    scenarios: [
      { name: 'Renewal fails, then recovers', intro: 'Most failed payments are recoverable.', steps: [
        { from: 'sch', to: 'inv', msg: 'subscription 7781 due 1 Jan', text: 'A scheduler finds subscriptions whose period ends (indexed by next_billing_at), in batches, spread through the day.' },
        { from: 'inv', to: 'pay', msg: 'invoice INV-0091 ₹1,500 (key = invoice id)', text: 'The invoice is finalised (immutable once issued) and charged with the invoice id as idempotency key.' },
        { from: 'pay', to: 'dun', msg: 'declined: insufficient funds', bad: true, text: 'Soft decline. The subscription moves to PAST_DUE but access continues during a grace period.' },
        { from: 'dun', to: 'cust', msg: 'email: update your card', text: 'Dunning sends reminders and retries on a smart schedule (after payday, different time of day).' },
        { from: 'dun', to: 'pay', msg: 'retry on day 3', text: 'Retries reuse the same invoice; a successful retry never creates a second charge.' },
        { from: 'pay', to: 'ent', msg: 'paid → ACTIVE', res: true, state: { ent: 'active until 31 Jan' }, text: 'Entitlements update; if all retries fail, the subscription is cancelled or paused and access ends at a defined date.' }
      ] }
    ]
  }));

  /* ================= Maps and navigation ================= */
  SD.register('mn-search', box => {
    const fig = SD.frame(box, 'Dijkstra vs A*: how much of the map each one explores', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Algorithm</span><select id="a"><option value="dij">Dijkstra (expand nearest first)</option><option value="astar" selected>A* (nearest + straight-line guess)</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Find route</button><button class="vbtn" id="new">New map</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 300" role="img" aria-label="Grid map"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-e">0</b><span>intersections explored</span></div><div class="kpi"><b id="k-l">0</b><span>route length</span></div></div>
      <p class="note" id="msg">Grey cells are blocked (river, buildings). Both find the same shortest route; A* explores fewer cells because it prefers cells that head towards the destination. Real routers add precomputed shortcuts (contraction hierarchies) to explore only hundreds of nodes on a continent-sized graph.</p>`;
    const $ = id => b.querySelector('#' + id);
    const W = 41, H = 15, C = 20; let wall, timer;
    const S = [1, 7], T = [39, 7];
    function gen() { wall = Array.from({ length: H }, (_, y) => Array.from({ length: W }, (_, x) => (Math.random() < 0.22 && !(x === S[0] && y === S[1]) && !(x === T[0] && y === T[1])))); for (let y = 2; y < H - 2; y++) wall[y][20] = y !== 3 && y !== 12; draw([], []); }
    function draw(seen, path) {
      let s = '';
      for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) s += `<rect x="${x * C}" y="${y * C}" width="${C - 1}" height="${C - 1}" fill="${wall[y][x] ? 'var(--k-edge)' : 'var(--panel2)'}"/>`;
      seen.forEach(([x, y]) => { s += `<rect x="${x * C}" y="${y * C}" width="${C - 1}" height="${C - 1}" fill="var(--k-cache)" opacity=".45"/>`; });
      path.forEach(([x, y]) => { s += `<rect x="${x * C + 4}" y="${y * C + 4}" width="${C - 9}" height="${C - 9}" rx="3" fill="var(--k-db)"/>`; });
      s += `<circle cx="${S[0] * C + 10}" cy="${S[1] * C + 10}" r="8" fill="var(--k-queue)"/><circle cx="${T[0] * C + 10}" cy="${T[1] * C + 10}" r="8" fill="var(--red)"/>`;
      b.querySelector('svg').innerHTML = s;
    }
    function run() {
      clearInterval(timer);
      const astar = $('a').value === 'astar', key = (x, y) => y * W + x, dist = new Map([[key(...S), 0]]), prev = new Map(), open = [[0, S[0], S[1]]], done = new Set(), seen = [];
      const h = (x, y) => astar ? Math.abs(x - T[0]) + Math.abs(y - T[1]) : 0;
      while (open.length) {
        open.sort((a, c) => a[0] - c[0]); const [, x, y] = open.shift(), k = key(x, y);
        if (done.has(k)) continue; done.add(k); seen.push([x, y]);
        if (x === T[0] && y === T[1]) break;
        [[1, 0], [-1, 0], [0, 1], [0, -1]].forEach(([dx, dy]) => { const nx = x + dx, ny = y + dy; if (nx < 0 || ny < 0 || nx >= W || ny >= H || wall[ny][nx]) return; const nd = dist.get(k) + 1, nk = key(nx, ny); if (nd < (dist.has(nk) ? dist.get(nk) : Infinity)) { dist.set(nk, nd); prev.set(nk, k); open.push([nd + h(nx, ny), nx, ny]); } });
      }
      const path = []; let c = key(...T); if (prev.has(c)) { while (c !== undefined) { path.unshift([c % W, Math.floor(c / W)]); c = prev.get(c); } }
      let i = 0; timer = setInterval(() => { i = Math.min(seen.length, i + 8); draw(seen.slice(0, i), i >= seen.length ? path : []); $('k-e').textContent = i; if (i >= seen.length) { clearInterval(timer); $('k-l').textContent = path.length ? path.length - 1 + ' blocks' : 'no route'; } }, 30);
    }
    $('go').onclick = run; $('new').onclick = () => { clearInterval(timer); gen(); $('k-e').textContent = 0; $('k-l').textContent = 0; };
    const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { clearInterval(timer); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true });
    gen();
  });

  SD.register('mn-flow', box => SD.stepper(box, {
    title: 'Route request and live traffic', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'Phone', sub: 'map tiles cached', kind: 'client', x: 80, y: 180, w: 130 },
      { id: 'rt', label: 'Routing service', sub: 'graph in memory', kind: 'svc', x: 320, y: 80, w: 170, badge: 'above' },
      { id: 'tr', label: 'Traffic service', sub: 'speed per road segment', kind: 'cache', x: 590, y: 80, w: 200, badge: 'above' },
      { id: 'eta', label: 'ETA model', kind: 'svc', x: 320, y: 290, w: 130, badge: 'below' },
      { id: 'gps', label: 'GPS probe stream', kind: 'queue', x: 590, y: 290, w: 170, badge: 'below' },
      { id: 'tiles', label: 'Tile CDN', kind: 'edge', x: 820, y: 190, w: 120 }
    ],
    edges: [['app', 'rt'], ['rt', 'tr'], ['rt', 'eta'], ['app', 'gps'], ['gps', 'tr'], ['app', 'tiles']],
    scenarios: [
      { name: 'Get directions', intro: 'Shortest path on a road graph, weighted by live travel time.', steps: [
        { from: 'app', to: 'tiles', msg: 'vector tiles for the visible area', text: 'The map itself is vector tiles from a CDN, cached on the phone. Routing is a separate service.' },
        { from: 'app', to: 'rt', msg: 'route from home to office, car, now', text: 'Start and end are snapped to the nearest road segments.' },
        { from: 'rt', to: 'tr', msg: 'current speeds for candidate roads', text: 'Edge weights are travel times: free-flow speeds updated with live traffic.' },
        { at: 'rt', msg: 'bidirectional search on contraction hierarchy', state: { rt: '3 alternatives' }, text: 'Precomputed shortcuts let the search visit a few thousand nodes instead of millions; customisable weights allow live traffic without redoing all preprocessing.' },
        { from: 'rt', to: 'eta', msg: 'refine ETA (time of day, turns, lights)', text: 'An ML model corrects the raw path time using history, which is usually more accurate than summing segment times.' },
        { from: 'rt', to: 'app', msg: 'route + ETA 27 min + turn list', res: true, text: 'The phone navigates locally; it re-requests a route only if the driver leaves it or traffic changes a lot.' }
      ] },
      { name: 'Traffic from phones', intro: 'Every navigating phone is a traffic sensor.', steps: [
        { from: 'app', to: 'gps', msg: 'GPS points every few seconds (anonymised)', text: 'Points are batched and stripped of identity.' },
        { at: 'gps', msg: 'map-match points to road segments', text: 'A stream job snaps noisy points to the most likely roads (map matching) and computes speeds per segment.' },
        { from: 'gps', to: 'tr', msg: 'segment 88412: 12 km/h (usually 45)', res: true, state: { tr: 'jam detected' }, text: 'Speeds update the traffic layer within a minute; routes for drivers heading that way are recomputed.' }
      ] }
    ]
  }));

  /* ================= Real-time ad bidding ================= */
  SD.register('rtb-timeout', box => {
    const fig = SD.frame(box, 'Every bidder races a deadline', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Exchange timeout for bids<output id="o-t"></output></span><input type="range" id="t" min="20" max="300" step="10" value="100"></label>
      <label><span>Bidders asked<output id="o-n"></output></span><input type="range" id="n" min="1" max="40" value="12"></label>
      <label><span>Bidder median response<output id="o-m"></output></span><input type="range" id="m" min="10" max="150" step="5" value="45"></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="110" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi"><b id="k-r">0</b><span>bids that arrive in time</span></div><div class="kpi"><b id="k-p">0</b><span>expected winning price (relative)</span></div><div class="kpi" id="kk-l"><b id="k-l">0</b><span>extra page delay for the user</span></div></div>
      <p class="note">Histogram of bidder response times (log-normal). Bids after the timeout (red line) are thrown away. A longer timeout collects more bids and higher prices, but the ad slot loads later and the page feels slower.</p>`;
    const $ = id => b.querySelector('#' + id);
    const samples = Array.from({ length: 4000 }, () => { let u = 0, v = 0; while (!u) u = Math.random(); while (!v) v = Math.random(); return Math.exp(Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v) * 0.5); });
    function draw() {
      const T = +$('t').value, N = +$('n').value, M = +$('m').value, lat = samples.map(z => z * M);
      const inTime = lat.filter(x => x <= T).length / lat.length, k = N * inTime;
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const bins = new Array(60).fill(0); lat.forEach(v => bins[Math.min(59, Math.floor(v / 5))]++); const mx = Math.max(...bins);
      bins.forEach((v, i) => { const h = v / mx * 85; x.fillStyle = i * 5 > T ? '#e8251a' : '#2f5fd0'; x.fillRect(10 + i * 12.8, 95 - h, 10, h); });
      x.strokeStyle = '#e8251a'; x.lineWidth = 2; x.beginPath(); x.moveTo(10 + T / 5 * 12.8, 0); x.lineTo(10 + T / 5 * 12.8, 100); x.stroke();
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('0 ms', 10, 108); x.fillText('300 ms', 730, 108);
      const price = k < 1 ? k * 0.5 : k < 2 ? 0.5 + (k - 1) * 0.3 : 1 - 1 / (k + 1) * 0.6;
      $('k-r').textContent = Math.round(inTime * 100) + '% (' + k.toFixed(1) + ' of ' + N + ')'; $('k-p').textContent = price.toFixed(2); $('k-l').textContent = Math.round(Math.min(T, lat.slice().sort((a, c) => a - c)[Math.floor(lat.length * 0.99)])) + ' ms';
      $('kk-l').classList.toggle('hot', T > 150);
      $('o-t').textContent = ': ' + T + ' ms'; $('o-n').textContent = ': ' + N; $('o-m').textContent = ': ' + M + ' ms';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('rtb-flow', box => SD.stepper(box, {
    title: 'One ad impression, auctioned in about 100 ms', h: 380, w: 880,
    nodes: [
      { id: 'pg', label: 'Web page', sub: 'ad slot', kind: 'client', x: 80, y: 180, w: 120 },
      { id: 'ex', label: 'Ad exchange', sub: 'runs the auction', kind: 'edge', x: 300, y: 180, w: 160 },
      { id: 'd1', label: 'DSP A (our bidder)', kind: 'svc', x: 560, y: 70, w: 190, badge: 'above' },
      { id: 'd2', label: 'DSP B', kind: 'svc', x: 560, y: 300, w: 120, badge: 'below' },
      { id: 'kv', label: 'User + budget store', sub: 'in-memory KV', kind: 'cache', x: 800, y: 180, w: 170 }
    ],
    edges: [['pg', 'ex'], ['ex', 'd1'], ['ex', 'd2'], ['d1', 'kv']],
    scenarios: [
      { name: 'Auction', intro: 'The whole auction fits inside the page load.', steps: [
        { from: 'pg', to: 'ex', msg: 'ad request: slot 300x250, page, device, user id', text: 'The page\'s ad tag (or the publisher\'s server) asks the exchange for an ad.' },
        { from: 'ex', to: 'd1', msg: 'bid request (OpenRTB), timeout 100 ms', text: 'The exchange sends the request to many bidders (DSPs) at once.' },
        { from: 'd1', to: 'kv', msg: 'user segments, frequency caps, campaign budgets', text: 'Our bidder looks up the user\'s interest segments and how often they saw each campaign, in under 5 ms, from an in-memory store near the exchange.' },
        { at: 'd1', msg: 'match campaigns, predict click and conversion, price', state: { d1: 'bid ₹42 CPM' }, text: 'Candidate campaigns are filtered by targeting; a model predicts click and conversion probability; pacing decides whether to bid now to spread budget through the day.' },
        { from: 'd1', to: 'ex', msg: 'bid ₹42 CPM, creative id', text: 'Bids that arrive after the deadline are ignored, so bidders cut work rather than miss it.' },
        { from: 'ex', to: 'pg', msg: 'winner: DSP A at clearing price', res: true, text: 'The highest bid wins (first-price auctions are now common). The page renders the ad; win and impression notices flow back for billing.' }
      ] },
      { name: 'Budget pacing', intro: 'Spend evenly, never overspend much.', steps: [
        { from: 'ex', to: 'd1', msg: 'win notices: ₹42 × 9,000 this minute', text: 'Each bidder server spends from a local slice of the campaign budget, refreshed every few seconds from a central budget service.' },
        { at: 'kv', msg: 'campaign at 70% of daily budget by 13:00', bad: true, text: 'Spending is ahead of plan.' },
        { at: 'd1', msg: 'lower bid probability for this campaign', res: true, text: 'The pacing controller reduces how often the campaign bids. Overspend is bounded by the size of local slices.' }
      ] }
    ]
  }));
}
