/* Visuals for the caching concept page. */
{
  const base = [
    { id: 'c', label: 'Client', kind: 'client', x: 90, y: 150, w: 120 },
    { id: 's', label: 'App service', sub: 'stateless', kind: 'svc', x: 330, y: 150, w: 140 },
    { id: 'r', label: 'Cache', sub: 'Redis', kind: 'cache', x: 610, y: 70, w: 130, badge: 'above' },
    { id: 'd', label: 'Database', sub: 'source of truth', kind: 'db', x: 610, y: 240, w: 140, h: 60 }
  ];
  const edges = [['c', 's'], ['s', 'r'], ['s', 'd']];

  SD.register('cache-aside-read', box => SD.stepper(box, {
    title: 'Cache-aside: one read, hit and miss', h: 330, nodes: base, edges,
    state: { r: 'user:7 = Ana' },
    scenarios: [
      { name: 'Cache hit', intro: 'The key is already in the cache, so the database is never touched.', steps: [
        { from: 'c', to: 's', msg: 'GET /users/7', text: 'The client asks the service for user 7.' },
        { from: 's', to: 'r', msg: 'GET user:7', text: 'The service checks the cache first, using a key built from the request.' },
        { from: 'r', to: 's', msg: 'Ana (hit)', res: true, text: 'Hit. The cache answers from memory in well under a millisecond.' },
        { from: 's', to: 'c', msg: '200 OK', res: true, text: 'The service returns the data. Total time is about one network hop plus a memory read.' }
      ] },
      { name: 'Cache miss', intro: 'The key is missing, so the service reads the database and fills the cache for next time.', steps: [
        { from: 'c', to: 's', msg: 'GET /users/42', text: 'The client asks for user 42, which nobody has read recently.' },
        { from: 's', to: 'r', msg: 'GET user:42', text: 'The service checks the cache.' },
        { from: 'r', to: 's', msg: 'null (miss)', res: true, bad: true, text: 'Miss. The cache has nothing for this key.' },
        { from: 's', to: 'd', msg: 'SELECT … id=42', text: 'The service falls back to the database, which is slower (a few milliseconds, more under load).' },
        { from: 'd', to: 's', msg: 'row: Raj', res: true, text: 'The database returns the row.' },
        { from: 's', to: 'r', msg: 'SET user:42 TTL 10m', state: { r: 'user:7 = Ana\nuser:42 = Raj' }, hot: ['r'], text: 'The service writes the value into the cache with a time to live (TTL), so the copy expires on its own.' },
        { from: 's', to: 'c', msg: '200 OK', res: true, text: 'The client gets its answer. The next read of user 42 is a hit.' }
      ] },
      { name: 'Write, then invalidate', intro: 'On a write, update the database first and then delete the cached copy. Deleting is safer than overwriting.', steps: [
        { from: 'c', to: 's', msg: 'PUT /users/7 name=Ann', text: 'The client renames user 7.' },
        { from: 's', to: 'd', msg: 'UPDATE users …', text: 'The service writes the database first, because it is the source of truth.' },
        { from: 'd', to: 's', msg: 'committed', res: true, text: 'The write commits.' },
        { from: 's', to: 'r', msg: 'DEL user:7', state: { r: '(user:7 deleted)' }, hot: ['r'], text: 'The service deletes the cache key instead of writing the new value. Two racing writers cannot leave the older value behind this way.' },
        { from: 's', to: 'c', msg: '200 OK', res: true, text: 'Done. The next read misses once and loads the fresh row.' }
      ] }
    ]
  }));

  SD.register('cache-write-strategies', box => SD.stepper(box, {
    title: 'Three ways to handle writes', h: 330, nodes: base, edges,
    scenarios: [
      { name: 'Write-through', intro: 'Every write goes to the cache and the database together, before the client hears back.', steps: [
        { from: 'c', to: 's', msg: 'PUT cart:9', text: 'A client updates its cart.' },
        { from: 's', to: 'r', msg: 'SET cart:9', state: { r: 'cart:9 = v2' }, text: 'The cache is updated.' },
        { from: 's', to: 'd', msg: 'UPDATE cart 9', state: { d: 'cart 9 = v2' }, text: 'The database is updated in the same request.' },
        { from: 'd', to: 's', msg: 'ok', res: true, text: 'Both copies agree.' },
        { from: 's', to: 'c', msg: '200 OK', res: true, text: 'The client waits for both writes, so writes are slower, but reads right after are always fresh.' }
      ] },
      { name: 'Write-back', intro: 'Writes land in the cache only. The database is updated later, in batches.', steps: [
        { from: 'c', to: 's', msg: 'PUT counter:5 +1', text: 'A client bumps a view counter.' },
        { from: 's', to: 'r', msg: 'INCR counter:5', state: { r: 'counter:5 = 1,001 (dirty)' }, text: 'The cache takes the write and marks the entry dirty.' },
        { from: 's', to: 'c', msg: '200 OK', res: true, text: 'The client is answered at once. Writes are as fast as the cache.' },
        { at: 'r', msg: 'flush every 5 s', text: 'A background job collects dirty entries.' },
        { from: 'r', to: 'd', msg: 'batch UPDATE', state: { r: 'counter:5 = 1,001', d: 'counter 5 = 1,001' }, text: 'Many increments become one database write. If the cache node dies before this flush, those writes are lost.', bad: true }
      ] },
      { name: 'Write-around', intro: 'Writes skip the cache. Only reads fill it.', steps: [
        { from: 'c', to: 's', msg: 'POST /logs', text: 'A client writes data that is rarely read back soon, such as an audit log.' },
        { from: 's', to: 'd', msg: 'INSERT …', state: { d: 'log row stored' }, text: 'The write goes straight to the database.' },
        { from: 'd', to: 's', msg: 'ok', res: true, text: 'Nothing was written to the cache, so it stays full of data that is actually read.' },
        { from: 's', to: 'c', msg: '201', res: true, text: 'The first read of this row will miss. That is the price for not filling the cache with write-only data.' }
      ] }
    ]
  }));

  const herd = [
    { id: 'a', label: 'Request A', kind: 'client', x: 90, y: 50, w: 120, h: 42 },
    { id: 'b', label: 'Request B', kind: 'client', x: 90, y: 150, w: 120, h: 42 },
    { id: 'c', label: 'Request C', kind: 'client', x: 90, y: 250, w: 120, h: 42 },
    { id: 'r', label: 'Cache', sub: 'hot key expired', kind: 'cache', x: 400, y: 70, w: 150, badge: 'above' },
    { id: 'd', label: 'Database', kind: 'db', x: 680, y: 210, w: 140, h: 60 }
  ];
  SD.register('cache-stampede', box => SD.stepper(box, {
    title: 'Thundering herd on a hot key', h: 320, nodes: herd,
    edges: [['a', 'r'], ['b', 'r'], ['c', 'r'], ['a', 'd'], ['b', 'd'], ['c', 'd'], ['r', 'd']],
    scenarios: [
      { name: 'No protection', intro: 'A popular key expires. Every request that arrives before it is refilled goes to the database.', steps: [
        { at: 'r', msg: 'TTL ends: home:feed', state: { r: '(empty)' }, hot: ['r'], text: 'The cached home feed, read 5,000 times a second, expires.' },
        { from: 'a', to: 'd', msg: 'miss → query', bad: true, text: 'Request A misses and queries the database.' },
        { from: 'b', to: 'd', msg: 'miss → query', bad: true, text: 'Request B arrives 2 ms later. A has not refilled the cache yet, so B queries too.' },
        { from: 'c', to: 'd', msg: 'miss → query', bad: true, state: { d: '3 identical queries\n(×1000s in reality)' }, hot: ['d'], text: 'So does C, and thousands more. The database gets the same expensive query thousands of times and slows down, which makes the window longer.' }
      ] },
      { name: 'Single flight (lock or lease)', intro: 'Only the first miss is allowed to rebuild the value. Everyone else waits briefly or gets the old copy.', steps: [
        { at: 'r', msg: 'TTL ends: home:feed', state: { r: '(empty)' }, hot: ['r'], text: 'The same hot key expires.' },
        { from: 'a', to: 'r', msg: 'SET lock NX', state: { r: 'lock held by A' }, text: 'Request A takes a short lock on the key (SET … NX with a 2 s expiry) or receives a lease token.' },
        { from: 'a', to: 'd', msg: 'one query', text: 'Only A queries the database.' },
        { from: 'b', to: 'r', msg: 'lock busy → wait', text: 'B sees the lock and waits 20 to 50 ms, or is served the stale copy if one was kept.' },
        { from: 'c', to: 'r', msg: 'lock busy → wait', text: 'C does the same.' },
        { from: 'a', to: 'r', msg: 'SET home:feed', state: { r: 'home:feed (fresh)', d: '1 query total' }, text: 'A fills the cache and releases the lock. B and C retry and hit. The database saw one query instead of thousands.' }
      ] }
    ]
  }));

  const race = [
    { id: 'a', label: 'Reader A', kind: 'client', x: 90, y: 70, w: 120 },
    { id: 'b', label: 'Writer B', kind: 'client', x: 90, y: 250, w: 120 },
    { id: 'r', label: 'Cache', kind: 'cache', x: 420, y: 70, w: 130, badge: 'above' },
    { id: 'd', label: 'Database', kind: 'db', x: 680, y: 220, w: 140, h: 60 }
  ];
  SD.register('cache-race', box => SD.stepper(box, {
    title: 'The stale-set race, and how leases fix it', h: 330, nodes: race,
    edges: [['a', 'r'], ['a', 'd'], ['b', 'd'], ['b', 'r']],
    state: { d: 'price = 100' },
    scenarios: [
      { name: 'The race', intro: 'Cache-aside with delete-on-write still has one narrow race. A slow reader can put an old value back after the writer deleted it.', steps: [
        { from: 'a', to: 'r', msg: 'GET price', bad: true, text: 'Reader A misses.' },
        { from: 'a', to: 'd', msg: 'SELECT', state: { a: 'holds 100' }, text: 'A reads 100 from the database, then pauses (GC pause, slow network).' },
        { from: 'b', to: 'd', msg: 'UPDATE 120', state: { d: 'price = 120' }, text: 'Writer B updates the price to 120.' },
        { from: 'b', to: 'r', msg: 'DEL price', text: 'B deletes the cache key. Nothing is cached, so this delete changes nothing.' },
        { from: 'a', to: 'r', msg: 'SET price=100', bad: true, state: { r: 'price = 100 (stale!)' }, hot: ['r'], text: 'A wakes up and writes its old value. The cache now says 100 while the database says 120, until the TTL runs out.' }
      ] },
      { name: 'With leases', intro: 'On a miss the cache hands out a lease token. A delete cancels outstanding tokens, and a set with a cancelled token is rejected.', steps: [
        { from: 'a', to: 'r', msg: 'GET price', text: 'Reader A misses.' },
        { from: 'r', to: 'a', msg: 'miss + lease #7', res: true, state: { r: 'lease #7 open' }, text: 'The cache returns a lease token with the miss.' },
        { from: 'a', to: 'd', msg: 'SELECT', state: { a: 'holds 100' }, text: 'A reads 100 and pauses.' },
        { from: 'b', to: 'd', msg: 'UPDATE 120', state: { d: 'price = 120' }, text: 'Writer B updates the database.' },
        { from: 'b', to: 'r', msg: 'DEL price', state: { r: 'lease #7 cancelled' }, text: 'The delete cancels lease 7.' },
        { from: 'a', to: 'r', msg: 'SET price=100 #7', bad: true, state: { r: 'SET rejected' }, hot: ['r'], text: 'A tries to set with lease 7. The cache refuses it. The next reader misses and loads 120.' }
      ] }
    ]
  }));

  /* Live simulator: Zipf traffic over 1,000 keys, LRU cache with TTL. */
  SD.register('cache-sim', box => {
    const fig = SD.frame(box, 'Cache simulator: hit ratio, TTL, stampedes', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Traffic<output id="o-rps"></output></span><input type="range" id="rps" min="200" max="5000" step="100" value="1500"></label>
      <label><span>Cache size (keys of 1,000)<output id="o-cap"></output></span><input type="range" id="cap" min="10" max="1000" step="10" value="200"></label>
      <label><span>TTL<output id="o-ttl"></output></span><input type="range" id="ttl" min="3" max="40" value="15"></label>
      <label><span>Skew (how hot the top keys are)<output id="o-sk"></output></span><input type="range" id="sk" min="0.5" max="1.4" step="0.1" value="1"></label>
      <label><span>Database query time<output id="o-lat"></output></span><input type="range" id="lat" min="1" max="10" value="3"></label>
      <div style="display:grid;gap:8px;align-content:center"><label class="chk"><input type="checkbox" id="co"> Single flight on a miss</label><label class="chk"><input type="checkbox" id="ji"> Add ±30% TTL jitter</label></div>
    </div>
    <div class="inrow"><button class="vbtn primary" id="run">Pause</button><button class="vbtn danger" id="cold">Restart cache (cold)</button><button class="vbtn danger" id="hot">Expire the hottest key</button></div>
    <div class="kpis"><div class="kpi"><b id="k-hit">0%</b><span>hit ratio, last 2 s</span></div><div class="kpi hot"><b id="k-db">0</b><span>database queries per second</span></div><div class="kpi"><b id="k-lat">0</b><span>average read latency</span></div><div class="kpi"><b id="k-n">0</b><span>keys in cache</span></div></div>
    <canvas class="spark" aria-label="Database queries per second over the last 20 seconds"></canvas>
    <div class="legend"><span><i style="background:var(--red)"></i>Database queries per second</span><span><i style="background:var(--blue)"></i>Hit ratio (scaled to the same height)</span><span>Window: last 20 simulated seconds. One tick is 100 ms.</span></div>
    <p class="note">Try this: press <b>Restart cache</b> with jitter off and wait one TTL. The keys loaded together expire together, and you get a second spike (an avalanche). Turn jitter on and repeat. Then raise traffic, press <b>Expire the hottest key</b>, and compare with single flight on.</p>`;
    const $ = id => b.querySelector('#' + id);
    const K = 1000; let cdf = [];
    function buildCdf() { const s = +$('sk').value; let sum = 0; const w = []; for (let k = 1; k <= K; k++) { w.push(1 / k ** s); sum += 1 / k ** s; } let acc = 0; cdf = w.map(x => (acc += x / sum)); }
    function pick() { const u = Math.random(); let lo = 0, hi = K - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < u) lo = m + 1; else hi = m; } return lo; }
    let cache = new Map(), inflight = new Map(), now = 0, hist = [], hitH = [], win = [];
    function tick() {
      now++;
      const ttl = +$('ttl').value * 10, cap = +$('cap').value, lat = +$('lat').value, co = $('co').checked, ji = $('ji').checked;
      for (const [k, t] of inflight) if (t <= now) {
        inflight.delete(k); cache.delete(k);
        cache.set(k, now + Math.round(ttl * (ji ? 0.7 + Math.random() * 0.6 : 1)));
        while (cache.size > cap) cache.delete(cache.keys().next().value);
      }
      const n = Math.round(+$('rps').value / 10); let hits = 0, db = 0;
      for (let j = 0; j < n; j++) {
        const k = pick(), e = cache.get(k);
        if (e !== undefined && e > now) { hits++; cache.delete(k); cache.set(k, e); continue; }
        if (e !== undefined) cache.delete(k);
        if (co && inflight.has(k)) continue;
        db++;
        if (!inflight.has(k)) inflight.set(k, now + lat);
      }
      win.push([hits, n, db]); if (win.length > 20) win.shift();
      hist.push(db * 10); hitH.push(n ? hits / n : 0); if (hist.length > 200) { hist.shift(); hitH.shift(); }
      const H = win.reduce((a, x) => a + x[0], 0), T = win.reduce((a, x) => a + x[1], 0), D = win.reduce((a, x) => a + x[2], 0);
      const hr = T ? H / T : 0;
      $('k-hit').textContent = (hr * 100).toFixed(1) + '%';
      $('k-db').textContent = SD.fmt(D / win.length * 10);
      $('k-lat').textContent = SD.fmt(0.5 + (1 - hr) * lat * 100) + ' ms';
      $('k-n').textContent = cache.size;
      const max = Math.max(50, ...hist);
      SD.spark(fig.querySelector('canvas'), [{ values: hist, color: '#e8251a' }, { values: hitH.map(v => v * max), color: '#2f6fde' }], { max, len: 200, top: SD.fmt(max) + ' queries/s' });
    }
    function labels() {
      $('o-rps').textContent = ': ' + SD.fmt(+$('rps').value) + ' reads/s';
      $('o-cap').textContent = ': ' + $('cap').value;
      $('o-ttl').textContent = ': ' + $('ttl').value + ' s';
      $('o-sk').textContent = ': ' + $('sk').value;
      $('o-lat').textContent = ': ' + (+$('lat').value * 100) + ' ms';
    }
    b.addEventListener('input', e => { if (e.target.id === 'sk') buildCdf(); labels(); });
    let timer = setInterval(tick, 100), running = true;
    $('run').onclick = () => { running = !running; $('run').textContent = running ? 'Pause' : 'Run'; clearInterval(timer); if (running) timer = setInterval(tick, 100); };
    $('cold').onclick = () => { cache.clear(); inflight.clear(); };
    $('hot').onclick = () => { cache.delete(0); };
    // Stop when the visual leaves the page.
    const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { clearInterval(timer); mo.disconnect(); } });
    mo.observe(document.body, { childList: true, subtree: true });
    buildCdf(); labels();
  });
}
