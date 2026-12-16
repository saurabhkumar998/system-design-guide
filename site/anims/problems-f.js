/* Visuals for Arch 25 problems: video streaming, e-commerce, ticketing, payment gateway. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Video streaming ================= */
  SD.register('vs-pipeline', box => SD.stepper(box, {
    title: 'From upload to playback', h: 380,
    nodes: [
      { id: 'cr', label: 'Creator', kind: 'client', x: 80, y: 80, w: 110, badge: 'above' },
      { id: 'up', label: 'Upload service', sub: 'resumable chunks', kind: 'svc', x: 270, y: 80, w: 160, badge: 'above' },
      { id: 'raw', label: 'Raw store', kind: 'db', x: 480, y: 80, w: 120, h: 56, badge: 'above' },
      { id: 'tq', label: 'Transcode DAG', sub: 'segments in parallel', kind: 'queue', x: 690, y: 80, w: 180, badge: 'above' },
      { id: 'out', label: 'Encoded store', sub: 'HLS/DASH segments', kind: 'db', x: 690, y: 220, w: 180, h: 56 },
      { id: 'cdn', label: 'CDN edge', kind: 'cache', x: 480, y: 320, w: 130, badge: 'below' },
      { id: 'meta', label: 'Video metadata', kind: 'db', x: 270, y: 220, w: 150, h: 56 },
      { id: 'v', label: 'Viewer', sub: 'adaptive player', kind: 'client', x: 80, y: 320, w: 140, badge: 'below' }
    ],
    edges: [['cr', 'up'], ['up', 'raw'], ['raw', 'tq'], ['tq', 'out'], ['out', 'cdn'], ['cdn', 'v'], ['up', 'meta'], ['v', 'meta'], ['tq', 'meta']],
    scenarios: [
      { name: 'Upload and process', intro: 'Heavy work happens once, ahead of time.', steps: [
        { from: 'cr', to: 'up', msg: 'get signed upload URL', text: 'The app asks for an upload session; the file goes straight to object storage in resumable chunks, so a dropped connection resumes instead of restarting.' },
        { from: 'up', to: 'raw', msg: '4 GB original stored', state: { raw: 'original.mov' }, text: 'The original is stored durably.' },
        { from: 'up', to: 'meta', msg: 'video 77: processing', text: 'Metadata (title, owner, status) goes to the database.' },
        { from: 'raw', to: 'tq', msg: 'split into 10 s chunks', text: 'The original is split into chunks and a job graph fans out: each chunk is encoded into every rendition (240p to 4K, several codecs) in parallel on many machines.' },
        { from: 'tq', to: 'out', msg: 'segments + manifests', state: { out: '6 renditions × 400 segments' }, text: 'Encoded segments are packaged for HLS and DASH, with a manifest listing every rendition. Thumbnails and captions are produced too.' },
        { from: 'tq', to: 'meta', msg: 'video 77: ready', res: true, state: { meta: 'video 77 ready' }, text: 'The video is marked playable. A 10-minute video is ready in a few minutes because chunks encode in parallel.' }
      ] },
      { name: 'Play', intro: 'The player pulls small segments over plain HTTP from a nearby edge.', steps: [
        { from: 'v', to: 'meta', msg: 'GET /videos/77 → manifest URL', text: 'The app fetches metadata and a signed manifest URL.' },
        { from: 'v', to: 'cdn', msg: 'GET master.m3u8', text: 'The manifest lists renditions and their bitrates.' },
        { from: 'cdn', to: 'out', msg: 'miss → origin (rare)', text: 'Popular videos are already at the edge; long-tail ones are fetched from origin through a shield.' },
        { from: 'cdn', to: 'v', msg: 'seg_001 at 720p', text: 'The player measures download speed and buffer level after every segment.' },
        { at: 'v', msg: 'bandwidth dropped → 360p', res: true, state: { v: 'switching to 360p' }, text: 'It switches rendition at the next segment boundary, so the picture gets softer instead of freezing.' }
      ] }
    ]
  }));

  SD.register('vs-abr', box => {
    const fig = SD.frame(box, 'Adaptive bitrate player', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const LAD = [0.4, 0.8, 1.5, 3, 6]; const NAMES = ['240p', '360p', '480p', '720p', '1080p'];
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="go">Play</button><button class="vbtn danger" id="drop">Network drops for 8 s</button>
      <label class="chk"><input type="checkbox" id="abr" checked> Adaptive bitrate</label></div>
      <div class="vgrid"><label><span>Network bandwidth<output id="o-bw"></output></span><input type="range" id="bw" min="0.3" max="10" step=".1" value="5"></label></div>
      <canvas class="spark" height="140"></canvas>
      <div class="kpis"><div class="kpi"><b id="k-q">-</b><span>current quality</span></div><div class="kpi"><b id="k-b">0 s</b><span>buffer ahead</span></div><div class="kpi hot"><b id="k-s">0</b><span>stalls (spinner)</span></div></div>
      <p class="note">Purple: available bandwidth (Mbit/s). Teal: chosen bitrate. Without adaptation the player stays at 1080p and stalls whenever the network can't keep up; with it, quality drops for a while but playback continues.</p>`;
    const $ = id => b.querySelector('#' + id);
    let buf = 4, lvl = 3, t = 0, stalls = 0, stalled = false, drop = 0, timer = null; const hb = [], hr = [];
    function tick() {
      t += .5; const bw = drop > 0 ? .3 : +$('bw').value; if (drop > 0) drop -= .5;
      if ($('abr').checked) { const safe = bw * .8; let target = 0; LAD.forEach((r, i) => { if (r <= safe) target = i; }); if (buf < 4) target = Math.min(target, lvl - 1 < 0 ? 0 : lvl - 1); if (buf > 12 && target > lvl) target = lvl + 1; lvl = Math.max(0, Math.min(4, target)); } else lvl = 4;
      const rate = LAD[lvl]; buf += .5 * (bw / rate); // download adds seconds of video
      if (!stalled) buf -= .5; if (buf <= 0) { buf = 0; if (!stalled) { stalled = true; stalls++; } } else if (stalled && buf > 2) stalled = false;
      buf = Math.min(buf, 30);
      hb.push(bw); hr.push(rate); if (hb.length > 120) { hb.shift(); hr.shift(); }
      SD.spark(fig.querySelector('canvas'), [{ values: hb, color: '#7a4fd6' }, { values: hr, color: '#0f8b8d' }], { max: 10, len: 120, top: '10 Mbit/s' });
      $('k-q').textContent = stalled ? 'stalled' : NAMES[lvl]; $('k-b').textContent = buf.toFixed(1) + ' s'; $('k-s').textContent = stalls;
    }
    function labels() { $('o-bw').textContent = ': ' + (+$('bw').value).toFixed(1) + ' Mbit/s'; }
    $('go').onclick = () => { if (timer) { clearInterval(timer); timer = null; $('go').textContent = 'Play'; return; } timer = setInterval(tick, 250); $('go').textContent = 'Pause'; };
    $('drop').onclick = () => { drop = 8; };
    $('bw').addEventListener('input', labels); labels();
    SD.spark(fig.querySelector('canvas'), [{ values: [0], color: '#7a4fd6' }], { max: 10, len: 120, top: '10 Mbit/s' });
    autostop(fig, () => clearInterval(timer));
  });

  /* ================= E-commerce ================= */
  SD.register('ec-checkout', box => SD.stepper(box, {
    title: 'Checkout as a saga', h: 370,
    nodes: [
      { id: 'u', label: 'Shopper', kind: 'client', x: 80, y: 180, w: 110 },
      { id: 'o', label: 'Order service', sub: 'saga orchestrator', kind: 'svc', x: 280, y: 180, w: 170, badge: 'above' },
      { id: 'i', label: 'Inventory', kind: 'db', x: 560, y: 60, w: 140, h: 56, badge: 'above' },
      { id: 'p', label: 'Payments', kind: 'svc', x: 560, y: 180, w: 140 },
      { id: 's', label: 'Shipping', kind: 'svc', x: 560, y: 300, w: 140, badge: 'below' },
      { id: 'bus', label: 'Event bus', sub: 'outbox → Kafka', kind: 'queue', x: 820, y: 180, w: 160, badge: 'above' }
    ],
    edges: [['u', 'o'], ['o', 'i'], ['o', 'p'], ['o', 's'], ['o', 'bus']],
    scenarios: [
      { name: 'Happy path', intro: 'Each step is a local transaction; the orchestrator tracks progress.', steps: [
        { from: 'u', to: 'o', msg: 'POST /orders, Idempotency-Key k-8', state: { o: 'order 51: PENDING' }, text: 'The client sends the cart with an idempotency key; double-clicking "Place order" cannot create two orders.' },
        { from: 'o', to: 'i', msg: 'reserve 2 × SKU-9 for order 51', state: { i: 'reserved 2 (TTL 15 min)' }, text: 'Inventory reserves stock with a conditional decrement (available ≥ 2). The reservation expires if checkout never finishes.' },
        { from: 'o', to: 'p', msg: 'authorize ₹2,400', state: { p: 'authorized' }, text: 'Payment is authorised (money held, not yet taken).' },
        { from: 'o', to: 'bus', msg: 'OrderConfirmed (outbox)', state: { o: 'order 51: CONFIRMED' }, text: 'The order row and an outbox event are written in one transaction; a relay publishes it.' },
        { from: 'bus', to: 's', msg: 'create shipment', text: 'Shipping, email and analytics consume the event independently.' },
        { from: 'o', to: 'p', msg: 'capture on dispatch', res: true, state: { p: 'captured' }, text: 'Money is captured when the item ships, a common rule for physical goods.' }
      ] },
      { name: 'Payment fails', intro: 'Compensate the steps that already happened.', steps: [
        { from: 'o', to: 'i', msg: 'reserve 2 × SKU-9', state: { i: 'reserved 2' }, text: 'Stock is reserved.' },
        { from: 'o', to: 'p', msg: 'authorize', bad: true, state: { p: 'declined' }, text: 'The card is declined.' },
        { from: 'o', to: 'i', msg: 'compensate: release 2', state: { i: 'released' }, text: 'The orchestrator runs the compensating action for each completed step, in reverse order.' },
        { from: 'o', to: 'u', msg: 'order 51: PAYMENT_FAILED', res: true, state: { o: 'order 51: FAILED' }, text: 'The shopper can retry with another card. No distributed lock or two-phase commit was needed.' }
      ] }
    ]
  }));

  SD.register('ec-stock', box => {
    const fig = SD.frame(box, 'Flash sale: 100 units, many buyers', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Strategy</span><select id="s">
        <option value="naive">Read stock, then write stock - 1</option>
        <option value="lock">Row lock (SELECT … FOR UPDATE)</option>
        <option value="cas" selected>Atomic conditional decrement</option>
        <option value="redis">Pre-loaded counter in Redis, then async order</option></select></label>
      <label><span>Buyers clicking at once<output id="o-n"></output></span><input type="range" id="n" min="100" max="5000" step="100" value="1000"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Start sale</button></div>
      <div class="kpis"><div class="kpi"><b id="k-sold">0</b><span>orders accepted</span></div><div class="kpi hot"><b id="k-over">0</b><span>oversold</span></div><div class="kpi"><b id="k-t">0</b><span>time to sell out</span></div></div>
      <p class="note" id="msg">Pick a strategy and start the sale.</p>`;
    const $ = id => b.querySelector('#' + id);
    const info = {
      naive: [2, 'Two requests read "5 left" at the same time, both write 4: lost updates oversell the stock. Never do this.'],
      lock: [8, 'Correct, but every buyer queues on one hot row: throughput is limited to one transaction at a time on that row.'],
      cas: [1.5, 'UPDATE stock SET n = n - 1 WHERE sku = 9 AND n > 0, then check rows affected. Correct and short; the row is still hot, but each update is tiny.'],
      redis: [0.2, 'A Redis DECR gates entry in memory at huge rates; winners get a token and the order is written asynchronously. Correct as long as tokens are reconciled with the database.']
    };
    $('n').oninput = () => { $('o-n').textContent = ': ' + SD.fmt(+$('n').value); }; $('n').oninput();
    $('go').onclick = () => {
      const s = $('s').value, n = +$('n').value, [ms, txt] = info[s];
      const sold = s === 'naive' ? 100 + Math.round(n * (0.03 + Math.random() * 0.04)) : 100, over = sold - 100;
      $('k-sold').textContent = sold; $('k-over').textContent = over; $('k-t').textContent = Math.round(Math.min(n, 100 + (s === 'naive' ? n * .05 : 0)) * ms) + ' ms';
      $('k-over').parentElement.classList.toggle('hot', over > 0); $('msg').textContent = txt;
    };
  });

  /* ================= Ticketing ================= */
  SD.register('tk-flow', box => SD.stepper(box, {
    title: 'Booking a seat for a hot concert', h: 360,
    nodes: [
      { id: 'u', label: 'Fan', kind: 'client', x: 80, y: 180, w: 100 },
      { id: 'wr', label: 'Waiting room', sub: 'queue + tokens', kind: 'queue', x: 270, y: 180, w: 160, badge: 'above' },
      { id: 'bk', label: 'Booking service', kind: 'svc', x: 490, y: 180, w: 160, badge: 'above' },
      { id: 'h', label: 'Seat holds', sub: 'Redis, TTL 10 min', kind: 'cache', x: 490, y: 60, w: 180, badge: 'above' },
      { id: 'db', label: 'Bookings DB', sub: 'unique (event, seat)', kind: 'db', x: 760, y: 180, w: 180, h: 56, badge: 'above' },
      { id: 'pay', label: 'Payments', kind: 'svc', x: 490, y: 310, w: 140, badge: 'below' }
    ],
    edges: [['u', 'wr'], ['wr', 'bk'], ['bk', 'h'], ['bk', 'db'], ['bk', 'pay']],
    scenarios: [
      { name: 'Get a seat', intro: 'Admission control, then a short hold, then a durable booking.', steps: [
        { from: 'u', to: 'wr', msg: 'join at 10:00:00', state: { wr: 'position 48,210' }, text: '2 million fans arrive at once. A waiting room (served from the CDN) gives each a random or arrival-order position.' },
        { from: 'wr', to: 'bk', msg: 'admit 2,000 per minute with signed token', text: 'Fans are let in at the rate the booking system can handle; the token proves they waited.' },
        { from: 'bk', to: 'h', msg: 'SET seat:A12 fan-9 NX EX 600', state: { h: 'A12 held by fan-9' }, text: 'Holding a seat is an atomic "set if not exists" with a 10-minute expiry. Only one fan can win A12.' },
        { from: 'bk', to: 'pay', msg: 'charge ₹4,500, key hold-A12-fan-9', state: { pay: 'paid' }, text: 'The fan pays within the hold window; the idempotency key prevents double charges on retry.' },
        { from: 'bk', to: 'db', msg: 'INSERT booking (event, A12)', state: { db: 'A12 → fan-9' }, text: 'The booking is written with a unique constraint on (event, seat): the database is the final guard against double booking.' },
        { from: 'bk', to: 'u', msg: 'ticket issued', res: true, text: 'The hold is deleted and the ticket sent.' }
      ] },
      { name: 'Hold expires', intro: 'Abandoned seats return to the pool automatically.', steps: [
        { from: 'bk', to: 'h', msg: 'fan-3 holds B7', state: { h: 'B7 held by fan-3' }, text: 'Fan 3 holds seat B7 and then gets distracted.' },
        { at: 'h', msg: '10 minutes pass: key expires', bad: true, state: { h: 'B7 free' }, text: 'The TTL expires; no clean-up job needed.' },
        { from: 'bk', to: 'h', msg: 'fan-12: SET seat:B7 NX → OK', res: true, state: { h: 'B7 held by fan-12' }, text: 'Another fan gets it. If fan 3\'s payment arrives late, booking fails on the hold check and the payment is refunded automatically.' }
      ] }
    ]
  }));

  SD.register('tk-rush', box => {
    const fig = SD.frame(box, 'Seat map during the rush', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="go">Open sales</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="vgrid"><label><span>Fans admitted per second<output id="o-r"></output></span><input type="range" id="r" min="1" max="40" value="8"></label>
      <label><span>Share who abandon a hold<output id="o-a"></output></span><input type="range" id="a" min="0" max="80" value="30"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Seat map"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-f">0</b><span>free</span></div><div class="kpi"><b id="k-h">0</b><span>held</span></div><div class="kpi"><b id="k-s">0</b><span>sold</span></div><div class="kpi hot"><b id="k-c">0</b><span>hold attempts that lost a race</span></div></div>
      <p class="note">Grey: free. Amber: held (10-second TTL here). Blue: sold. Many fans aim for the best seats at the front, so most races happen there; holds that expire put seats back.</p>`;
    const $ = id => b.querySelector('#' + id);
    const R = 8, C = 30; let seats, t, timer = null, lost = 0;
    function reset() { seats = Array.from({ length: R * C }, () => ({ s: 'f', until: 0, ab: false })); t = 0; lost = 0; draw(); }
    function tick() {
      t += .25;
      seats.forEach(x => { if (x.s === 'h' && t >= x.until) { if (x.ab) x.s = 'f'; else x.s = 's'; } });
      const n = Math.round(+$('r').value / 4 + Math.random());
      for (let i = 0; i < n; i++) {
        const row = Math.min(R - 1, Math.floor(Math.random() ** 2 * R)), col = Math.floor(Math.random() * C), x = seats[row * C + col];
        if (x.s !== 'f') { lost++; const alt = seats.find(y => y.s === 'f'); if (!alt) continue; take(alt); } else take(x);
      }
      draw(); if (!seats.some(x => x.s !== 's')) stop();
    }
    function take(x) { const ab = Math.random() * 100 < +$('a').value; x.s = 'h'; x.ab = ab; x.until = t + (ab ? 10 : 2 + Math.random() * 6); }
    function draw() {
      let s = '<text x="410" y="16" text-anchor="middle" style="font:12px Inter;fill:var(--mute)">STAGE</text>';
      seats.forEach((x, i) => { const r = Math.floor(i / C), c = i % C; s += `<rect x="${40 + c * 25}" y="${28 + r * 24}" width="20" height="18" rx="4" fill="${x.s === 'f' ? 'var(--line)' : x.s === 'h' ? '#e0a100' : 'var(--k-db)'}"/>`; });
      b.querySelector('svg').innerHTML = s;
      $('k-f').textContent = seats.filter(x => x.s === 'f').length; $('k-h').textContent = seats.filter(x => x.s === 'h').length; $('k-s').textContent = seats.filter(x => x.s === 's').length; $('k-c').textContent = SD.fmt(lost);
      $('o-r').textContent = ': ' + $('r').value; $('o-a').textContent = ': ' + $('a').value + '%';
    }
    function stop() { clearInterval(timer); timer = null; $('go').textContent = 'Open sales'; }
    $('go').onclick = () => { if (timer) return stop(); timer = setInterval(tick, 250); $('go').textContent = 'Pause'; };
    $('reset').onclick = () => { stop(); reset(); };
    b.addEventListener('input', draw);
    reset(); autostop(fig, () => clearInterval(timer));
  });

  /* ================= Payment gateway ================= */
  SD.register('pg-flow', box => SD.stepper(box, {
    title: 'A card payment through a payment gateway', h: 380,
    nodes: [
      { id: 'm', label: 'Merchant server', kind: 'client', x: 90, y: 180, w: 150 },
      { id: 'api', label: 'Payments API', sub: 'idempotency', kind: 'svc', x: 300, y: 180, w: 150, badge: 'above' },
      { id: 'db', label: 'Payments DB', sub: 'state machine', kind: 'db', x: 300, y: 320, w: 160, h: 56, badge: 'below' },
      { id: 'rt', label: 'Router', sub: 'pick acquirer', kind: 'svc', x: 520, y: 180, w: 130 },
      { id: 'net', label: 'Card network', sub: 'acquirer → issuer', kind: 'edge', x: 760, y: 180, w: 180, badge: 'above' },
      { id: 'led', label: 'Ledger', sub: 'double entry', kind: 'db', x: 560, y: 320, w: 140, h: 56, badge: 'below' },
      { id: 'wh', label: 'Webhooks', kind: 'queue', x: 300, y: 50, w: 130, badge: 'above' }
    ],
    edges: [['m', 'api'], ['api', 'db'], ['api', 'rt'], ['rt', 'net'], ['api', 'led'], ['api', 'wh'], ['wh', 'm']],
    scenarios: [
      { name: 'Authorize and capture', intro: 'Every step is recorded before and after talking to the outside world.', steps: [
        { from: 'm', to: 'api', msg: 'POST /payments ₹1,999, Idempotency-Key o-51', text: 'The merchant\'s server (never the browser) creates the payment. Card details were collected by the gateway\'s own form and replaced with a token, so the merchant never touches card numbers.' },
        { from: 'api', to: 'db', msg: 'INSERT pay_9 CREATED (key o-51)', state: { db: 'pay_9 CREATED' }, text: 'The idempotency key is stored with the request; a retry with the same key returns this same payment.' },
        { from: 'api', to: 'rt', msg: 'authorize pay_9', state: { db: 'pay_9 AUTH_PENDING' }, text: 'State moves to AUTH_PENDING before calling out, so a crash leaves a trail to reconcile.' },
        { from: 'rt', to: 'net', msg: 'ISO 8583 auth via acquirer', text: 'The router picks an acquirer (cost, success rate) and sends the authorisation through the card network to the issuing bank.' },
        { from: 'net', to: 'api', msg: 'approved, auth code 8H2K', state: { db: 'pay_9 AUTHORIZED' }, text: 'The issuer holds the money on the customer\'s card.' },
        { from: 'api', to: 'led', msg: 'capture: debit customer, credit merchant (−fee)', state: { led: 'balanced entries' }, text: 'On capture, the ledger records immutable, balanced double-entry lines.' },
        { from: 'api', to: 'wh', msg: 'payment.succeeded', res: true, text: 'The merchant is told through a signed webhook, retried until acknowledged.' }
      ] },
      { name: 'Timeout: unknown outcome', intro: 'The hardest case: you don\'t know if the money moved.', steps: [
        { from: 'rt', to: 'net', msg: 'authorize pay_10', state: { db: 'pay_10 AUTH_PENDING' }, text: 'The request goes out.' },
        { at: 'net', msg: 'no reply in 30 s', bad: true, text: 'The network times out. The issuer may or may not have approved it.' },
        { at: 'api', msg: 'do NOT blindly retry as new', state: { db: 'pay_10 UNKNOWN' }, text: 'Retrying as a fresh authorisation could charge twice. The payment is marked UNKNOWN; the merchant sees "processing".' },
        { from: 'rt', to: 'net', msg: 'status inquiry / reversal', text: 'A reconciler queries the acquirer for that transaction reference, or sends a reversal to void any hold.' },
        { from: 'api', to: 'wh', msg: 'final state', res: true, state: { db: 'pay_10 FAILED (reversed)' }, text: 'Once settled one way or the other, the state is final and the merchant is notified. Nightly settlement files from acquirers are matched against the ledger to catch anything left.' }
      ] }
    ]
  }));

  SD.register('pg-ledger', box => {
    const fig = SD.frame(box, 'Double-entry ledger', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" data-a="cap">Capture ₹1,000 (fee 2%)</button><button class="vbtn" data-a="ref">Refund ₹300</button><button class="vbtn" data-a="pay">Pay out merchant balance</button><button class="vbtn danger" data-a="bad">Buggy single-sided write</button></div>
      <div class="cols2"><div><table><thead><tr><th>Account</th><th style="text-align:right">Balance (₹)</th></tr></thead><tbody id="bal"></tbody></table><p class="note" id="sum"></p></div><ol class="feed" id="log" style="align-content:start;max-height:260px;overflow:auto"></ol></div>`;
    const acct = { 'Customer funds receivable': 0, 'Merchant payable': 0, 'Fee revenue': 0, 'Bank (cash out)': 0 };
    const entries = [];
    const post = (desc, lines) => { lines.forEach(([a, v]) => acct[a] += v); entries.unshift({ desc, lines }); draw(); };
    function draw() {
      b.querySelector('#bal').innerHTML = Object.entries(acct).map(([k, v]) => `<tr><td>${k}</td><td style="text-align:right">${v.toFixed(0)}</td></tr>`).join('');
      const total = Object.values(acct).reduce((a, c) => a + c, 0);
      b.querySelector('#sum').innerHTML = Math.abs(total) < 1e-9 ? 'Sum of all balances: <b>0</b>. Every entry has equal debits and credits, so money is never created or lost.' : `<b style="color:var(--red)">Sum of all balances: ${total.toFixed(0)}</b>. The books don't balance: a single-sided write created money from nothing. Reconciliation would flag this immediately.`;
      b.querySelector('#log').innerHTML = entries.slice(0, 12).map(e => `<li class="${e.lines.reduce((a, c) => a + c[1], 0) ? 'dup' : 'new'}"><b>${e.desc}</b><br>${e.lines.map(([a, v]) => `${v > 0 ? 'debit' : 'credit'} ${a} ${Math.abs(v)}`).join('<br>')}</li>`).join('');
    }
    b.querySelectorAll('[data-a]').forEach(btn => btn.onclick = () => {
      const a = btn.dataset.a;
      if (a === 'cap') post('Capture ₹1,000', [['Customer funds receivable', 1000], ['Merchant payable', -980], ['Fee revenue', -20]]);
      if (a === 'ref') post('Refund ₹300', [['Merchant payable', 300], ['Customer funds receivable', -300]]);
      if (a === 'pay') { const owed = -acct['Merchant payable']; if (owed > 0) post('Payout ₹' + owed.toFixed(0), [['Merchant payable', owed], ['Bank (cash out)', -owed]]); }
      if (a === 'bad') post('Bug: credit merchant only', [['Merchant payable', -500]]);
    });
    draw();
  });
}
