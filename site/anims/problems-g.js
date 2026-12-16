/* Visuals for Arch 25 problems: ride hailing, distributed tracing, recommendations. */
{
  /* ================= Ride hailing ================= */
  SD.register('rh-flow', box => SD.stepper(box, {
    title: 'Requesting a ride', h: 380,
    nodes: [
      { id: 'd', label: 'Drivers', sub: 'GPS every 4 s', kind: 'client', x: 90, y: 80, w: 130, badge: 'above' },
      { id: 'loc', label: 'Location service', sub: 'geo index in memory', kind: 'cache', x: 330, y: 80, w: 190, badge: 'above' },
      { id: 'r', label: 'Rider', kind: 'client', x: 90, y: 300, w: 110, badge: 'below' },
      { id: 'tr', label: 'Trip service', sub: 'state machine', kind: 'svc', x: 330, y: 300, w: 160, badge: 'below' },
      { id: 'm', label: 'Matcher', sub: 'per city', kind: 'svc', x: 600, y: 190, w: 140 },
      { id: 'db', label: 'Trips DB', kind: 'db', x: 600, y: 320, w: 130, h: 56, badge: 'below' },
      { id: 'gw', label: 'Push gateway', sub: 'WebSocket', kind: 'edge', x: 820, y: 80, w: 150, badge: 'above' }
    ],
    edges: [['d', 'loc'], ['r', 'tr'], ['tr', 'm'], ['m', 'loc'], ['m', 'gw'], ['gw', 'd'], ['tr', 'db'], ['gw', 'r']],
    scenarios: [
      { name: 'Match a driver', intro: 'Find nearby available drivers fast, offer the trip to one at a time.', steps: [
        { from: 'd', to: 'loc', msg: 'driver 42 at (12.97, 77.59), available', state: { loc: 'cell tdr1y: 42, 57, 61' }, text: 'Every driver app sends its position every few seconds. The location service keeps only the latest position, indexed by geo cell (geohash, S2 or H3), in memory.' },
        { from: 'r', to: 'tr', msg: 'request pickup A → drop B', state: { tr: 'trip 9: REQUESTED' }, text: 'The rider requests a ride with a fare quote id (price and surge fixed at quote time).' },
        { from: 'tr', to: 'm', msg: 'match trip 9', text: 'The trip goes to the matcher for that city.' },
        { from: 'm', to: 'loc', msg: 'drivers in cell + neighbours', text: 'It looks up available drivers in the pickup cell and its neighbours, widening rings if there are too few.' },
        { at: 'm', msg: 'rank by ETA (road network)', hot: ['m'], text: 'Straight-line distance misleads (rivers, one-way streets), so candidates are ranked by routed ETA. Batch matching over a few seconds can optimise the whole city.' },
        { from: 'm', to: 'gw', msg: 'offer to driver 42 (15 s)', text: 'The offer goes to one driver at a time, with a timeout, so a driver never gets two trips at once.' },
        { from: 'gw', to: 'd', msg: 'accept', text: 'Driver 42 accepts.' },
        { from: 'm', to: 'tr', msg: 'assign: CAS driver 42 available → on trip', state: { tr: 'trip 9: ACCEPTED' }, text: 'Assignment is an atomic compare-and-set on the driver\'s status, so two trips can never claim the same driver.' },
        { from: 'tr', to: 'db', msg: 'persist trip 9', res: true, text: 'The trip is stored durably and the rider is notified with the driver\'s live location.' }
      ] },
      { name: 'Driver declines', intro: 'Timeouts move the offer on quickly.', steps: [
        { from: 'm', to: 'gw', msg: 'offer to driver 42', text: 'The best candidate gets the offer.' },
        { at: 'd', msg: 'no answer in 15 s', bad: true, text: 'The driver ignores it.' },
        { from: 'm', to: 'gw', msg: 'offer to driver 57', text: 'The matcher moves to the next candidate (positions may have changed, so it re-queries).' },
        { from: 'gw', to: 'r', msg: 'driver 57 is 4 min away', res: true, text: 'The rider sees the assignment. If no one accepts within a limit, the rider is told and can retry.' }
      ] },
      { name: 'During the trip', intro: 'High-rate location updates, low-rate durable writes.', steps: [
        { from: 'd', to: 'loc', msg: 'position every 4 s', text: 'Positions keep flowing into the in-memory index.' },
        { from: 'loc', to: 'gw', msg: 'stream to rider', text: 'The rider\'s app gets the driver\'s position over its socket.' },
        { from: 'd', to: 'tr', msg: 'arrived, started, completed', state: { tr: 'trip 9: COMPLETED' }, text: 'Only state changes are written to the trips database. Full GPS traces go to a log for fare calculation and analytics.' },
        { from: 'tr', to: 'db', msg: 'fare from route, charge', res: true, text: 'The fare is computed from the recorded route and charged through payments.' }
      ] }
    ]
  }));

  SD.register('rh-search', box => {
    const fig = SD.frame(box, 'Finding nearby drivers with grid cells', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="req">Request a ride somewhere</button></div>
      <div class="vgrid"><label><span>Available drivers in the city<output id="o-n"></output></span><input type="range" id="n" min="10" max="400" step="10" value="120"></label>
      <label><span>Candidates wanted<output id="o-k"></output></span><input type="range" id="k" min="1" max="10" value="5"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 340" role="img" aria-label="City grid"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-c">0</b><span>cells checked</span></div><div class="kpi"><b id="k-d">0</b><span>drivers examined</span></div><div class="kpi hot"><b id="k-r">0</b><span>rings searched</span></div></div>
      <p class="note">The city is split into cells. A lookup reads the rider's cell, then rings of neighbours until enough drivers are found, instead of scanning every driver. In a sparse area the search widens; in a dense one it stays tiny.</p>`;
    const $ = id => b.querySelector('#' + id);
    const C = 20, R = 10, S = 38; let drivers = [], rider = null, found = [], rings = 0, cells = 0, exam = 0;
    function place() { drivers = Array.from({ length: +$('n').value }, () => { const cx = Math.random() < .6 ? 6 + Math.random() * 6 : Math.random() * C, cy = Math.random() < .6 ? 3 + Math.random() * 4 : Math.random() * R; return { x: cx, y: cy }; }); }
    function request() {
      rider = { x: Math.random() * C, y: Math.random() * R }; const rc = [Math.floor(rider.x), Math.floor(rider.y)], k = +$('k').value;
      found = []; rings = 0; cells = 0; exam = 0;
      for (let ring = 0; ring < Math.max(C, R); ring++) {
        rings = ring + 1;
        for (let dx = -ring; dx <= ring; dx++) for (let dy = -ring; dy <= ring; dy++) {
          if (Math.max(Math.abs(dx), Math.abs(dy)) !== ring) continue; const cx = rc[0] + dx, cy = rc[1] + dy; if (cx < 0 || cy < 0 || cx >= C || cy >= R) continue;
          cells++; drivers.forEach(d => { if (Math.floor(d.x) === cx && Math.floor(d.y) === cy) { exam++; found.push(d); } });
        }
        if (found.length >= k) break;
      }
      found.sort((a, c) => Math.hypot(a.x - rider.x, a.y - rider.y) - Math.hypot(c.x - rider.x, c.y - rider.y)); found = found.slice(0, k);
      draw();
    }
    function draw() {
      let s = '';
      for (let x = 0; x < C; x++) for (let y = 0; y < R; y++) {
        let fill = 'none';
        if (rider) { const ring = Math.max(Math.abs(x - Math.floor(rider.x)), Math.abs(y - Math.floor(rider.y))); if (ring < rings) fill = ring === 0 ? 'rgba(15,139,141,.35)' : 'rgba(15,139,141,.15)'; }
        s += `<rect x="${30 + x * S}" y="${10 + y * 32}" width="${S}" height="32" fill="${fill}" stroke="var(--line)"/>`;
      }
      drivers.forEach(d => { const hit = found.includes(d); s += `<circle cx="${30 + d.x * S}" cy="${10 + d.y * 32}" r="${hit ? 6 : 4}" fill="${hit ? 'var(--k-cache)' : 'var(--k-db)'}"/>`; });
      if (rider) { s += `<circle cx="${30 + rider.x * S}" cy="${10 + rider.y * 32}" r="8" fill="#e8251a" stroke="#fff" stroke-width="2"/>`; found.forEach(d => { s += `<line x1="${30 + rider.x * S}" y1="${10 + rider.y * 32}" x2="${30 + d.x * S}" y2="${10 + d.y * 32}" stroke="var(--k-cache)" stroke-dasharray="3 3"/>`; }); }
      b.querySelector('svg').innerHTML = s;
      $('k-c').textContent = cells; $('k-d').textContent = exam; $('k-r').textContent = rings;
      $('o-n').textContent = ': ' + $('n').value; $('o-k').textContent = ': ' + $('k').value;
    }
    $('req').onclick = request; $('n').oninput = () => { place(); rider ? request() : draw(); }; $('k').oninput = () => rider ? request() : draw();
    place(); request();
  });

  /* ================= Distributed tracing ================= */
  SD.register('dt-flow', box => SD.stepper(box, {
    title: 'How a trace is collected', h: 370,
    nodes: [
      { id: 'u', label: 'User request', kind: 'client', x: 80, y: 80, w: 130, badge: 'above' },
      { id: 'a', label: 'API service', sub: 'SDK', kind: 'svc', x: 280, y: 80, w: 140, badge: 'above' },
      { id: 'b', label: 'Orders service', sub: 'SDK', kind: 'svc', x: 480, y: 80, w: 150, badge: 'above' },
      { id: 'c', label: 'Database', kind: 'db', x: 700, y: 80, w: 120, h: 56, badge: 'above' },
      { id: 'ag', label: 'Local agent', sub: 'batches spans', kind: 'edge', x: 380, y: 210, w: 150 },
      { id: 'col', label: 'Collectors', sub: 'tail sampling', kind: 'svc', x: 600, y: 210, w: 150 },
      { id: 'k', label: 'Span stream', kind: 'queue', x: 600, y: 320, w: 140, badge: 'below' },
      { id: 'st', label: 'Trace store', sub: 'by trace id', kind: 'db', x: 820, y: 320, w: 130, h: 56, badge: 'below' },
      { id: 'ui', label: 'Trace UI', kind: 'client', x: 820, y: 210, w: 120 }
    ],
    edges: [['u', 'a'], ['a', 'b'], ['b', 'c'], ['a', 'ag'], ['b', 'ag'], ['ag', 'col'], ['col', 'k'], ['k', 'st'], ['ui', 'st']],
    scenarios: [
      { name: 'Propagate and record', intro: 'One id travels with the request; each service records its own spans.', steps: [
        { from: 'u', to: 'a', msg: 'GET /checkout', state: { a: 'trace 4bf9, span A' }, text: 'The first service starts a trace: a random 128-bit trace id and a root span with start time.' },
        { from: 'a', to: 'b', msg: 'traceparent: 00-4bf9…-spanA-01', text: 'The context travels in a header (W3C traceparent) on every outgoing call, including through queues as message headers.' },
        { from: 'b', to: 'c', msg: 'span B → child span C (SQL)', state: { b: 'span B (parent A)' }, text: 'The orders service creates its own span with parent A, and a child span around the database query.' },
        { from: 'b', to: 'ag', msg: 'finished spans (async)', text: 'Finished spans are buffered and sent asynchronously to a local agent; the request never waits for tracing.' },
        { from: 'a', to: 'ag', msg: 'span A finished', text: 'Every span carries trace id, span id, parent id, timing, service name, attributes and status.' },
        { from: 'ag', to: 'col', msg: 'batched, compressed', text: 'Agents batch and forward to a collector fleet. If the backend is slow, agents drop spans rather than hurt the app.' },
        { from: 'col', to: 'k', msg: 'spans keyed by trace id', text: 'Collectors put spans on a stream partitioned by trace id so all spans of one trace meet in one place.' },
        { from: 'k', to: 'st', msg: 'write', res: true, text: 'Spans are stored by trace id (and indexed by service, operation, duration, errors) with a retention of days.' }
      ] },
      { name: 'Investigate', intro: 'Find the slow trace and see where time went.', steps: [
        { from: 'ui', to: 'st', msg: 'service=checkout, duration > 2 s, last hour', text: 'An engineer searches by service and latency, or jumps from a latency spike on a metrics dashboard (an exemplar).' },
        { from: 'st', to: 'ui', msg: 'all spans of trace 4bf9', res: true, text: 'The UI assembles the spans into a tree and draws a waterfall: the 1.8 s database span stands out.' }
      ] }
    ]
  }));

  SD.register('dt-sampling', box => {
    const fig = SD.frame(box, 'Head vs tail sampling', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Strategy</span><select id="s"><option value="head">Head: decide at the start, keep 1 in N</option><option value="tail" selected>Tail: buffer, decide when trace completes</option></select></label>
      <label><span>Keep rate for normal traces<output id="o-r"></output></span><input type="range" id="r" min="0.1" max="20" step=".1" value="1"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Send 2,000 requests</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 120" role="img" aria-label="Kept traces"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-k">0</b><span>traces stored</span></div><div class="kpi hot"><b id="k-e">0</b><span>error traces kept (of 20)</span></div><div class="kpi"><b id="k-s">0</b><span>slow traces kept (of 30)</span></div><div class="kpi"><b id="k-m">0</b><span>collector memory needed</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function run() {
      const tail = $('s').value === 'tail', r = +$('r').value / 100;
      const reqs = Array.from({ length: 2000 }, (_, i) => ({ err: i % 100 === 7, slow: i % 67 === 3 }));
      let kept = 0, ke = 0, ks = 0, s = '';
      reqs.forEach((q, i) => {
        const keep = tail ? (q.err || q.slow || Math.random() < r) : Math.random() < r;
        if (keep) { kept++; if (q.err) ke++; if (q.slow) ks++; }
        const x = 30 + (i % 200) * 3.8, y = 15 + Math.floor(i / 200) * 9;
        s += `<rect x="${x}" y="${y}" width="3" height="7" fill="${keep ? (q.err ? '#e8251a' : q.slow ? '#e0a100' : 'var(--k-cache)') : 'var(--line)'}"/>`;
      });
      b.querySelector('svg').innerHTML = s;
      $('k-k').textContent = kept; $('k-e').textContent = ke; $('k-s').textContent = ks; $('k-m').textContent = tail ? 'all spans for ~30 s' : 'none';
      $('msg').textContent = tail ? 'Tail sampling keeps every error (red) and slow (amber) trace plus a sample of normal ones (teal). The cost: collectors must hold all spans of every trace until it finishes, and all spans of a trace must reach the same collector.' : 'Head sampling decides at the first service and passes the decision along in the header. Cheap and consistent, but it throws away most errors and slow requests, which are the traces you actually want.';
      $('o-r').textContent = ': ' + (+$('r').value).toFixed(1) + '%';
    }
    $('go').onclick = run; b.addEventListener('input', run); run();
  });

  /* ================= Recommendations ================= */
  SD.register('rec-funnel', box => {
    const fig = SD.frame(box, 'The recommendation funnel', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Candidates from retrieval<output id="o-c"></output></span><input type="range" id="c" min="100" max="5000" step="100" value="1000"></label>
      <label><span>Kept after light ranking<output id="o-l"></output></span><input type="range" id="l" min="50" max="1000" step="10" value="200"></label>
      <label><span>Heavy model cost per item<output id="o-h"></output></span><input type="range" id="h" min="0.01" max="0.5" step=".01" value="0.1"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Funnel"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-t">0</b><span>server time per request</span></div><div class="kpi"><b id="k-b">150 ms</b><span>budget</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = 100e6, C = +$('c').value, L = Math.min(+$('l').value, C), H = +$('h').value;
      const stages = [['Catalogue', N, 'items', 0], ['Retrieval (ANN + rules)', C, '≈ 15 ms', 15], ['Light ranker', L, (C * 0.005).toFixed(1) + ' ms', C * 0.005], ['Heavy ranker', 20, (L * H).toFixed(0) + ' ms', L * H], ['Re-rank: diversity, rules', 20, '≈ 3 ms', 3]];
      let s = ''; const W = 700;
      stages.forEach(([name, n, t], i) => { const w = Math.max(230, Math.log10(n + 1) / Math.log10(N) * W), x = 30 + (W - w) / 2, y = 10 + i * 44;
        s += `<rect x="${x}" y="${y}" width="${w}" height="34" rx="5" fill="${['var(--k-edge)', 'var(--k-queue)', 'var(--k-db)', 'var(--k-cache)', 'var(--k-svc)'][i]}"/><text x="${30 + W / 2}" y="${y + 22}" text-anchor="middle" style="font:600 12px Inter;fill:#fff">${name}: ${SD.fmt(n)}</text><text x="${30 + W + 10}" y="${y + 22}" style="font:11px Inter;fill:var(--mute)">${i ? t : ''}</text>`; });
      b.querySelector('svg').innerHTML = s;
      const tot = stages.reduce((a, c) => a + c[3], 0) + 10;
      $('k-t').textContent = Math.round(tot) + ' ms'; $('k-t').parentElement.classList.toggle('hot', tot > 150);
      $('o-c').textContent = ': ' + SD.fmt(C); $('o-l').textContent = ': ' + SD.fmt(L); $('o-h').textContent = ': ' + H.toFixed(2) + ' ms';
      $('msg').textContent = tot > 150 ? 'Over budget: the heavy model scores too many items. Pass fewer to it, or make the light ranker better so you can.' : 'Each stage scores fewer items with a more expensive model. Retrieval must be cheap enough to touch millions of items; only the last stages can afford rich features.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('rec-flow', box => SD.stepper(box, {
    title: 'Serving and learning loop', h: 370,
    nodes: [
      { id: 'u', label: 'User opens app', kind: 'client', x: 80, y: 80, w: 150, badge: 'above' },
      { id: 'rs', label: 'Rec service', kind: 'svc', x: 300, y: 80, w: 140, badge: 'above' },
      { id: 'ann', label: 'Candidate sources', sub: 'ANN, co-visit, trending', kind: 'cache', x: 540, y: 80, w: 200, badge: 'above' },
      { id: 'fs', label: 'Feature store', sub: 'online', kind: 'cache', x: 540, y: 200, w: 160 },
      { id: 'rk', label: 'Ranking model', kind: 'svc', x: 300, y: 200, w: 150 },
      { id: 'ev', label: 'Event log', sub: 'impressions, clicks', kind: 'queue', x: 80, y: 320, w: 150, badge: 'below' },
      { id: 'tr', label: 'Training pipeline', kind: 'svc', x: 330, y: 320, w: 170, badge: 'below' },
      { id: 'mr', label: 'Model + embeddings', kind: 'db', x: 600, y: 320, w: 180, h: 56, badge: 'below' }
    ],
    edges: [['u', 'rs'], ['rs', 'ann'], ['rs', 'rk'], ['rk', 'fs'], ['u', 'ev'], ['ev', 'tr'], ['tr', 'mr'], ['mr', 'ann'], ['mr', 'rk']],
    scenarios: [
      { name: 'Serve a page', intro: 'Retrieve broadly, rank precisely, re-rank for the page.', steps: [
        { from: 'u', to: 'rs', msg: 'GET /home user 42', text: 'The app asks for recommendations.' },
        { from: 'rs', to: 'ann', msg: 'user embedding → nearest 500 items', text: 'Several sources produce candidates in parallel: nearest neighbours of the user\'s embedding, items co-watched with recent history, trending, and new items for exploration.' },
        { from: 'rs', to: 'rk', msg: '1,000 candidates', text: 'Candidates are merged and de-duplicated, and already-seen items removed.' },
        { from: 'rk', to: 'fs', msg: 'features for user + items', text: 'The ranker fetches fresh features (recent clicks, item popularity, context like time and device) from the online feature store.' },
        { at: 'rk', msg: 'predict p(click), p(watch 30 s) …', text: 'A model predicts several outcomes per item, combined into one score.' },
        { from: 'rk', to: 'u', msg: '20 items after diversity rules', res: true, text: 'A re-ranking step enforces diversity, freshness and business rules, then the page is returned with an impression id.' }
      ] },
      { name: 'Learn from it', intro: 'What users did becomes tomorrow\'s training data.', steps: [
        { from: 'u', to: 'ev', msg: 'impressions, clicks, watch time', text: 'Every shown item and what happened to it is logged with the impression id.' },
        { from: 'ev', to: 'tr', msg: 'join with features as of serve time', text: 'Training joins outcomes with the exact features used at serve time (logged or point-in-time lookups) to avoid training on future data.' },
        { from: 'tr', to: 'mr', msg: 'new model + item embeddings', text: 'Models retrain daily or continuously; item embeddings are rebuilt and the ANN index refreshed.' },
        { from: 'mr', to: 'rk', msg: 'A/B test new model on 5%', res: true, text: 'New models ship behind an online experiment and are promoted only if engagement metrics improve.' }
      ] }
    ]
  }));
}
