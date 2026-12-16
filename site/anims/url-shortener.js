/* Visuals for the URL shortener problem page. */
{
  SD.register('url-write', box => SD.stepper(box, {
    title: 'Write path: creating a short link', h: 360,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 90, w: 110 },
      { id: 'lb', label: 'Load balancer', kind: 'edge', x: 260, y: 90, w: 130 },
      { id: 'a', label: 'Link service', sub: 'holds an ID block', kind: 'svc', x: 470, y: 90, w: 150, badge: 'above' },
      { id: 'z', label: 'ID coordinator', sub: 'hands out ranges', kind: 'queue', x: 470, y: 280, w: 150 },
      { id: 'd', label: 'Links table', sub: 'key-value, by code', kind: 'db', x: 720, y: 90, w: 150, h: 60, badge: 'below' },
      { id: 'k', label: 'Kafka', sub: 'link-created events', kind: 'queue', x: 720, y: 280, w: 140 }
    ],
    edges: [['c', 'lb'], ['lb', 'a'], ['a', 'z'], ['a', 'd'], ['a', 'k']],
    state: { a: 'block 41,000,000–41,999,999\nnext = 41,203,117' },
    scenarios: [
      { name: 'Normal create', intro: 'Each link service instance owns a block of a million IDs, so creating a link needs no coordination.', steps: [
        { from: 'c', to: 'lb', msg: 'POST /v1/links', text: 'The client sends the long URL, with an Idempotency-Key header so a retry cannot create two links.' },
        { from: 'lb', to: 'a', msg: 'route', text: 'The load balancer picks any healthy link service instance. Instances are stateless apart from their ID block.' },
        { at: 'a', msg: 'id 41,203,117 → "k3Tq9Zb"', state: { a: 'block 41,000,000–41,999,999\nnext = 41,203,118' }, hot: ['a'], text: 'The service takes the next ID from its block in memory, scrambles it so codes are not sequential, and encodes it in base62. No network call.' },
        { from: 'a', to: 'd', msg: 'PUT k3Tq9Zb IF NOT EXISTS', state: { d: 'k3Tq9Zb → https://…' }, text: 'It writes the row with a conditional put. The condition never fails for generated codes, but it guards against bugs and custom aliases.' },
        { from: 'd', to: 'a', msg: 'ok', res: true, text: 'The write is acknowledged by a quorum of replicas.' },
        { from: 'a', to: 'k', msg: 'link-created', text: 'An event is published for analytics and abuse scanning. This happens after the write and does not block the reply.' },
        { from: 'a', to: 'c', msg: '201 sho.rt/k3Tq9Zb', res: true, text: 'The client gets its short URL. The whole path is one database write, typically under 20 ms.' }
      ] },
      { name: 'Block used up', intro: 'When an instance runs out of IDs, it leases a new block from the coordinator.', steps: [
        { at: 'a', msg: 'block 80% used', state: { a: 'block 41,000,000–41,999,999\nnext = 41,800,000' }, hot: ['a'], text: 'The instance notices its block is 80% used, well before it runs out.' },
        { from: 'a', to: 'z', msg: 'lease next range', text: 'It asks the coordinator for a new range in the background. The coordinator is a row in a strongly consistent store (or a ZooKeeper or etcd counter) incremented atomically.' },
        { from: 'z', to: 'a', msg: '97,000,000–97,999,999', res: true, state: { z: 'next free = 98,000,000' }, text: 'The coordinator hands out the next unused million IDs and moves its counter. This happens once per million links per instance.' },
        { at: 'a', msg: 'switch blocks', state: { a: 'block 97,000,000–97,999,999\nnext = 97,000,000' }, text: 'When the old block runs out, the instance switches to the new one with no pause.' },
        { at: 'a', msg: 'crash loses the rest of a block', bad: true, text: 'If the instance crashes, the unused part of its block is never handed out. That wastes some IDs, which is fine: 7 characters give 3.5 trillion codes.' }
      ] },
      { name: 'Custom alias taken', intro: 'A user asks for a vanity alias that someone else already owns.', steps: [
        { from: 'c', to: 'lb', msg: 'POST alias=sale', text: 'The client asks for sho.rt/sale.' },
        { from: 'lb', to: 'a', msg: 'route', text: 'Routed to any instance.' },
        { from: 'a', to: 'd', msg: 'PUT sale IF NOT EXISTS', text: 'The service tries a conditional put on the alias. No separate "check, then write" step, which could race.' },
        { from: 'd', to: 'a', msg: 'condition failed', res: true, bad: true, text: 'The key already exists, so the database rejects the write atomically.' },
        { from: 'a', to: 'c', msg: '409 Conflict', res: true, bad: true, text: 'The client is told the alias is taken and can try another.' }
      ] }
    ]
  }));

  SD.register('url-read', box => SD.stepper(box, {
    title: 'Read path: following a short link', h: 380,
    nodes: [
      { id: 'c', label: 'Browser', kind: 'client', x: 80, y: 110, w: 110 },
      { id: 'e', label: 'CDN edge', kind: 'edge', x: 250, y: 110, w: 120 },
      { id: 's', label: 'Redirect service', sub: 'Bloom filter in memory', kind: 'svc', x: 460, y: 110, w: 170, badge: 'above' },
      { id: 'r', label: 'Cache', sub: 'Redis cluster', kind: 'cache', x: 720, y: 60, w: 140 },
      { id: 'd', label: 'Links table', kind: 'db', x: 720, y: 200, w: 140, h: 60 },
      { id: 'k', label: 'Kafka', sub: 'click events', kind: 'queue', x: 460, y: 310, w: 140 }
    ],
    edges: [['c', 'e'], ['e', 's'], ['s', 'r'], ['s', 'd'], ['s', 'k']],
    scenarios: [
      { name: 'Cache hit', intro: 'Most redirects are for recent, popular links, which sit in the cache.', steps: [
        { from: 'c', to: 'e', msg: 'GET /k3Tq9Zb', text: 'The browser requests the short link. DNS sends it to the nearest edge.' },
        { from: 'e', to: 's', msg: 'forward', text: 'Redirects are not cached at the edge here (we want every click counted), so the edge forwards it.' },
        { from: 's', to: 'r', msg: 'GET k3Tq9Zb', text: 'The redirect service looks the code up in Redis.' },
        { from: 'r', to: 's', msg: 'https://…', res: true, text: 'Hit, in under a millisecond.' },
        { from: 's', to: 'k', msg: 'click event', text: 'A click event goes to Kafka without waiting for an acknowledgement on the user\'s path.' },
        { from: 's', to: 'c', msg: '302 Location: …', res: true, text: 'The browser receives a 302 and goes to the long URL. Server time is a few milliseconds.' }
      ] },
      { name: 'Cache miss', intro: 'An older link is not in the cache, so the service reads the database and fills the cache.', steps: [
        { from: 'c', to: 'e', msg: 'GET /Zx81bQa', text: 'A link from two years ago is clicked.' },
        { from: 'e', to: 's', msg: 'forward', text: 'Forwarded to the redirect service.' },
        { from: 's', to: 'r', msg: 'GET Zx81bQa', text: 'Cache lookup.' },
        { from: 'r', to: 's', msg: 'miss', res: true, bad: true, text: 'Miss.' },
        { from: 's', to: 'd', msg: 'GET Zx81bQa', text: 'A single-key read from the links table, routed to the right partition by the code.' },
        { from: 'd', to: 's', msg: 'row', res: true, text: 'The row comes back. The service checks that it has not expired.' },
        { from: 's', to: 'r', msg: 'SET TTL 24h', text: 'The result is cached so later clicks hit.' },
        { from: 's', to: 'c', msg: '302 Location: …', res: true, text: 'Redirect sent.' }
      ] },
      { name: 'Unknown code', intro: 'Bots scan random codes. The Bloom filter stops them before the cache or database.', steps: [
        { from: 'c', to: 'e', msg: 'GET /aaaaaab', bad: true, text: 'A scanner requests a code that was never created.' },
        { from: 'e', to: 's', msg: 'forward', text: 'Forwarded.' },
        { at: 's', msg: 'Bloom filter: definitely absent', state: { s: 'bit 1,882,301 = 0' }, hot: ['s'], text: 'The in-memory Bloom filter of all issued codes says the code is definitely absent.' },
        { from: 's', to: 'c', msg: '404', res: true, bad: true, text: 'The service returns 404 without touching the cache or database. Repeated scanning also trips the rate limiter.' }
      ] }
    ]
  }));

  SD.register('url-estimate', box => {
    const fig = SD.frame(box, 'Estimation calculator', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const f = [['w', 'New links per day', 100e6], ['r', 'Reads per write', 100], ['y', 'Years kept', 5], ['s', 'Bytes per stored link', 500], ['pk', 'Peak to average', 3], ['hd', 'Days of links kept hot in cache', 7], ['cs', 'Bytes per cached entry', 200]];
    b.innerHTML = `<div class="vgrid">${f.map(([id, l, v]) => `<label>${l}<input id="${id}" type="number" min="0" value="${v}"></label>`).join('')}</div>
      <div class="kpis"><div class="kpi"><b id="o-wq"></b><span>writes per second, peak</span></div><div class="kpi hot"><b id="o-rq"></b><span>reads per second, peak</span></div><div class="kpi"><b id="o-n"></b><span>links stored</span></div><div class="kpi"><b id="o-st"></b><span>storage with 3 replicas</span></div><div class="kpi"><b id="o-c"></b><span>cache memory</span></div><div class="kpi"><b id="o-l"></b><span>code length needed (base62)</span></div></div>
      <div class="work" id="work"></div>`;
    const $ = s => b.querySelector('#' + s);
    function calc() {
      const v = Object.fromEntries(f.map(([id]) => [id, Math.max(0, +$(id).value || 0)]));
      const wq = v.w / 86400, rq = wq * v.r, n = v.w * 365 * v.y, st = n * v.s, cache = v.w * v.hd * v.cs;
      let L = 1; while (62 ** L < n) L++;
      $('o-wq').textContent = SD.fmt(wq * v.pk);
      $('o-rq').textContent = SD.fmt(rq * v.pk);
      $('o-n').textContent = SD.fmt(n);
      $('o-st').textContent = SD.bytes(st * 3);
      $('o-c').textContent = SD.bytes(cache);
      $('o-l').textContent = L + ' chars';
      $('work').textContent =
        `writes  = ${SD.fmt(v.w)} / 86,400 s ≈ ${SD.fmt(wq)}/s average, ×${v.pk} ≈ ${SD.fmt(wq * v.pk)}/s peak\n` +
        `reads   = ${SD.fmt(wq)} × ${v.r} ≈ ${SD.fmt(rq)}/s average, ≈ ${SD.fmt(rq * v.pk)}/s peak\n` +
        `links   = ${SD.fmt(v.w)} × 365 × ${v.y} ≈ ${SD.fmt(n)}\n` +
        `storage = ${SD.fmt(n)} × ${v.s} B ≈ ${SD.bytes(st)}, ×3 replicas ≈ ${SD.bytes(st * 3)}\n` +
        `cache   = ${SD.fmt(v.w)} × ${v.hd} days × ${v.cs} B ≈ ${SD.bytes(cache)}\n` +
        `codes   = 62^${L} ≈ ${SD.fmt(62 ** L)} ≥ ${SD.fmt(n)} needed (${(n / 62 ** L * 100).toFixed(1)}% used)`;
    }
    b.addEventListener('input', calc); calc();
  });

  SD.register('url-codes', box => {
    const fig = SD.frame(box, 'From counter to short code', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Counter value (the ID from the block)<input id="id" type="number" min="0" value="41203117"></label><label>Scramble the ID first<select id="sc"><option value="1" selected>Yes: multiply by a secret odd number mod 62⁷</option><option value="0">No: encode the raw counter</option></select></label></div>
      <div class="inrow"><button class="vbtn" id="nx">Next 5 IDs</button></div>
      <div class="work" id="work"></div>
      <p class="note">Without scrambling, neighbouring IDs give neighbouring codes, so anyone can walk the code space and count your links. Multiplying by a number with no common factor with 62⁷ is a one-to-one mapping, so codes never collide. It hides the order, but it is not encryption.</p>`;
    const $ = s => b.querySelector('#' + s);
    const A = '0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ';
    const N = 62n ** 7n, P = 2654435761n, O = 1234567891n;
    const enc = x => { let s = ''; for (let k = 0; k < 7; k++) { s = A[Number(x % 62n)] + s; x /= 62n; } return s; };
    function show() {
      const id = BigInt(Math.max(0, Math.floor(+$('id').value || 0))) % N, sc = $('sc').value === '1';
      const rows = [];
      for (let k = 0n; k < 5n; k++) {
        const x = (id + k) % N, y = sc ? (x * P + O) % N : x;
        rows.push(`${String(x).padStart(14)}  →  ${sc ? String(y).padStart(14) + '  →  ' : ''}${enc(y)}`);
      }
      const dig = []; let y = sc ? (id * P + O) % N : id; const y0 = y;
      for (let k = 0; k < 7; k++) { dig.unshift(`${y % 62n}`); y /= 62n; }
      $('work').textContent = `${sc ? 'counter        →  scrambled      →  code' : 'counter        →  code'}\n${rows.join('\n')}\n\nbase62 digits of ${y0}: [${dig.join(', ')}] → "${enc(y0)}"\nalphabet: 0-9 = 0..9, a-z = 10..35, A-Z = 36..61`;
    }
    $('nx').onclick = () => { $('id').value = +$('id').value + 5; show(); };
    b.addEventListener('input', show); show();
  });
}
