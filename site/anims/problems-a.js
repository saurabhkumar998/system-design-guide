/* Visuals for Arch 25 problems: rate limiter, unique ID generator, notification system. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Rate limiter ================= */
  SD.register('rl-algos', box => {
    const fig = SD.frame(box, 'Five rate-limiting algorithms on the same traffic', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label>Traffic pattern<select id="pat"><option value="burst">Steady, then a burst at a window edge</option><option value="steady">Steady at 1.5× the limit</option><option value="spiky">Random spikes</option></select></label>
        <label><span>Limit<output id="o-lim"></output></span><input type="range" id="lim" min="4" max="20" value="10"></label>
      </div>
      <div class="inrow"><button class="vbtn primary" id="run">Run 30 seconds</button></div>
      <div class="stage" style="padding:0;margin-top:8px"><svg viewBox="0 0 820 330" role="img" aria-label="Accepted and rejected requests per algorithm over time"></svg></div>
      <div style="overflow-x:auto"><table><thead><tr><th>Algorithm</th><th>Accepted</th><th>Rejected</th><th>Most accepted in any 10 s span</th><th>Memory per client</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">Each dot is one request: blue accepted, red rejected. The limit is "N requests per 10 seconds". Watch the fixed window let through nearly twice the limit around a window boundary. Token and leaky buckets also admit more than N in some 10 s spans, by design: up to the bucket size as a burst, then the steady refill rate. Only the sliding log is exact, at the highest memory cost.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    function traffic() {
      const p = $('pat').value, L = +$('lim').value, ts = []; let seed = 5; const r = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      if (p === 'steady') { const gap = 10 / (L * 1.5); for (let t = 0; t < 30; t += gap) ts.push(t); }
      else if (p === 'burst') { for (let t = 0; t < 30; t += 10 / (L * .6)) ts.push(t); for (let k = 0; k < L; k++) { ts.push(9.2 + k * .07); ts.push(10.1 + k * .07); } }
      else { for (let t = 0; t < 30; t += .25) if (r() < (Math.sin(t) > .6 ? .9 : .12)) ts.push(t); }
      return ts.sort((a, c) => a - c);
    }
    const algos = [
      ['Fixed window counter', '1 counter', L => { const c = {}; return t => { const w = Math.floor(t / 10); c[w] = (c[w] || 0) + 1; return c[w] <= L; }; }],
      ['Sliding window log', 'up to N timestamps', L => { const log = []; return t => { while (log.length && log[0] <= t - 10) log.shift(); if (log.length < L) { log.push(t); return true; } return false; }; }],
      ['Sliding window counter', '2 counters', L => { const c = {}; return t => { const w = Math.floor(t / 10), f = (t % 10) / 10, est = (c[w - 1] || 0) * (1 - f) + (c[w] || 0); if (est < L) { c[w] = (c[w] || 0) + 1; return true; } return false; }; }],
      ['Token bucket', 'tokens + timestamp', L => { let tok = L, last = 0; const rate = L / 10; return t => { tok = Math.min(L, tok + (t - last) * rate); last = t; if (tok >= 1) { tok -= 1; return true; } return false; }; }],
      ['Leaky bucket (queue)', 'queue up to N', L => { const q = []; const rate = L / 10; return t => { while (q.length && q[0] <= t) q.shift(); const start = q.length ? q[q.length - 1] : t; if (q.length < L) { q.push(Math.max(start, t) + 1 / rate); return true; } return false; }; }]
    ];
    let timer, shown = 0;
    function draw(upto) {
      const L = +$('lim').value, ts = traffic(); let s = '';
      for (let w = 0; w <= 30; w += 10) s += `<line x1="${200 + w * 20}" y1="10" x2="${200 + w * 20}" y2="300" stroke="var(--line)" stroke-dasharray="${w % 10 ? '' : '4 3'}"/><text x="${200 + w * 20}" y="318" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">${w}s</text>`;
      const rows = [];
      algos.forEach(([name, mem, mk], k) => {
        const f = mk(L), y = 30 + k * 56; let acc = 0, rej = 0; const accT = [];
        s += `<text x="8" y="${y + 5}" style="font:600 13px Inter;fill:var(--ink)">${name}</text>`;
        ts.forEach(t => { const ok = f(t); if (t > upto) return; ok ? (acc++, accT.push(t)) : rej++; s += `<circle cx="${200 + t * 20}" cy="${y + (ok ? -6 : 8)}" r="3.2" fill="${ok ? '#2f5fd0' : '#e8251a'}"/>`; });
        let mx = 0; accT.forEach((t, i) => { let j = i; while (j < accT.length && accT[j] < t + 10) j++; mx = Math.max(mx, j - i); });
        rows.push(`<tr><td><b>${name}</b></td><td>${acc}</td><td>${rej}</td><td style="${mx > L ? 'color:#e8251a;font-weight:600' : ''}">${mx}${mx > L ? ' (over the limit of ' + L + ')' : ''}</td><td>${mem}</td></tr>`);
      });
      s += `<line x1="${200 + upto * 20}" y1="10" x2="${200 + upto * 20}" y2="300" stroke="var(--ink)"/>`;
      svg.innerHTML = s; $('tb').innerHTML = rows.join(''); $('o-lim').textContent = ': ' + L + ' per 10 s';
    }
    function run() { clearInterval(timer); shown = 0; timer = setInterval(() => { shown = Math.min(30, shown + .3); draw(shown); if (shown >= 30) clearInterval(timer); }, 40); }
    $('run').onclick = run; b.addEventListener('input', () => draw(30)); $('pat').addEventListener('change', () => draw(30));
    draw(30);
    autostop(fig, () => clearInterval(timer));
  });

  SD.register('rl-flow', box => SD.stepper(box, {
    title: 'A request through a distributed rate limiter', h: 340,
    nodes: [
      { id: 'c', label: 'Client', sub: 'API key k_42', kind: 'client', x: 90, y: 170, w: 130 },
      { id: 'g', label: 'API gateway', sub: 'limiter middleware', kind: 'edge', x: 330, y: 170, w: 170, badge: 'above' },
      { id: 'r', label: 'Redis cluster', sub: 'counters by key', kind: 'cache', x: 620, y: 70, w: 160, badge: 'above' },
      { id: 'cfg', label: 'Rules store', sub: 'limits per plan', kind: 'db', x: 620, y: 270, w: 150, h: 56 },
      { id: 's', label: 'Backend', kind: 'svc', x: 330, y: 300, w: 140 }
    ],
    edges: [['c', 'g'], ['g', 'r'], ['g', 'cfg'], ['g', 's']],
    state: { g: 'rules cached: free = 100/min' },
    scenarios: [
      { name: 'Allowed', intro: 'One atomic call to Redis per request.', steps: [
        { from: 'c', to: 'g', msg: 'GET /v1/search', text: 'A request arrives with an API key. The limiter identifies the client by key (or user id, or IP for anonymous traffic).' },
        { from: 'g', to: 'r', msg: 'EVAL token_bucket.lua rl:k_42', text: 'The gateway runs a Lua script on the Redis shard that owns this key. The script refills tokens based on elapsed time and takes one, atomically.' },
        { from: 'r', to: 'g', msg: 'allowed, 37 left', res: true, state: { r: 'rl:k_42 = 37 tokens' }, text: 'One round trip, under a millisecond.' },
        { from: 'g', to: 's', msg: 'forward', text: 'The request goes to the backend with headers RateLimit-Remaining: 37.' }
      ] },
      { name: 'Limited', intro: 'The client has used its budget.', state: { r: 'rl:k_42 = 0 tokens' }, steps: [
        { from: 'c', to: 'g', msg: 'GET /v1/search', text: 'Another request from the same key.' },
        { from: 'g', to: 'r', msg: 'EVAL token_bucket.lua', text: 'Same atomic check.' },
        { from: 'r', to: 'g', msg: 'denied, retry in 1.2 s', bad: true, text: 'No tokens left.' },
        { from: 'g', to: 'c', msg: '429 Too Many Requests, Retry-After: 2', res: true, bad: true, text: 'The gateway answers immediately; the backend never sees the request. Well-behaved clients back off until Retry-After.' }
      ] },
      { name: 'Race without atomicity', intro: 'Why "read the count, then write it" is wrong when there are many gateways.', state: { r: 'count = 99 (limit 100)' }, steps: [
        { from: 'g', to: 'r', msg: 'gateway 1: GET → 99', text: 'Gateway 1 reads the counter: 99, under the limit.' },
        { from: 'g', to: 'r', msg: 'gateway 2: GET → 99', text: 'At the same moment, gateway 2 reads 99 too.' },
        { from: 'g', to: 'r', msg: 'both SET 100', bad: true, state: { r: 'count = 100, but 101 allowed' }, text: 'Both allow their request and both write 100. The client got 101 requests through. Under heavy load this overshoot grows.' },
        { at: 'r', msg: 'fix: INCR or Lua', res: true, text: 'Use a single atomic command (INCR then compare, or a Lua script for token bucket) so the check and the update can never interleave.' }
      ] },
      { name: 'Redis is down', intro: 'The limiter must not become the outage.', steps: [
        { from: 'g', to: 'r', msg: 'EVAL … (timeout 5 ms)', bad: true, state: { r: 'unreachable' }, text: 'The call to Redis times out after a very short timeout.' },
        { at: 'g', msg: 'fail open to local limit', hot: ['g'], state: { g: 'local bucket: 100/min ÷ 20 gateways' }, text: 'The gateway falls back to an in-memory limiter per instance, set to the global limit divided by the number of gateways. Accuracy drops, but traffic keeps flowing and gross abuse is still blocked.' },
        { from: 'g', to: 's', msg: 'forward', res: true, text: 'A circuit breaker stops calling Redis for a while; an alert fires. For login or payment endpoints you might choose to fail closed instead.' }
      ] }
    ]
  }));

  SD.register('rl-estimate', box => {
    const fig = SD.frame(box, 'Rate limiter sizing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Active clients (keys)<output id="o-k"></output></span><input type="range" id="k" min="4" max="9" step=".1" value="7"></label>
      <label><span>Requests per second (total)<output id="o-q"></output></span><input type="range" id="q" min="3" max="7" step=".1" value="5.7"></label>
      <label>Algorithm<select id="a"><option value="tb">Token bucket (2 numbers)</option><option value="sw">Sliding window counter</option><option value="log">Sliding window log (limit 100)</option></select></label></div>
      <div class="kpis"><div class="kpi"><b id="k-mem">0</b><span>Redis memory</span></div><div class="kpi"><b id="k-ops">0</b><span>Redis ops per second</span></div><div class="kpi"><b id="k-sh">0</b><span>Redis shards (at 100k ops/s each)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const K = Math.round(10 ** +$('k').value), Q = Math.round(10 ** +$('q').value), a = $('a').value;
      const per = a === 'tb' ? 64 : a === 'sw' ? 96 : 100 * 16 + 64;
      const mem = K * per, ops = Q, sh = Math.max(1, Math.ceil(ops / 100000), Math.ceil(mem / 25e9));
      $('k-mem').textContent = SD.bytes(mem); $('k-ops').textContent = SD.fmt(ops); $('k-sh').textContent = sh;
      $('o-k').textContent = ': ' + SD.fmt(K); $('o-q').textContent = ': ' + SD.fmt(Q);
      $('msg').textContent = a === 'log' ? 'The log stores a timestamp per request, so memory grows with the limit; exact, but expensive for large limits.' : 'Counters are tiny: memory is rarely the problem. The number of operations per second decides the shard count, and keys spread evenly by hash.';
    }
    b.addEventListener('input', draw); $('a').addEventListener('change', draw); draw();
  });

  /* ================= Unique ID generator ================= */
  SD.register('id-snowflake', box => {
    const fig = SD.frame(box, 'Design a 64-bit ID layout', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Timestamp bits (ms)<output id="o-t"></output></span><input type="range" id="t" min="35" max="45" value="41"></label>
      <label><span>Machine bits<output id="o-m"></output></span><input type="range" id="m" min="4" max="16" value="10"></label></div>
      <div class="inrow"><button class="vbtn primary" id="gen">Generate 5 IDs on machine 7</button></div>
      <div class="stage" style="padding:0;margin-top:8px"><svg viewBox="0 0 820 90" role="img" aria-label="Bit layout"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-life">0</b><span>years before the clock bits run out</span></div><div class="kpi"><b id="k-mach">0</b><span>machines</span></div><div class="kpi"><b id="k-seq">0</b><span>IDs per machine per millisecond</span></div></div>
      <ul class="log" id="ids" style="font-family:ui-monospace,monospace;font-size:13px"></ul>
      <p class="note">1 sign bit is always 0. The rest is split between time, machine and a per-millisecond sequence. More time bits means a longer lifetime; more machine bits means more generators; whatever is left is the sequence. IDs sort by creation time because time is in the top bits.</p>`;
    const $ = id => b.querySelector('#' + id);
    let seq = 0, lastMs = 0;
    function draw() {
      let T = +$('t').value, M = +$('m').value; if (T + M > 60) { M = 60 - T; $('m').value = M; }
      const S = 63 - T - M, W = 760 / 64; let s = '', x = 30;
      [['sign', 1, 'var(--mute)'], ['timestamp ' + T, T, 'var(--k-db)'], ['machine ' + M, M, 'var(--k-cache)'], ['sequence ' + S, S, 'var(--k-queue)']].forEach(([n, w, c]) => { s += `<rect x="${x}" y="15" width="${w * W - 2}" height="40" rx="5" fill="${c}"/><text x="${x + w * W / 2}" y="40" text-anchor="middle" style="font:600 12px Inter;fill:#fff">${w > 2 ? n : ''}</text>`; x += w * W; });
      b.querySelector('svg').innerHTML = s + '<text x="30" y="80" style="font:11px Inter;fill:var(--mute)">bit 63</text><text x="790" y="80" text-anchor="end" style="font:11px Inter;fill:var(--mute)">bit 0</text>';
      $('k-life').textContent = SD.fmt(Math.round(2 ** T / 1000 / 86400 / 365.25)); $('k-mach').textContent = SD.fmt(2 ** M); $('k-seq').textContent = SD.fmt(2 ** S);
      $('o-t').textContent = ': ' + T; $('o-m').textContent = ': ' + M;
    }
    $('gen').onclick = () => {
      const T = +$('t').value, M = +$('m').value, S = 63 - T - M, epoch = 1704067200000;
      const out = [];
      for (let i = 0; i < 5; i++) {
        const ms = Date.now() - epoch; if (ms === lastMs) seq++; else { seq = 0; lastMs = ms; }
        const id = (BigInt(ms) << BigInt(M + S)) | (7n << BigInt(S)) | BigInt(seq % 2 ** S);
        out.push(`<li>${id.toString()}  = time ${ms} | machine 7 | seq ${seq}</li>`);
      }
      $('ids').innerHTML = out.join('');
    };
    b.addEventListener('input', draw); draw();
  });

  SD.register('id-approaches', box => SD.stepper(box, {
    title: 'Ways to generate unique IDs', h: 330,
    nodes: [
      { id: 'a', label: 'App server 1', kind: 'svc', x: 110, y: 80, w: 150, badge: 'above' },
      { id: 'b', label: 'App server 2', kind: 'svc', x: 110, y: 260, w: 150, badge: 'below' },
      { id: 'z', label: 'Ticket server / DB', sub: 'central counter', kind: 'db', x: 460, y: 170, w: 180, h: 60, badge: 'above' },
      { id: 'n', label: 'NTP time source', kind: 'edge', x: 740, y: 170, w: 150 }
    ],
    edges: [['a', 'z'], ['b', 'z'], ['a', 'n'], ['b', 'n']],
    scenarios: [
      { name: 'UUID v4', intro: 'Each server makes 122 random bits. No coordination at all.', steps: [
        { at: 'a', msg: '3f2a9c1e-…-b71d', state: { a: 'random UUID' }, text: 'Server 1 generates a random 128-bit UUID locally.' },
        { at: 'b', msg: '9e04d5aa-…-0c3e', state: { b: 'random UUID' }, text: 'Server 2 does the same. The chance of a clash is negligible.' },
        { at: 'z', msg: 'but: 128 bits, unordered', bad: true, text: 'Downsides: twice the size of a 64-bit number, not sortable by time, and random keys scatter inserts across a B-tree index, causing page splits. UUID v7 fixes ordering by putting a timestamp first.' }
      ] },
      { name: 'Ticket server', intro: 'A central database hands out numbers.', steps: [
        { from: 'a', to: 'z', msg: 'next id?', text: 'Server 1 asks the central counter (for example REPLACE INTO + LAST_INSERT_ID in MySQL, as Flickr did).' },
        { from: 'z', to: 'a', msg: '1001', res: true, state: { z: 'counter = 1001' }, text: 'Strictly increasing, compact 64-bit numbers.' },
        { from: 'b', to: 'z', msg: 'next id?', text: 'Every ID needs a network round trip to one place.' },
        { at: 'z', msg: 'single point of failure', bad: true, state: { z: 'DOWN' }, text: 'If it is down, nobody can create anything. Mitigations: two servers handing out odd and even numbers, or fetching blocks of 1,000 IDs at a time.' }
      ] },
      { name: 'Snowflake', intro: 'Time + machine id + sequence, built locally.', steps: [
        { at: 'a', msg: 'machine 1, seq 0', state: { a: 'id = t | 1 | 0' }, text: 'Each server has a unique machine id (assigned at start-up from ZooKeeper, etcd or config).' },
        { at: 'b', msg: 'machine 2, seq 0', state: { b: 'id = t | 2 | 0' }, text: 'Same millisecond, different machine bits: no clash without talking to anyone.' },
        { from: 'a', to: 'n', msg: 'clock sync', text: 'Servers keep their clocks in sync with NTP.' },
        { at: 'a', msg: 'clock jumps back 5 ms', bad: true, state: { a: 'last = t, now = t − 5' }, text: 'If NTP steps the clock backwards, the server could repeat timestamps and produce duplicate IDs.' },
        { at: 'a', msg: 'wait or refuse until clock passes last', res: true, text: 'Fix: remember the last timestamp used. If the clock is behind it, wait (small jumps) or refuse and alert (large jumps). Use slewing rather than stepping NTP.' }
      ] }
    ]
  }));

  /* ================= Notification system ================= */
  SD.register('notif-flow', box => SD.stepper(box, {
    title: 'Sending a notification', h: 380,
    nodes: [
      { id: 'p', label: 'Order service', sub: 'producer', kind: 'svc', x: 90, y: 80, w: 140 },
      { id: 'n', label: 'Notification service', kind: 'svc', x: 330, y: 80, w: 190, badge: 'above' },
      { id: 'u', label: 'Prefs + devices', sub: 'cache + DB', kind: 'cache', x: 330, y: 230, w: 170 },
      { id: 'q', label: 'Channel queues', sub: 'push · SMS · email', kind: 'queue', x: 600, y: 80, w: 170, badge: 'above' },
      { id: 'w', label: 'Channel workers', kind: 'svc', x: 600, y: 230, w: 160 },
      { id: 'x', label: 'Providers', sub: 'APNs, FCM, SMS, email', kind: 'edge', x: 600, y: 340, w: 190, h: 50 },
      { id: 'log', label: 'Notification log', kind: 'db', x: 120, y: 300, w: 160, h: 56 }
    ],
    edges: [['p', 'n'], ['n', 'u'], ['n', 'q'], ['q', 'w'], ['w', 'x'], ['n', 'log'], ['w', 'log']],
    scenarios: [
      { name: 'Order shipped', intro: 'One event fans out to the right channels for one user.', steps: [
        { from: 'p', to: 'n', msg: 'notify(user 7, "order_shipped", id=evt-91)', text: 'The order service calls the notification API (or publishes an event). It carries a template name, data and an idempotency key.' },
        { from: 'n', to: 'u', msg: 'prefs, devices, quiet hours', text: 'The service loads user 7\'s preferences (push on, email on, SMS off), device tokens and time zone.' },
        { at: 'n', msg: 'dedup evt-91, rate check, render', state: { n: 'push + email, rendered in Hindi' }, text: 'It drops duplicates by idempotency key, applies per-user frequency caps, and renders the template in the user\'s language.' },
        { from: 'n', to: 'log', msg: 'status = queued', text: 'It records the notification so it can be tracked and shown in an in-app inbox.' },
        { from: 'n', to: 'q', msg: 'push job, email job', text: 'One job per channel goes onto that channel\'s queue. Channels fail and scale independently.' },
        { from: 'q', to: 'w', msg: 'consume', text: 'Channel workers pull jobs at the rate each provider allows.' },
        { from: 'w', to: 'x', msg: 'send to APNs / FCM / email', text: 'Workers call the third-party providers with the device token or address.' },
        { from: 'w', to: 'log', msg: 'status = sent', res: true, state: { log: 'evt-91: push sent, email sent' }, text: 'Provider responses and later delivery or open callbacks update the log.' }
      ] },
      { name: 'Provider outage', intro: 'The SMS provider starts failing.', steps: [
        { from: 'w', to: 'x', msg: 'send SMS', bad: true, state: { x: 'SMS provider 503' }, text: 'Calls to the primary SMS provider fail.' },
        { at: 'w', msg: 'retry with backoff, breaker opens', hot: ['w'], text: 'Workers retry with exponential backoff. A circuit breaker opens after repeated failures so workers stop hammering it.' },
        { from: 'w', to: 'x', msg: 'fail over to provider B', res: true, state: { x: 'SMS via provider B' }, text: 'OTP and security messages fail over to a secondary SMS provider. Marketing SMS can simply wait.' },
        { from: 'w', to: 'log', msg: 'expired → DLQ', bad: true, text: 'Jobs that exceed their time to live (an OTP is useless after 5 minutes) are dropped to a dead-letter queue and counted, not sent late.' }
      ] },
      { name: 'Invalid device token', intro: 'The user uninstalled the app.', steps: [
        { from: 'w', to: 'x', msg: 'push to token t-55', text: 'A push is sent to a stored device token.' },
        { from: 'x', to: 'w', msg: '410 Unregistered', bad: true, text: 'APNs (or FCM) reports the token is no longer valid.' },
        { from: 'w', to: 'u', msg: 'delete token t-55', res: true, state: { u: 'token t-55 removed' }, text: 'The worker removes the token so future sends skip it. Stale tokens otherwise pile up and waste capacity.' }
      ] }
    ]
  }));

  SD.register('notif-priority', box => {
    const fig = SD.frame(box, 'A marketing blast vs one-time passwords', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Marketing blast size<output id="o-n"></output></span><input type="range" id="n" min="5" max="7" step=".1" value="6.3"></label>
      <label><span>Provider send rate<output id="o-r"></output></span><input type="range" id="r" min="1" max="5" step=".1" value="4"></label>
      <label class="chk" style="align-self:end"><input type="checkbox" id="sep"> Separate high-priority queue</label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Start blast</button></div>
      <canvas class="spark" aria-label="Queue depth and OTP delay"></canvas>
      <div class="kpis"><div class="kpi"><b id="k-q">0</b><span>marketing messages waiting</span></div><div class="kpi hot"><b id="k-otp">0</b><span>delay for a new OTP</span></div><div class="kpi"><b id="k-done">0</b><span>time to finish the blast</span></div></div>
      <p class="note">A one-time password arrives every second during the blast. With one shared queue, each OTP waits behind the whole backlog and expires. With a separate high-priority queue (and reserved worker capacity), OTPs go out in milliseconds while the blast drains in the background. Purple: backlog. Red: OTP delay.</p>`;
    const $ = id => b.querySelector('#' + id);
    let back = 0, t = 0, timer, hb = [], ho = [];
    function labels() { $('o-n').textContent = ': ' + SD.fmt(Math.round(10 ** +$('n').value)); $('o-r').textContent = ': ' + SD.fmt(Math.round(10 ** +$('r').value)) + ' per second'; $('k-done').textContent = Math.round(10 ** +$('n').value / 10 ** +$('r').value / 60) + ' min'; }
    function tick() {
      t++; const R = 10 ** +$('r').value;
      back = Math.max(0, back - R);
      const otp = $('sep').checked ? 0.05 : back / R;
      hb.push(back); ho.push(otp); if (hb.length > 200) { hb.shift(); ho.shift(); }
      $('k-q').textContent = SD.fmt(Math.round(back)); $('k-otp').textContent = otp < 1 ? Math.round(otp * 1000) + ' ms' : otp < 120 ? otp.toFixed(0) + ' s' : (otp / 60).toFixed(0) + ' min';
      const mx = Math.max(1, ...hb), mo = Math.max(1, ...ho);
      SD.spark(fig.querySelector('canvas'), [{ values: hb.map(v => v / mx), color: '#7a4fd6' }, { values: ho.map(v => v / mo * .95), color: '#e8251a' }], { max: 1, len: 200, top: 'backlog ' + SD.fmt(Math.round(mx)) + ' · OTP delay ' + (mo < 120 ? mo.toFixed(0) + ' s' : (mo / 60).toFixed(0) + ' min') });
      if (!back && t > 5) { clearInterval(timer); timer = null; }
    }
    $('go').onclick = () => { back = 10 ** +$('n').value; t = 0; hb = []; ho = []; clearInterval(timer); timer = setInterval(tick, 60); };
    b.addEventListener('input', labels); labels();
    autostop(fig, () => clearInterval(timer));
  });
}
