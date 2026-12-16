/* Visuals for Arch 50 problems: video conferencing, food delivery, flash sale, stock exchange. */
{
  /* ================= Video conferencing ================= */
  SD.register('vc-topology', box => {
    const fig = SD.frame(box, 'Mesh vs SFU vs MCU', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Topology</span><select id="t"><option value="mesh">Mesh (peer to peer)</option><option value="sfu" selected>SFU (forwarding server)</option><option value="mcu">MCU (mixing server)</option></select></label>
      <label><span>Participants with camera on<output id="o-n"></output></span><input type="range" id="n" min="2" max="25" value="6"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 260" role="img" aria-label="Topology"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-up">0</b><span>upload per participant</span></div><div class="kpi"><b id="k-down">0</b><span>download per participant</span></div><div class="kpi"><b id="k-srv">0</b><span>server work</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const t = $('t').value, n = +$('n').value, R = 1.5; // Mbit/s per HD stream
      const cx = 410, cy = 130, r = 105, pts = Array.from({ length: n }, (_, i) => [cx + r * Math.cos(i / n * 2 * Math.PI - Math.PI / 2) * 1.6, cy + r * Math.sin(i / n * 2 * Math.PI - Math.PI / 2)]);
      let s = '';
      if (t === 'mesh') pts.forEach((p, i) => pts.forEach((q, j) => { if (j > i) s += `<line x1="${p[0]}" y1="${p[1]}" x2="${q[0]}" y2="${q[1]}" stroke="var(--k-queue)" stroke-opacity=".45"/>`; }));
      else { pts.forEach(p => { s += `<line x1="${p[0]}" y1="${p[1]}" x2="${cx}" y2="${cy}" stroke="var(--k-queue)" stroke-width="${t === 'sfu' ? 1 + Math.min(4, n / 4) : 1.5}"/>`; }); s += `<rect x="${cx - 45}" y="${cy - 20}" width="90" height="40" rx="8" fill="var(--k-edge)"/><text x="${cx}" y="${cy + 5}" text-anchor="middle" style="font:600 12px Inter;fill:#fff">${t.toUpperCase()}</text>`; }
      pts.forEach((p, i) => { s += `<circle cx="${p[0]}" cy="${p[1]}" r="14" fill="var(--k-db)"/><text x="${p[0]}" y="${p[1] + 4}" text-anchor="middle" style="font:600 10px Inter;fill:#fff">${i + 1}</text>`; });
      b.querySelector('svg').innerHTML = s;
      let up, down, srv;
      if (t === 'mesh') { up = (n - 1) * R; down = (n - 1) * R; srv = 'none (signalling only)'; }
      else if (t === 'sfu') { up = R * 1.6; down = Math.min(n - 1, 9) * R * 0.5 + R; srv = 'forwards ' + SD.fmt(n * (n - 1)) + ' streams, no decoding'; }
      else { up = R; down = R * 1.2; srv = 'decodes ' + n + ', mixes, encodes ' + n + ' (CPU heavy)'; }
      $('k-up').textContent = up.toFixed(1) + ' Mbit/s'; $('k-down').textContent = down.toFixed(1) + ' Mbit/s'; $('k-srv').textContent = srv; $('o-n').textContent = ': ' + n;
      $('k-up').parentElement.classList.toggle('hot', up > 5);
      $('msg').textContent = t === 'mesh' ? `Each person sends their video to every other person: ${n - 1} uploads. Fine for 2 to 4 people; home upload links give out beyond that.` : t === 'sfu' ? 'Each person uploads once (simulcast: 3 qualities). The SFU forwards a suitable quality of each stream to each receiver: small thumbnails for most, high quality for the active speaker. Cheap on servers, scales to large calls. The standard choice.' : 'The server decodes every stream and mixes one composite video per receiver. Lowest client load (good for weak devices or phone dial-in) but very expensive and adds latency.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('vc-flow', box => SD.stepper(box, {
    title: 'Joining a call', h: 360,
    nodes: [
      { id: 'a', label: 'Asha\'s browser', kind: 'client', x: 90, y: 90, w: 150, badge: 'above' },
      { id: 'sig', label: 'Signalling', sub: 'WebSocket', kind: 'svc', x: 340, y: 90, w: 150, badge: 'above' },
      { id: 'stun', label: 'STUN / TURN', sub: 'NAT traversal', kind: 'edge', x: 340, y: 280, w: 160, badge: 'below' },
      { id: 'sfu', label: 'SFU (Mumbai)', sub: 'media router', kind: 'edge', x: 620, y: 190, w: 160 },
      { id: 'b', label: 'Ben\'s app', kind: 'client', x: 870, y: 190, w: 120, badge: 'above' }
    ],
    edges: [['a', 'sig'], ['a', 'stun'], ['a', 'sfu'], ['sig', 'sfu'], ['sfu', 'b'], ['b', 'sig']],
    scenarios: [
      { name: 'Join and publish', intro: 'Control over signalling, media over UDP to the nearest media server.', steps: [
        { from: 'a', to: 'sig', msg: 'join room 88 (token)', text: 'The client authenticates and joins the room. The room service picks an SFU near the participants (or the one already hosting the room).' },
        { from: 'sig', to: 'a', msg: 'SFU address, codecs, ICE servers', text: 'Signalling exchanges session descriptions (SDP): codecs, encryption keys, network candidates.' },
        { from: 'a', to: 'stun', msg: 'what is my public address?', text: 'Behind home routers, the client learns its public address from STUN. If direct UDP is blocked, it relays through TURN over UDP or TCP 443.' },
        { from: 'a', to: 'sfu', msg: 'DTLS-SRTP: send simulcast 180p/360p/720p', state: { sfu: 'receiving 3 layers from Asha' }, text: 'Media flows over encrypted RTP. The browser sends three qualities of the same camera feed.' },
        { from: 'sfu', to: 'b', msg: 'forward 720p (Asha is speaking)', res: true, text: 'The SFU forwards to each receiver the layer that fits their bandwidth and layout. It doesn\'t decode video, so one server handles many calls.' }
      ] },
      { name: 'Bad network', intro: 'Adapt rather than freeze.', steps: [
        { at: 'b', msg: 'packet loss 8%, bandwidth drops', bad: true, text: 'Ben moves to a weak mobile network.' },
        { from: 'b', to: 'sfu', msg: 'RTCP feedback: loss, estimated bandwidth', text: 'Receivers report loss and bandwidth estimates continuously.' },
        { at: 'sfu', msg: 'switch Ben to 180p layer', state: { sfu: 'Ben gets 180p' }, text: 'The SFU switches the layer it forwards to Ben only; others keep 720p. Lost packets are retransmitted (NACK) or concealed; audio gets priority.' },
        { at: 'b', msg: 'video degrades, audio stays clear', res: true, text: 'Audio matters most: if bandwidth gets very low, video pauses and audio continues.' }
      ] }
    ]
  }));

  /* ================= Food delivery ================= */
  SD.register('fd-flow', box => SD.stepper(box, {
    title: 'An order from tap to doorstep', h: 380,
    nodes: [
      { id: 'c', label: 'Customer', kind: 'client', x: 80, y: 80, w: 110, badge: 'above' },
      { id: 'o', label: 'Order service', sub: 'state machine', kind: 'svc', x: 300, y: 80, w: 160, badge: 'above' },
      { id: 'r', label: 'Restaurant tablet', kind: 'client', x: 560, y: 80, w: 160, badge: 'above' },
      { id: 'd', label: 'Dispatch', sub: 'batching + ETA', kind: 'svc', x: 300, y: 240, w: 150 },
      { id: 'loc', label: 'Courier locations', kind: 'cache', x: 560, y: 240, w: 170 },
      { id: 'k', label: 'Courier', kind: 'client', x: 840, y: 240, w: 110 },
      { id: 'ev', label: 'Order events', kind: 'queue', x: 80, y: 320, w: 140, badge: 'below' }
    ],
    edges: [['c', 'o'], ['o', 'r'], ['o', 'd'], ['d', 'loc'], ['d', 'k'], ['k', 'loc'], ['o', 'ev']],
    scenarios: [
      { name: 'Place and deliver', intro: 'Three parties, one order state machine.', steps: [
        { from: 'c', to: 'o', msg: 'place order, pay (idempotency key)', state: { o: 'PLACED' }, text: 'Menu and prices are checked, payment is authorised, the order is stored.' },
        { from: 'o', to: 'r', msg: 'new order, prep estimate?', text: 'The restaurant gets the order on its tablet and confirms with a preparation time.' },
        { from: 'r', to: 'o', msg: 'accepted, ready in 18 min', state: { o: 'ACCEPTED' }, text: 'Now the system knows when food will be ready.' },
        { from: 'o', to: 'd', msg: 'dispatch: ready at 19:42', text: 'Dispatch doesn\'t assign a courier immediately: it times the assignment so the courier arrives as the food is ready, not 15 minutes early.' },
        { from: 'd', to: 'loc', msg: 'couriers near restaurant + on-route', text: 'It considers idle couriers and couriers already carrying an order nearby (batching two orders on one trip).' },
        { from: 'd', to: 'k', msg: 'offer: pick up 19:41', text: 'The best courier by total delay gets an offer with a timeout.' },
        { from: 'k', to: 'loc', msg: 'live location every 5 s', state: { o: 'PICKED_UP' }, text: 'The courier accepts, picks up, and streams location.' },
        { from: 'o', to: 'ev', msg: 'DELIVERED', res: true, state: { o: 'DELIVERED' }, text: 'Each state change is an event: notifications, ETA updates for the customer, payouts and analytics all consume it.' }
      ] },
      { name: 'Restaurant doesn\'t respond', intro: 'Timeouts drive the state machine too.', steps: [
        { from: 'o', to: 'r', msg: 'new order', text: 'The order is sent.' },
        { at: 'r', msg: 'no answer for 5 min', bad: true, text: 'The tablet is offline or staff are busy.' },
        { from: 'o', to: 'r', msg: 'automated phone call', text: 'Escalation: a call to the restaurant.' },
        { from: 'o', to: 'c', msg: 'cancelled, refund issued', res: true, state: { o: 'CANCELLED' }, text: 'After a deadline the order is cancelled, the payment authorisation voided, and the customer told. Every state has a timeout and an owner.' }
      ] }
    ]
  }));

  SD.register('fd-capacity', box => {
    const fig = SD.frame(box, 'How many couriers at dinner peak?', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Orders per hour in the city at peak<output id="o-q"></output></span><input type="range" id="q" min="500" max="50000" step="500" value="12000"></label>
      <label><span>Courier time per order (to restaurant, wait, deliver)<output id="o-t"></output></span><input type="range" id="t" min="15" max="60" value="32"></label>
      <label><span>Orders batched per trip<output id="o-b"></output></span><input type="range" id="b" min="1" max="2" step=".1" value="1.2"></label>
      <label><span>Target courier utilisation<output id="o-u"></output></span><input type="range" id="u" min="50" max="95" value="75"></label></div>
      <div class="kpis"><div class="kpi hot"><b id="k-c">0</b><span>couriers needed on shift</span></div><div class="kpi"><b id="k-l">0</b><span>location updates per second (every 5 s)</span></div><div class="kpi"><b id="k-d">0</b><span>dispatch decisions per second</span></div></div>
      <p class="note">Little's law: couriers busy = orders per hour × hours per order. Divide by target utilisation for slack; batching cuts the time per order. Too high a utilisation makes waits explode, so peaks need incentives (surge pay) to bring more couriers online.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const Q = +$('q').value, T = +$('t').value, B = +$('b').value, U = +$('u').value / 100;
      const busy = Q * (T / 60) / B, need = Math.ceil(busy / U);
      $('k-c').textContent = SD.fmt(need); $('k-l').textContent = SD.fmt(Math.round(need / 5)); $('k-d').textContent = (Q / 3600).toFixed(1);
      $('o-q').textContent = ': ' + SD.fmt(Q); $('o-t').textContent = ': ' + T + ' min'; $('o-b').textContent = ': ' + B.toFixed(1); $('o-u').textContent = ': ' + $('u').value + '%';
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= Flash sale ================= */
  SD.register('flash-funnel', box => {
    const fig = SD.frame(box, 'Filtering a flash-sale crowd layer by layer', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Users hitting "Buy" in the first minute<output id="o-u"></output></span><input type="range" id="u" min="5" max="7.3" step=".1" value="6.7"></label>
      <label><span>Units in stock<output id="o-s"></output></span><input type="range" id="s" min="100" max="100000" step="100" value="10000"></label></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="cdn" checked> Static page + countdown on CDN</label><label class="chk"><input type="checkbox" id="bot" checked> Bot check and per-user limit</label><label class="chk"><input type="checkbox" id="gate" checked> In-memory stock gate</label><label class="chk"><input type="checkbox" id="q" checked> Order queue</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 250" role="img" aria-label="Funnel"></svg></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const U = 10 ** +$('u').value, S = +$('s').value, per = U / 60;
      let x = per * 20; // page refreshes per second incl. retries
      const rows = [['Requests reaching the site (incl. refreshes)', x]];
      if ($('cdn').checked) { x = per * 1.2; rows.push(['After CDN serves pages and countdown', x]); }
      if ($('bot').checked) { x = x * 0.6; rows.push(['After bot check and one try per user', x]); }
      if ($('gate').checked) { x = Math.min(x, S / 30); rows.push(['After stock gate (sold-out requests rejected in memory)', x]); }
      if ($('q').checked) { x = Math.min(x, 2000); rows.push(['Order writes per second to the database (queue drains at 2k/s)', x]); }
      const max = rows[0][1]; let s = '';
      rows.forEach(([l, v], i) => { const w = Math.max(3, Math.log10(v + 1) / Math.log10(max + 1) * 520), y = 15 + i * 46; s += `<text x="30" y="${y + 20}" style="font:12px Inter;fill:var(--ink)">${l}</text><rect x="30" y="${y + 26}" width="${w}" height="14" rx="3" fill="${i === rows.length - 1 ? 'var(--k-db)' : 'var(--k-queue)'}"/><text x="${40 + w}" y="${y + 38}" style="font:600 12px Inter;fill:var(--ink)">${SD.fmt(Math.round(v))}/s</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('o-u').textContent = ': ' + SD.fmt(Math.round(U)); $('o-s').textContent = ': ' + SD.fmt(S);
      const last = rows[rows.length - 1][1];
      $('msg').textContent = last > 5000 ? `The database would receive ${SD.fmt(Math.round(last))} writes per second for a hot row: it will fall over. Turn the layers back on.` : 'Each layer rejects or absorbs traffic as cheaply as possible, as early as possible. Only about as many requests as there are units ever reach the database, at a rate it can sustain.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  /* ================= Stock exchange ================= */
  SD.register('me-book', box => {
    const fig = SD.frame(box, 'A limit order book', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Side</span><select id="side"><option value="B">Buy</option><option value="S">Sell</option></select></label>
      <label><span>Type</span><select id="type"><option value="L">Limit</option><option value="M">Market</option></select></label>
      <label><span>Price (₹)<output id="o-p"></output></span><input type="range" id="p" min="95" max="105" step=".5" value="100.5"></label>
      <label><span>Quantity<output id="o-q"></output></span><input type="range" id="q" min="10" max="500" step="10" value="150"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Submit order</button><button class="vbtn" id="reset">Reset book</button></div>
      <div class="cols2"><div class="stage" style="padding:0"><svg viewBox="0 0 400 300" role="img" aria-label="Order book"></svg></div><ol class="feed" id="tr" style="align-content:start;max-height:300px;overflow:auto"></ol></div>
      <p class="note" id="msg">Orders match at the best price first, then by arrival time (price-time priority). A trade happens at the resting order's price.</p>`;
    const $ = id => b.querySelector('#' + id);
    let bids, asks, seq;
    function reset() { seq = 1; bids = [[100, 200], [99.5, 300], [99, 150], [98.5, 400]].map(([p, q]) => ({ p, q, id: seq++ })); asks = [[101, 100], [101.5, 250], [102, 300], [103, 200]].map(([p, q]) => ({ p, q, id: seq++ })); $('tr').innerHTML = ''; draw(); }
    function draw() {
      const lvl = (arr) => { const m = new Map(); arr.forEach(o => m.set(o.p, (m.get(o.p) || 0) + o.q)); return [...m.entries()]; };
      const A = lvl(asks).sort((a, c) => c[0] - a[0]).slice(-6), B = lvl(bids).sort((a, c) => c[0] - a[0]).slice(0, 6), max = Math.max(1, ...A.map(x => x[1]), ...B.map(x => x[1]));
      let s = `<text x="20" y="16" style="font:12px Inter;fill:var(--mute)">Asks (sell orders)</text>`;
      A.forEach(([p, q], i) => { const y = 24 + i * 20; s += `<rect x="${200}" y="${y}" width="${q / max * 180}" height="16" fill="#e8251a" opacity=".7"/><text x="120" y="${y + 13}" style="font:600 12px Inter;fill:#e8251a">₹${p.toFixed(1)}</text><text x="205" y="${y + 13}" style="font:11px Inter;fill:#fff">${q}</text>`; });
      const mid = 24 + 6 * 20 + 6; s += `<line x1="20" y1="${mid}" x2="380" y2="${mid}" stroke="var(--line)"/><text x="20" y="${mid + 16}" style="font:12px Inter;fill:var(--mute)">Bids (buy orders)</text>`;
      B.forEach(([p, q], i) => { const y = mid + 24 + i * 20; s += `<rect x="${200}" y="${y}" width="${q / max * 180}" height="16" fill="var(--k-cache)"/><text x="120" y="${y + 13}" style="font:600 12px Inter;fill:var(--k-cache)">₹${p.toFixed(1)}</text><text x="205" y="${y + 13}" style="font:11px Inter;fill:#fff">${q}</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('o-p').textContent = ': ₹' + (+$('p').value).toFixed(1); $('o-q').textContent = ': ' + $('q').value;
    }
    function submit() {
      const side = $('side').value, mkt = $('type').value === 'M', price = +$('p').value; let qty = +$('q').value; const trades = [];
      const book = side === 'B' ? asks : bids; book.sort((a, c) => side === 'B' ? (a.p - c.p || a.id - c.id) : (c.p - a.p || a.id - c.id));
      while (qty > 0 && book.length && (mkt || (side === 'B' ? book[0].p <= price : book[0].p >= price))) { const o = book[0], f = Math.min(qty, o.q); trades.push([o.p, f]); o.q -= f; qty -= f; if (!o.q) book.shift(); }
      trades.forEach(([p, f]) => { $('tr').innerHTML = `<li class="new">Trade ${f} @ ₹${p.toFixed(1)}</li>` + $('tr').innerHTML; });
      let m = trades.length ? `Matched ${trades.reduce((a, c) => a + c[1], 0)} across ${trades.length} price level(s). ` : 'No match. ';
      if (qty > 0) { if (mkt) m += `${qty} left unfilled (market orders never rest on the book).`; else { (side === 'B' ? bids : asks).push({ p: price, q: qty, id: seq++ }); m += `${qty} rests on the book at ₹${price.toFixed(1)} and waits.`; } }
      $('msg').textContent = m; draw();
    }
    $('go').onclick = submit; $('reset').onclick = reset; b.addEventListener('input', draw); reset();
  });

  SD.register('me-flow', box => SD.stepper(box, {
    title: 'Order path through an exchange', h: 360,
    nodes: [
      { id: 'br', label: 'Broker', kind: 'client', x: 80, y: 180, w: 110 },
      { id: 'gw', label: 'Order gateway', sub: 'FIX, auth', kind: 'edge', x: 260, y: 180, w: 150, badge: 'above' },
      { id: 'rk', label: 'Risk checks', sub: 'limits, margin', kind: 'svc', x: 460, y: 70, w: 150, badge: 'above' },
      { id: 'sq', label: 'Sequencer', sub: 'total order + journal', kind: 'queue', x: 460, y: 250, w: 170, badge: 'below' },
      { id: 'me', label: 'Matching engine', sub: 'single thread, in memory', kind: 'svc', x: 720, y: 180, w: 200, badge: 'above' },
      { id: 'md', label: 'Market data', sub: 'multicast', kind: 'edge', x: 720, y: 320, w: 160, badge: 'below' }
    ],
    edges: [['br', 'gw'], ['gw', 'rk'], ['rk', 'sq'], ['sq', 'me'], ['me', 'md'], ['me', 'gw']],
    scenarios: [
      { name: 'New order', intro: 'Determinism comes from one sequence and one thread per instrument.', steps: [
        { from: 'br', to: 'gw', msg: 'NewOrder BUY 150 INFY @ 100.5', text: 'The broker connects over FIX or a binary protocol. The gateway validates format and session.' },
        { from: 'gw', to: 'rk', msg: 'pre-trade risk', text: 'Checks: price bands, order size limits, the member\'s exposure and margin. Microseconds, in memory.' },
        { from: 'rk', to: 'sq', msg: 'assign seq 88,412,019', text: 'The sequencer gives every input a global sequence number and writes it to a replicated journal. This order is the single source of truth.' },
        { from: 'sq', to: 'me', msg: 'apply input 88,412,019', text: 'The matching engine for this instrument is a single thread processing inputs in sequence order, with the whole book in memory: no locks, deterministic.' },
        { at: 'me', msg: 'match 100 @ 100.0, rest 50 @ 100.5', state: { me: 'book updated' }, text: 'Price-time priority matching produces trades and a book update.' },
        { from: 'me', to: 'gw', msg: 'execution reports', text: 'Both sides get fills.' },
        { from: 'me', to: 'md', msg: 'trade + book delta', res: true, text: 'Market data goes out to everyone at the same time over multicast. End to end: tens of microseconds.' }
      ] },
      { name: 'Engine fails', intro: 'Replay the journal on a hot standby.', steps: [
        { at: 'me', msg: 'primary engine crashes', bad: true, state: { me: 'DOWN' }, text: 'The primary dies.' },
        { from: 'sq', to: 'me', msg: 'standby already applied same inputs', state: { me: 'STANDBY → PRIMARY' }, text: 'A standby has been consuming the same journal in the same order, so its book is identical (determinism).' },
        { at: 'me', msg: 'resume at seq 88,412,020', res: true, text: 'It takes over at the next sequence number; outputs already sent are de-duplicated by sequence. Recovery in milliseconds without losing or reordering an order.' }
      ] }
    ]
  }));
}
