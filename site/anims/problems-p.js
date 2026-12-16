/* Visuals for Arch 75 problems: video transcoding, live streaming, order management, inventory management. */
{
  /* ================= Video transcoding ================= */
  SD.register('vt-chunks', box => {
    const fig = SD.frame(box, 'Split, encode chunks in parallel, stitch', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Video length<output id="o-l"></output></span><input type="range" id="l" min="1" max="120" value="20"></label>
      <label><span>Chunk length<output id="o-c"></output></span><input type="range" id="c" min="2" max="60" step="2" value="10"></label>
      <label><span>Workers<output id="o-w"></output></span><input type="range" id="w" min="1" max="64" value="16"></label>
      <label><span>Renditions (240p to 4K)<output id="o-r"></output></span><input type="range" id="r" min="1" max="8" value="5"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Worker timeline"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-1">0</b><span>one machine, sequential</span></div><div class="kpi hot"><b id="k-p">0</b><span>parallel wall-clock time</span></div><div class="kpi"><b id="k-t">0</b><span>tasks (chunks × renditions)</span></div></div>
      <p class="note">Encoding runs at about 1x real time per rendition on one core for HD. Each task has 3 s of overhead (download chunk, start encoder, upload). Chunks must start on keyframes so they can be encoded independently and joined without glitches.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const L = +$('l').value * 60, C = +$('c').value, W = +$('w').value, R = +$('r').value;
      const chunks = Math.ceil(L / C), tasks = chunks * R, cost = [0.3, 0.5, 1, 1.4, 2, 2.6, 3.2, 4];
      const list = []; for (let i = 0; i < chunks; i++) for (let r = 0; r < R; r++) list.push({ i, r, d: C * cost[r] + 3 });
      list.sort((a, c) => c.d - a.d);
      const free = new Array(W).fill(0), lanes = Array.from({ length: W }, () => []);
      list.forEach(t => { let k = 0; for (let j = 1; j < W; j++) if (free[j] < free[k]) k = j; lanes[k].push([free[k], t]); free[k] += t.d; });
      const span = Math.max(...free) + 10, seq = list.reduce((a, t) => a + t.d - 3, 0) + 10;
      const show = Math.min(W, 16), h = 180 / show; let s = '';
      const cols = ['#9fb3c8', '#59636e', '#0f8b8d', '#2f5fd0', '#7a4fd6', '#e8251a', '#1d2329', '#b0870b'];
      lanes.slice(0, show).forEach((ln, k) => ln.forEach(([st, t]) => { s += `<rect x="${20 + st / span * 780}" y="${10 + k * h}" width="${Math.max(1, t.d / span * 780 - 1)}" height="${Math.max(2, h - 2)}" fill="${cols[t.r]}"/>`; }));
      if (W > show) s += `<text x="800" y="195" text-anchor="end" style="font:11px Inter;fill:var(--mute)">showing 16 of ${W} workers</text>`;
      b.querySelector('svg').innerHTML = s;
      const fm = x => x < 120 ? Math.round(x) + ' s' : x < 7200 ? (x / 60).toFixed(1) + ' min' : (x / 3600).toFixed(1) + ' h';
      $('k-1').textContent = fm(seq); $('k-p').textContent = fm(span); $('k-t').textContent = SD.fmt(tasks);
      $('o-l').textContent = ': ' + $('l').value + ' min'; $('o-c').textContent = ': ' + C + ' s'; $('o-w').textContent = ': ' + W; $('o-r').textContent = ': ' + R;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('vt-flow', box => SD.stepper(box, {
    title: 'A video through the transcoding pipeline', h: 380, w: 880,
    nodes: [
      { id: 'up', label: 'Upload', sub: 'original in storage', kind: 'db', x: 90, y: 90, w: 150, badge: 'above' },
      { id: 'sp', label: 'Splitter', sub: 'probe, keyframe chunks', kind: 'svc', x: 310, y: 90, w: 170, badge: 'above' },
      { id: 'sch', label: 'DAG scheduler', kind: 'svc', x: 560, y: 90, w: 150, badge: 'above' },
      { id: 'w', label: 'Encode workers', sub: 'spot / GPU fleet', kind: 'svc', x: 780, y: 200, w: 160 },
      { id: 'pk', label: 'Packager', sub: 'HLS / DASH manifests', kind: 'svc', x: 560, y: 310, w: 170, badge: 'below' },
      { id: 'cdn', label: 'Storage + CDN', kind: 'cache', x: 310, y: 310, w: 150, badge: 'below' }
    ],
    edges: [['up', 'sp'], ['sp', 'sch'], ['sch', 'w'], ['w', 'pk'], ['pk', 'cdn']],
    scenarios: [
      { name: 'Transcode', intro: 'A DAG of small, retryable tasks.', steps: [
        { from: 'up', to: 'sp', msg: 'new upload: 20 min, 4K, 1.8 GB', text: 'The original is stored durably first. A probe reads codec, resolution, frame rate, audio tracks.' },
        { from: 'sp', to: 'sch', msg: '120 chunks of 10 s (keyframe aligned)', text: 'The splitter cuts the video at keyframes so each chunk decodes on its own. Audio is handled as a separate track.' },
        { from: 'sch', to: 'w', msg: '600 tasks: 120 chunks × 5 renditions', state: { w: '600 tasks in parallel' }, text: 'The scheduler builds a DAG: encode tasks first, then per-rendition stitching, then packaging. Tasks run on a large pool of cheap (often spot) machines.' },
        { from: 'w', to: 'pk', msg: 'encoded chunks per rendition', text: 'When all chunks of a rendition finish, they are concatenated and checked (duration, audio sync).' },
        { from: 'pk', to: 'cdn', msg: 'segments + master playlist', res: true, text: 'The packager writes streaming segments and manifests (HLS and DASH). The video is playable; the lowest renditions can be published first so it is watchable sooner.' }
      ] },
      { name: 'Worker lost', intro: 'Small tasks make failures cheap.', steps: [
        { at: 'w', msg: 'spot machine reclaimed mid-task', bad: true, text: 'A cheap spot instance disappears while encoding chunk 47 at 1080p.' },
        { from: 'sch', to: 'w', msg: 'lease expired → retry chunk 47 1080p', text: 'Each task has a lease; when it expires, the task is retried elsewhere. Outputs are written to deterministic keys, so retries are idempotent.' },
        { from: 'w', to: 'pk', msg: 'chunk 47 done (13 s lost)', res: true, text: 'Only one 10-second chunk was redone, not the whole 20-minute video.' }
      ] }
    ]
  }));

  /* ================= Live streaming ================= */
  SD.register('ls-latency', box => {
    const fig = SD.frame(box, 'Where live-stream delay comes from', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Delivery</span><select id="m"><option value="hls">Classic HLS / DASH</option><option value="ll">Low-latency HLS / CMAF</option><option value="rtc">WebRTC</option></select></label>
      <label><span>Segment length<output id="o-s"></output></span><input type="range" id="s" min="1" max="10" value="6"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 130" role="img" aria-label="Latency breakdown"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-t">0</b><span>glass-to-glass delay</span></div><div class="kpi"><b id="k-sc">0</b><span>viewers per origin (with CDN)</span></div><div class="kpi"><b id="k-c">0</b><span>relative delivery cost</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const m = $('m').value, S = +$('s').value;
      const parts = m === 'rtc' ? [['Capture + encode', 0.1], ['Ingest', 0.05], ['SFU routing', 0.05], ['Jitter buffer', 0.15]]
        : m === 'll' ? [['Capture + encode', 0.3], ['Ingest', 0.2], ['Transcode', 0.5], ['Partial segments', 0.5], ['CDN', 0.3], ['Player buffer (3 parts)', 1.5]]
        : [['Capture + encode', 0.3], ['Ingest', 0.2], ['Transcode', 1], ['Segment fill', S], ['CDN + playlist poll', 1], ['Player buffer (3 segments)', 3 * S]];
      const tot = parts.reduce((a, p) => a + p[1], 0), cols = ['#59636e', '#2f5fd0', '#7a4fd6', '#0f8b8d', '#b0870b', '#e8251a'];
      let x = 20, s = '';
      parts.forEach(([l, v], i) => { const w = v / Math.max(tot, 1) * 780; s += `<rect x="${x}" y="20" width="${w}" height="40" fill="${cols[i % 6]}"/>`; if (w > 60) s += `<text x="${x + 6}" y="45" style="font:600 11px Inter;fill:#fff">${l}</text>`; s += `<rect x="${20 + (i % 3) * 265}" y="${76 + Math.floor(i / 3) * 20}" width="10" height="10" fill="${cols[i % 6]}"/><text x="${36 + (i % 3) * 265}" y="${85 + Math.floor(i / 3) * 20}" style="font:11px Inter;fill:var(--mute)">${l}: ${v < 1 ? Math.round(v * 1000) + ' ms' : v.toFixed(1) + ' s'}</text>`; x += w; });
      b.querySelector('svg').innerHTML = s;
      $('k-t').textContent = tot < 1 ? Math.round(tot * 1000) + ' ms' : tot.toFixed(1) + ' s';
      $('k-sc').textContent = m === 'rtc' ? 'thousands (SFU fan-out)' : 'millions'; $('k-c').textContent = m === 'rtc' ? 'high' : m === 'll' ? 'medium' : 'low';
      $('o-s').textContent = ': ' + S + ' s';
      $('msg').textContent = m === 'hls' ? 'Classic HTTP streaming: the player waits for whole segments and keeps three in its buffer. Very cheap and scales to millions through ordinary CDNs, but delay is 15 to 30 seconds. Shorter segments help but cost more requests and worse compression.'
        : m === 'll' ? 'Low-latency HLS / CMAF publishes small parts of a segment as they are encoded, and the player requests them before they finish. Still uses CDNs, so it scales; delay of 2 to 5 seconds suits sports and live shopping.'
        : 'WebRTC sends media over UDP through media servers with tiny buffers. Under half a second, needed for interaction (auctions, co-streaming), but every viewer needs a stateful server connection, so it costs far more at large scale.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('ls-flow', box => SD.stepper(box, {
    title: 'From a streamer\'s camera to a million viewers', h: 380, w: 880,
    nodes: [
      { id: 'br', label: 'Broadcaster', sub: 'OBS / phone', kind: 'client', x: 80, y: 90, w: 140, badge: 'above' },
      { id: 'in', label: 'Ingest', sub: 'RTMP / SRT, nearest PoP', kind: 'edge', x: 290, y: 90, w: 170, badge: 'above' },
      { id: 'tx', label: 'Live transcoder', sub: 'ABR ladder', kind: 'svc', x: 530, y: 90, w: 160, badge: 'above' },
      { id: 'og', label: 'Origin + shield', sub: 'segments, playlists', kind: 'db', x: 760, y: 200, w: 170 },
      { id: 'cdn', label: 'CDN edges', kind: 'cache', x: 530, y: 300, w: 140, badge: 'below' },
      { id: 'v', label: 'Viewers', kind: 'client', x: 290, y: 300, w: 120, badge: 'below' }
    ],
    edges: [['br', 'in'], ['in', 'tx'], ['tx', 'og'], ['og', 'cdn'], ['cdn', 'v']],
    scenarios: [
      { name: 'Go live', intro: 'One upload stream becomes many renditions served by HTTP caches.', steps: [
        { from: 'br', to: 'in', msg: 'RTMP push, stream key, 6 Mbit/s 1080p', text: 'The broadcaster connects to the nearest ingest point. The stream key is authenticated; ingest checks bitrate and keyframe interval.' },
        { from: 'in', to: 'tx', msg: 'forward over private backbone', text: 'The stream is relayed to a transcoding region over the provider\'s own network, which is more reliable than the public internet.' },
        { from: 'tx', to: 'og', msg: '1080p/720p/480p/160p segments, every 2 s', state: { tx: 'real-time encode' }, text: 'Transcoders must keep up with real time. Each rendition is cut into segments (or parts) with aligned keyframes for clean switching.' },
        { from: 'og', to: 'cdn', msg: 'edges fetch new segments (request coalescing)', text: 'Many edges request the same new segment at once; an origin shield layer and request coalescing make the origin serve it only a few times.' },
        { from: 'cdn', to: 'v', msg: 'playlist refresh + segments', res: true, text: 'Players poll the playlist, fetch new segments, and switch renditions with bandwidth. A million viewers are a CDN problem, not an origin problem.' }
      ] },
      { name: 'Broadcaster network blips', intro: 'Keep the stream alive for viewers.', steps: [
        { at: 'br', msg: 'Wi-Fi drops for 4 s', bad: true, text: 'The broadcaster\'s upload stalls.' },
        { at: 'tx', msg: 'insert slate / hold last frame', text: 'The transcoder keeps producing segments (a "reconnecting" slate) so players don\'t error out.' },
        { from: 'br', to: 'in', msg: 'reconnect with same key', res: true, text: 'The encoder reconnects; the session resumes on the same channel. Big events also send a redundant backup stream to a second ingest.' }
      ] }
    ]
  }));

  /* ================= Order management ================= */
  SD.register('om-states', box => {
    const fig = SD.frame(box, 'An order is a state machine', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const ST = { CREATED: [100, 40], PAYMENT_PENDING: [280, 40], PAID: [460, 40], PACKED: [640, 40], SHIPPED: [640, 140], DELIVERED: [640, 240], RETURNED: [460, 240], CANCELLED: [100, 140], PAYMENT_FAILED: [280, 140] };
    const T = { CREATED: { pay: 'PAYMENT_PENDING', cancel: 'CANCELLED' }, PAYMENT_PENDING: { 'payment ok': 'PAID', 'payment fails': 'PAYMENT_FAILED' }, PAYMENT_FAILED: { pay: 'PAYMENT_PENDING', cancel: 'CANCELLED' }, PAID: { pack: 'PACKED', cancel: 'CANCELLED' }, PACKED: { ship: 'SHIPPED' }, SHIPPED: { deliver: 'DELIVERED' }, DELIVERED: { return: 'RETURNED' } };
    const EV = ['pay', 'payment ok', 'payment fails', 'pack', 'ship', 'deliver', 'cancel', 'return'];
    b.innerHTML = `<div class="inrow">${EV.map(e => `<button class="vbtn" data-e="${e}">${e}</button>`).join('')}<button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 270" role="img" aria-label="Order states"></svg></div>
      <ol class="feed" id="log" style="align-content:start;max-height:160px;overflow:auto"></ol>`;
    const $ = id => b.querySelector('#' + id);
    let cur = 'CREATED', ver = 1;
    function draw() {
      let s = '';
      Object.entries(T).forEach(([a, m]) => Object.entries(m).forEach(([e, z]) => { const [x1, y1] = ST[a], [x2, y2] = ST[z]; s += `<line x1="${x1}" y1="${y1}" x2="${x2}" y2="${y2}" stroke="var(--line)" stroke-width="1.5"/>`; }));
      Object.entries(ST).forEach(([k, [x, y]]) => { const on = k === cur; s += `<rect x="${x - 75}" y="${y - 17}" width="150" height="34" rx="17" fill="${on ? 'var(--k-db)' : 'var(--panel2)'}" stroke="${on ? 'var(--k-db)' : 'var(--line)'}"/><text x="${x}" y="${y + 4}" text-anchor="middle" style="font:600 11px Inter;fill:${on ? '#fff' : 'var(--ink)'}">${k}</text>`; });
      b.querySelector('svg').innerHTML = s;
      b.querySelectorAll('[data-e]').forEach(btn => btn.classList.toggle('primary', !!(T[cur] || {})[btn.dataset.e]));
    }
    b.querySelectorAll('[data-e]').forEach(btn => btn.onclick = () => {
      const e = btn.dataset.e, nx = (T[cur] || {})[e];
      if (nx) { $('log').innerHTML = `<li class="new">v${ver} → v${ver + 1}: ${cur} --${e}--> ${nx}  (UPDATE … WHERE state='${cur}' AND version=${ver})</li>` + $('log').innerHTML; cur = nx; ver++; }
      else $('log').innerHTML = `<li class="dup">Rejected "${e}" in state ${cur}: not an allowed transition. A late or duplicate event changes nothing.</li>` + $('log').innerHTML;
      draw();
    });
    $('reset').onclick = () => { cur = 'CREATED'; ver = 1; $('log').innerHTML = ''; draw(); };
    draw();
  });

  SD.register('om-flow', box => SD.stepper(box, {
    title: 'Placing an order as a saga', h: 380, w: 880,
    nodes: [
      { id: 'c', label: 'Checkout', kind: 'client', x: 80, y: 180, w: 110 },
      { id: 'om', label: 'Order service', sub: 'saga orchestrator', kind: 'svc', x: 300, y: 180, w: 170 },
      { id: 'inv', label: 'Inventory', sub: 'reservations', kind: 'svc', x: 560, y: 70, w: 150, badge: 'above' },
      { id: 'pay', label: 'Payments', kind: 'svc', x: 760, y: 180, w: 130 },
      { id: 'ful', label: 'Fulfilment', sub: 'warehouse', kind: 'svc', x: 560, y: 300, w: 150, badge: 'below' },
      { id: 'db', label: 'Orders DB', sub: 'state + outbox', kind: 'db', x: 300, y: 320, w: 150, badge: 'below' }
    ],
    edges: [['c', 'om'], ['om', 'inv'], ['om', 'pay'], ['om', 'ful'], ['om', 'db']],
    scenarios: [
      { name: 'Happy path', intro: 'Each step is a local transaction; the order service tracks progress.', steps: [
        { from: 'c', to: 'om', msg: 'place order (idempotency key)', text: 'The order is created in state CREATED with its lines and prices frozen at checkout time.' },
        { from: 'om', to: 'inv', msg: 'reserve 2 × SKU-88 for 15 min', state: { inv: 'reserved' }, text: 'Inventory holds the units so nobody else can buy them while payment runs.' },
        { from: 'om', to: 'pay', msg: 'charge ₹2,498 (key = order id)', text: 'Payment uses the order id as idempotency key, so a retry never double charges.' },
        { from: 'pay', to: 'om', msg: 'captured', state: { om: 'PAID' }, text: 'The order moves to PAID; the transition and an outbox event are written in one transaction.' },
        { from: 'om', to: 'ful', msg: 'OrderPaid → pick, pack, ship', res: true, text: 'Fulfilment consumes the event and reports PACKED, SHIPPED, DELIVERED back as events.' }
      ] },
      { name: 'Payment fails', intro: 'Undo earlier steps with compensations.', steps: [
        { from: 'om', to: 'inv', msg: 'reserve 2 × SKU-88', state: { inv: 'reserved' }, text: 'Inventory is reserved as before.' },
        { from: 'om', to: 'pay', msg: 'charge', bad: true, text: 'The card is declined (or payment times out and is later confirmed failed).' },
        { from: 'om', to: 'inv', msg: 'compensate: release reservation', state: { inv: 'released' }, text: 'The orchestrator runs the compensation for every completed step, in reverse.' },
        { from: 'om', to: 'c', msg: 'PAYMENT_FAILED: try another method', res: true, text: 'The order stays in a recoverable state; the customer can retry payment within the window.' }
      ] }
    ]
  }));

  /* ================= Inventory management ================= */
  SD.register('inv-holds', box => {
    const fig = SD.frame(box, 'Reservations with expiry', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="add">Shopper reserves 1</button><button class="vbtn" id="buy">Oldest reservation pays</button><button class="vbtn" id="tick">+5 minutes</button><button class="vbtn" id="recv">Warehouse receives 5</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 120" role="img" aria-label="Stock"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-oh">0</b><span>on hand</span></div><div class="kpi"><b id="k-r">0</b><span>reserved (holds)</span></div><div class="kpi" id="kk-a"><b id="k-a">0</b><span>available to sell</span></div><div class="kpi"><b id="k-t">0</b><span>clock</span></div></div>
      <ol class="feed" id="log" style="align-content:start;max-height:150px;overflow:auto"></ol>`;
    const $ = id => b.querySelector('#' + id);
    let onHand, holds, t, n;
    const log = (x, cls = 'new') => { $('log').innerHTML = `<li class="${cls}">${x}</li>` + $('log').innerHTML; };
    function draw() {
      const R = holds.length, A = onHand - R; let s = '';
      for (let i = 0; i < Math.max(onHand, 1); i++) { const x = 20 + i * 38, h = holds[i]; const col = i < R ? 'var(--k-queue)' : 'var(--k-cache)';
        if (i < onHand) s += `<rect x="${x}" y="20" width="32" height="50" rx="5" fill="${col}"/><text x="${x + 16}" y="${50}" text-anchor="middle" style="font:600 10px Inter;fill:#fff">${i < R ? (h.exp - t) + 'm' : ''}</text>`; }
      s += `<text x="20" y="100" style="font:12px Inter;fill:var(--mute)">Purple: held by a shopper (minutes left). Teal: free to sell.</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-oh').textContent = onHand; $('k-r').textContent = R; $('k-a').textContent = A; $('k-t').textContent = t + ' min'; $('kk-a').classList.toggle('hot', A === 0);
    }
    $('add').onclick = () => { if (onHand - holds.length <= 0) { log('Rejected: available is 0. The check and the hold are one atomic step (conditional update), so two shoppers can\'t take the last unit.', 'dup'); return; } n++; holds.push({ id: n, exp: t + 15 }); log(`Hold #${n} for 15 min (expires at ${t + 15} min).`); draw(); };
    $('buy').onclick = () => { const h = holds.shift(); if (!h) return; onHand--; log(`Hold #${h.id} paid: on hand −1, hold removed. Sold.`); draw(); };
    $('tick').onclick = () => { t += 5; const exp = holds.filter(h => h.exp <= t); holds = holds.filter(h => h.exp > t); exp.forEach(h => log(`Hold #${h.id} expired: unit returns to available.`)); draw(); };
    $('recv').onclick = () => { onHand += 5; log('Receipt from warehouse: on hand +5 (event from the warehouse system).'); draw(); };
    $('reset').onclick = () => { onHand = 6; holds = []; t = 0; n = 0; $('log').innerHTML = ''; draw(); };
    $('reset').onclick();
  });

  SD.register('inv-flow', box => SD.stepper(box, {
    title: 'Keeping availability right across warehouses and channels', h: 380, w: 880,
    nodes: [
      { id: 'wms', label: 'Warehouse systems', sub: 'receipts, picks, counts', kind: 'edge', x: 100, y: 90, w: 180, badge: 'above' },
      { id: 'inv', label: 'Inventory service', sub: 'ledger per SKU + location', kind: 'svc', x: 400, y: 90, w: 200, badge: 'above' },
      { id: 'db', label: 'Inventory DB', kind: 'db', x: 400, y: 290, w: 150, badge: 'below' },
      { id: 'av', label: 'Availability cache', sub: 'per SKU per region', kind: 'cache', x: 700, y: 90, w: 180, badge: 'above' },
      { id: 'shop', label: 'Website + marketplaces', kind: 'client', x: 700, y: 290, w: 190, badge: 'below' }
    ],
    edges: [['wms', 'inv'], ['inv', 'db'], ['inv', 'av'], ['av', 'shop'], ['shop', 'inv']],
    scenarios: [
      { name: 'Stock movement', intro: 'Movements are ledger entries; availability is derived.', steps: [
        { from: 'wms', to: 'inv', msg: 'receipt: +40 SKU-88 at Pune DC', text: 'Warehouse systems emit events for every physical movement: receipts, picks, damages, cycle counts.' },
        { from: 'inv', to: 'db', msg: 'append movement, update on-hand', text: 'Each movement is an immutable row (like a ledger); on-hand per SKU and location is updated in the same transaction. Event ids make replays harmless.' },
        { from: 'inv', to: 'av', msg: 'available = on hand − reserved − safety buffer', text: 'Availability per region is recomputed and pushed to a cache that product pages read. A safety buffer absorbs counting errors.' },
        { from: 'av', to: 'shop', msg: 'SKU-88: 37 available in West', res: true, text: 'Sales channels read availability, not raw stock. Marketplaces get updates through their APIs, rate-limited, with a bigger buffer because their updates lag.' }
      ] },
      { name: 'Count mismatch', intro: 'Physical reality wins.', steps: [
        { from: 'wms', to: 'inv', msg: 'cycle count: 35 found, system says 40', bad: true, text: 'Theft, damage or mis-picks make the system disagree with the shelf.' },
        { from: 'inv', to: 'db', msg: 'adjustment −5 (reason: count)', text: 'The difference is recorded as an adjustment movement, never by overwriting the number.' },
        { from: 'inv', to: 'av', msg: 'available drops; open orders re-checked', res: true, text: 'If orders now exceed stock, the system reallocates from another warehouse or flags orders for backorder.' }
      ] }
    ]
  }));
}
