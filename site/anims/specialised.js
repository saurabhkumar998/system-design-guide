/* Visuals for Module 8: Specialised systems and operations. */
{
  const NS = 'http://www.w3.org/2000/svg';

  /* ---------- Inverted index ---------- */
  SD.register('inv-index', box => {
    const fig = SD.frame(box, 'Inverted index and ranking', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const docs = [
      'Cheap flights to Goa in December',
      'Goa beach hotels with cheap rooms',
      'Best hotels in Mumbai for business travel',
      'December weather in Goa: sunny and dry',
      'How to find cheap flights and hotels',
      'Mumbai to Goa train timings'
    ];
    const stop = new Set(['to', 'in', 'with', 'for', 'and', 'how', 'the', 'a', 'of']);
    const stem = w => w.replace(/(ings|ing|s)$/, '');
    const tok = s => s.toLowerCase().replace(/[^a-z0-9 ]/g, ' ').split(/\s+/).filter(w => w && !stop.has(w)).map(stem);
    const index = new Map(), lens = docs.map(d => tok(d).length), avg = lens.reduce((a, x) => a + x, 0) / docs.length;
    docs.forEach((d, i) => tok(d).forEach(t => { if (!index.has(t)) index.set(t, new Map()); const m = index.get(t); m.set(i, (m.get(i) || 0) + 1); }));
    b.innerHTML = `<div class="inrow"><input id="q" value="cheap hotels goa" aria-label="Search query"><label class="chk"><input type="checkbox" id="all"> Require all terms (AND)</label></div>
      <div class="cols2"><div><h4 style="margin:.8em 0 .3em">Postings lists for the query terms</h4><ul class="log" id="post"></ul><h4 style="margin:.8em 0 .3em">Documents</h4><ol class="feed" id="docs" start="0"></ol></div>
      <div><h4 style="margin:.8em 0 .3em">Ranked results (BM25)</h4><ol class="feed" id="res"></ol></div></div>
      <p class="note">Each document is split into terms (lowercased, stop words removed, simple stemming). The index maps each term to the documents that contain it. A query reads only the postings lists of its terms, then scores documents: rare terms count more (inverse document frequency) and repeated terms help with diminishing returns.</p>`;
    const $ = id => b.querySelector('#' + id);
    function run() {
      const terms = [...new Set(tok($('q').value))], N = docs.length, scores = new Map();
      $('post').innerHTML = terms.map(t => { const p = index.get(t); return `<li><b>${SD.esc(t)}</b> → ${p ? [...p.keys()].map(d => 'doc ' + d).join(', ') : '<i>no documents</i>'}</li>`; }).join('') || '<li>Type some words.</li>';
      terms.forEach(t => { const p = index.get(t); if (!p) return; const idf = Math.log(1 + (N - p.size + .5) / (p.size + .5)); p.forEach((tf, d) => { const s = idf * tf * 2.2 / (tf + 1.2 * (.25 + .75 * lens[d] / avg)); scores.set(d, (scores.get(d) || 0) + s); }); });
      let hits = [...scores.entries()];
      if ($('all').checked) hits = hits.filter(([d]) => terms.every(t => index.get(t) && index.get(t).has(d)));
      hits.sort((a, c) => c[1] - a[1]);
      $('res').innerHTML = hits.map(([d, s]) => `<li class="new">doc ${d}: ${SD.esc(docs[d])} <b style="float:right">${s.toFixed(2)}</b></li>`).join('') || '<li>No matches.</li>';
      $('docs').innerHTML = docs.map((d, i) => `<li style="${scores.has(i) ? '' : 'opacity:.5'}">${i}. ${SD.esc(d)}</li>`).join('');
    }
    b.addEventListener('input', run); run();
  });

  /* ---------- Geohash ---------- */
  SD.register('geohash-grid', box => {
    const fig = SD.frame(box, 'Geohash cells', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Precision (characters)<output id="o-p"></output></span><input type="range" id="p" min="1" max="4" value="1"></label><label class="chk" style="align-self:end"><input type="checkbox" id="nb" checked> Also search the 8 neighbours</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 420" role="img" aria-label="A map divided into geohash cells"></svg></div>
      <ul class="log" id="info"></ul>
      <p class="note">Click anywhere on the map. Each extra character splits a cell into 32 smaller ones, alternating longitude and latitude bits. Points that share a prefix are close, so "find drivers near me" becomes "find rows whose geohash starts with these prefixes". The query must include neighbour cells: a driver 50 m away can sit just across a cell edge with a completely different code.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    const B32 = '0123456789bcdefghjkmnpqrstuvwxyz', W = 800, H = 400;
    let seed = 3; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const pts = Array.from({ length: 260 }, () => [rnd(), rnd()]);
    let click = [0.52, 0.47];
    function encode(x, y, chars) { let lo = [0, 0], hi = [1, 1], code = '', bit = 0, ch = 0, even = true; while (code.length < chars) { const k = even ? 0 : 1, v = even ? x : y, mid = (lo[k] + hi[k]) / 2; if (v >= mid) { ch = ch * 2 + 1; lo[k] = mid; } else { ch *= 2; hi[k] = mid; } even = !even; if (++bit === 5) { code += B32[ch]; bit = 0; ch = 0; } } return { code, x0: lo[0], x1: hi[0], y0: lo[1], y1: hi[1] }; }
    function draw() {
      const P = +$('p').value, c = encode(click[0], click[1], P), cw = c.x1 - c.x0, chh = c.y1 - c.y0;
      const cells = [c];
      if ($('nb').checked) for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) { if (!dx && !dy) continue; const nx = c.x0 + cw * (dx + .5), ny = c.y0 + chh * (dy + .5); if (nx > 0 && nx < 1 && ny > 0 && ny < 1) cells.push(encode(nx, ny, P)); }
      const X = v => 10 + v * W, Y = v => 10 + (1 - v) * H;
      let s = `<rect x="10" y="10" width="${W}" height="${H}" fill="var(--panel2)" rx="6"/>`;
      // grid lines for this precision
      const bits = P * 5, xb = Math.ceil(bits / 2), yb = Math.floor(bits / 2), nx = 2 ** xb, ny = 2 ** yb;
      if (nx <= 256) for (let i = 1; i < nx; i++) s += `<line x1="${X(i / nx)}" y1="10" x2="${X(i / nx)}" y2="${10 + H}" stroke="var(--line)" stroke-width="${nx > 64 ? .3 : .6}"/>`;
      if (ny <= 256) for (let i = 1; i < ny; i++) s += `<line x1="10" y1="${Y(i / ny)}" x2="${10 + W}" y2="${Y(i / ny)}" stroke="var(--line)" stroke-width="${ny > 64 ? .3 : .6}"/>`;
      cells.forEach((k, i) => { s += `<rect x="${X(k.x0)}" y="${Y(k.y1)}" width="${(k.x1 - k.x0) * W}" height="${(k.y1 - k.y0) * H}" fill="${i ? 'rgba(47,95,208,.18)' : 'rgba(232,37,26,.18)'}" stroke="${i ? '#2f5fd0' : '#e8251a'}" stroke-width="2"/>`; if ((k.x1 - k.x0) * W > 40) s += `<text x="${X(k.x0) + 4}" y="${Y(k.y1) + 14}" style="font:600 12px Inter;fill:var(--ink)">${k.code}</text>`; });
      const inCell = ([x, y]) => cells.some(k => x >= k.x0 && x < k.x1 && y >= k.y0 && y < k.y1);
      let found = 0;
      pts.forEach(p => { const hit = inCell(p); if (hit) found++; s += `<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="4" fill="${hit ? 'var(--k-db)' : 'var(--mute)'}" opacity="${hit ? 1 : .5}"/>`; });
      s += `<circle cx="${X(click[0])}" cy="${Y(click[1])}" r="8" fill="#e8251a" stroke="#fff" stroke-width="2"/>`;
      svg.innerHTML = s;
      $('o-p').textContent = ': ' + P + ' (' + bits + ' bits)';
      const real = ['about 5,000 km', 'about 1,250 km × 625 km', 'about 156 km', 'about 39 km × 20 km', 'about 4.9 km', 'about 1.2 km × 0.6 km'][P - 1];
      $('info').innerHTML = `<li>Your point's geohash: <b>${c.code}</b>. Query: <code>WHERE geohash LIKE '${c.code}%'</code>${cells.length > 1 ? ' plus ' + (cells.length - 1) + ' neighbour prefixes' : ''}. Found <b>${found}</b> of ${pts.length} points. On the real Earth, a ${P}-character cell is ${real}.</li>`;
    }
    svg.addEventListener('click', e => { const r = svg.getBoundingClientRect(), x = (e.clientX - r.left) / r.width * 820, y = (e.clientY - r.top) / r.height * 420; click = [Math.min(.999, Math.max(0, (x - 10) / W)), Math.min(.999, Math.max(0, 1 - (y - 10) / H))]; draw(); });
    b.addEventListener('input', draw); draw();
  });

  /* ---------- Quadtree ---------- */
  SD.register('quadtree', box => {
    const fig = SD.frame(box, 'Quadtree that adapts to density', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="city">Add 60 drivers in a city centre</button><button class="vbtn" id="spread">Add 20 drivers spread out</button><button class="vbtn" id="clr">Clear</button><span class="note" style="margin:0">Or click to add one.</span></div>
      <div class="stage" style="padding:0;margin-top:8px"><svg viewBox="0 0 820 420" role="img" aria-label="Quadtree cells"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-n">0</b><span>drivers</span></div><div class="kpi"><b id="k-l">0</b><span>leaf cells</span></div><div class="kpi"><b id="k-d">0</b><span>deepest level</span></div></div>
      <p class="note">Each cell holds at most 4 points. When a fifth arrives, the cell splits into four children. Busy areas get small cells and empty areas stay as big cells, so a "nearest drivers" search touches a few small cells in a city and a few big ones in the countryside.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg'), CAP = 4;
    let pts = [];
    function build() { const root = { x: 0, y: 0, w: 1, h: 1, p: [], k: null, d: 0 }; const ins = (n, q) => { if (n.k) return ins(n.k.find(c => q[0] >= c.x && q[0] < c.x + c.w && q[1] >= c.y && q[1] < c.y + c.h), q); n.p.push(q); if (n.p.length > CAP && n.d < 9) { const hw = n.w / 2, hh = n.h / 2; n.k = [[0, 0], [hw, 0], [0, hh], [hw, hh]].map(([dx, dy]) => ({ x: n.x + dx, y: n.y + dy, w: hw, h: hh, p: [], k: null, d: n.d + 1 })); const old = n.p; n.p = []; old.forEach(o => ins(n, o)); } }; pts.forEach(p => ins(root, p)); return root; }
    function draw() {
      const root = build(); let s = `<rect x="10" y="10" width="800" height="400" fill="var(--panel2)" rx="6"/>`, leaves = 0, deep = 0;
      const walk = n => { if (n.k) return n.k.forEach(walk); leaves++; deep = Math.max(deep, n.d); s += `<rect x="${10 + n.x * 800}" y="${10 + n.y * 400}" width="${n.w * 800}" height="${n.h * 400}" fill="none" stroke="var(--k-db)" stroke-width="1"/>`; };
      walk(root);
      pts.forEach(p => s += `<circle cx="${10 + p[0] * 800}" cy="${10 + p[1] * 400}" r="4" fill="#e8251a"/>`);
      svg.innerHTML = s; $('k-n').textContent = pts.length; $('k-l').textContent = leaves; $('k-d').textContent = deep;
    }
    const g = () => { let u = 0; for (let i = 0; i < 6; i++) u += Math.random(); return u / 6 - .5; };
    $('city').onclick = () => { const cx = .3 + Math.random() * .4, cy = .3 + Math.random() * .4; for (let i = 0; i < 60; i++) pts.push([Math.min(.999, Math.max(0, cx + g() * .15)), Math.min(.999, Math.max(0, cy + g() * .25))]); draw(); };
    $('spread').onclick = () => { for (let i = 0; i < 20; i++) pts.push([Math.random() * .999, Math.random() * .999]); draw(); };
    $('clr').onclick = () => { pts = []; draw(); };
    svg.addEventListener('click', e => { const r = svg.getBoundingClientRect(), x = ((e.clientX - r.left) / r.width * 820 - 10) / 800, y = ((e.clientY - r.top) / r.height * 420 - 10) / 400; if (x >= 0 && x < 1 && y >= 0 && y < 1) { pts.push([x, y]); draw(); } });
    $('city').click();
  });

  /* ---------- ANN (IVF) ---------- */
  SD.register('ann-ivf', box => {
    const fig = SD.frame(box, 'Approximate nearest neighbours with clusters (IVF)', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Clusters to probe (nprobe)<output id="o-np"></output></span><input type="range" id="np" min="1" max="12" value="1"></label><label><span>Neighbours wanted (k)<output id="o-k"></output></span><input type="range" id="k" min="1" max="20" value="10"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 420" role="img" aria-label="Vectors grouped into clusters"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-cmp">0</b><span>distance computations</span></div><div class="kpi"><b id="k-exact">600</b><span>for exact search</span></div><div class="kpi hot"><b id="k-rec">0</b><span>recall (true neighbours found)</span></div></div>
      <p class="note">Click to place a query. Vectors were grouped into 12 clusters ahead of time. The search compares the query with the 12 centroids, then scans only the closest nprobe clusters. Red rings: the true nearest neighbours. Filled blue: the ones the approximate search returned. Raising nprobe trades speed for recall.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    let seed = 11; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const centers0 = Array.from({ length: 12 }, () => [.08 + rnd() * .84, .08 + rnd() * .84]);
    const pts = []; for (let i = 0; i < 600; i++) { const c = centers0[Math.floor(rnd() * 12)]; pts.push([Math.min(.99, Math.max(.01, c[0] + (rnd() - .5) * .28)), Math.min(.99, Math.max(.01, c[1] + (rnd() - .5) * .28))]); }
    const d2 = (a, c) => (a[0] - c[0]) ** 2 + (a[1] - c[1]) ** 2;
    let cent = centers0.map(c => c.slice()), asg = [];
    for (let it = 0; it < 8; it++) { asg = pts.map(p => cent.reduce((bi, c, i) => d2(p, c) < d2(p, cent[bi]) ? i : bi, 0)); cent = cent.map((c, i) => { const m = pts.filter((_, j) => asg[j] === i); return m.length ? [m.reduce((a, p) => a + p[0], 0) / m.length, m.reduce((a, p) => a + p[1], 0) / m.length] : c; }); }
    const cols = ['#2f5fd0', '#0f8b8d', '#7a4fd6', '#d9480f', '#59636e', '#b0306a', '#2a7a2a', '#8a6d00', '#1d6fa5', '#9c4221', '#5a3e9b', '#3d7d6b'];
    let q = [.5, .5];
    function draw() {
      const np = +$('np').value, K = +$('k').value;
      const order = cent.map((c, i) => [i, d2(q, c)]).sort((a, c) => a[1] - c[1]).slice(0, np).map(x => x[0]), probe = new Set(order);
      const cand = pts.map((p, i) => i).filter(i => probe.has(asg[i])), got = new Set(cand.sort((a, c) => d2(q, pts[a]) - d2(q, pts[c])).slice(0, K));
      const truth = new Set(pts.map((p, i) => i).sort((a, c) => d2(q, pts[a]) - d2(q, pts[c])).slice(0, K));
      const X = v => 10 + v * 800, Y = v => 10 + v * 400;
      let s = `<rect x="10" y="10" width="800" height="400" fill="var(--panel2)" rx="6"/>`;
      pts.forEach((p, i) => { const on = probe.has(asg[i]); s += `<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="${got.has(i) ? 5 : 3}" fill="${got.has(i) ? '#2f5fd0' : cols[asg[i]]}" opacity="${got.has(i) ? 1 : on ? .55 : .15}"/>`; if (truth.has(i)) s += `<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="8" fill="none" stroke="#e8251a" stroke-width="2"/>`; });
      cent.forEach((c, i) => s += `<rect x="${X(c[0]) - 6}" y="${Y(c[1]) - 6}" width="12" height="12" fill="${probe.has(i) ? 'var(--ink)' : 'none'}" stroke="var(--ink)" stroke-width="2" transform="rotate(45 ${X(c[0])} ${Y(c[1])})"/>`);
      s += `<circle cx="${X(q[0])}" cy="${Y(q[1])}" r="9" fill="#e8251a" stroke="#fff" stroke-width="3"/>`;
      svg.innerHTML = s;
      const rec = [...truth].filter(i => got.has(i)).length;
      $('k-cmp').textContent = 12 + cand.length; $('k-rec').textContent = Math.round(rec / K * 100) + '%';
      $('o-np').textContent = ': ' + np + ' of 12'; $('o-k').textContent = ': ' + K;
    }
    svg.addEventListener('click', e => { const r = svg.getBoundingClientRect(); q = [Math.min(.99, Math.max(0, ((e.clientX - r.left) / r.width * 820 - 10) / 800)), Math.min(.99, Math.max(0, ((e.clientY - r.top) / r.height * 420 - 10) / 400))]; draw(); });
    b.addEventListener('input', draw);
    // put the default query on a cluster boundary so low nprobe misses some neighbours
    const a = cent[0], c2 = cent.slice(1).reduce((best, c) => d2(a, c) < d2(a, best) ? c : best, cent[1]); q = [(a[0] + c2[0]) / 2, (a[1] + c2[1]) / 2];
    draw();
  });

  /* ---------- Real-time delivery ---------- */
  SD.register('rt-compare', box => SD.stepper(box, {
    title: 'Four ways to get updates to a browser', h: 300,
    nodes: [
      { id: 'c', label: 'Browser', kind: 'client', x: 110, y: 150, w: 130, badge: 'above' },
      { id: 's', label: 'Server', kind: 'svc', x: 600, y: 150, w: 150, badge: 'above' }
    ],
    edges: [['c', 's']],
    scenarios: [
      { name: 'Short polling', intro: 'Ask every few seconds, whether or not anything changed.', steps: [
        { from: 'c', to: 's', msg: 'GET /messages?since=41', text: 'Every 3 seconds the browser asks for news.' },
        { from: 's', to: 'c', msg: '200 [] (nothing new)', res: true, text: 'Most answers are empty. Each one still costs a full HTTP request and headers.' },
        { from: 'c', to: 's', msg: 'GET /messages?since=41', text: '3 seconds later, again.' },
        { from: 's', to: 'c', msg: '200 [msg 42]', res: true, text: 'A message that arrived just after the last poll waited up to 3 seconds. Latency is half the interval on average; load is users ÷ interval.' }
      ] },
      { name: 'Long polling', intro: 'Ask, and the server holds the request open until there is news.', steps: [
        { from: 'c', to: 's', msg: 'GET /messages?since=41 (wait up to 30 s)', state: { s: 'holding request' }, text: 'The server does not answer until it has something, or a timeout passes.' },
        { at: 's', msg: 'msg 42 arrives', text: 'A message arrives for this user.' },
        { from: 's', to: 'c', msg: '200 [msg 42]', res: true, state: { s: 'idle' }, text: 'The held request is answered immediately: low latency.' },
        { from: 'c', to: 's', msg: 'GET /messages?since=42 (wait)', text: 'The browser immediately opens the next long poll. Works everywhere plain HTTP works, but each message costs a new request.' }
      ] },
      { name: 'Server-Sent Events', intro: 'One long HTTP response that the server keeps writing events into.', steps: [
        { from: 'c', to: 's', msg: 'GET /stream, Accept: text/event-stream', state: { s: 'stream open' }, text: 'The browser opens an EventSource. The response never ends.' },
        { from: 's', to: 'c', msg: 'data: msg 42', res: true, text: 'Each event is a few lines of text written into the open response.' },
        { from: 's', to: 'c', msg: 'data: msg 43', res: true, text: 'Server to client only. Built-in automatic reconnect with Last-Event-ID, so the server can resume where it left off. Great for feeds, notifications, live scores and streaming AI responses.' }
      ] },
      { name: 'WebSocket', intro: 'Upgrade an HTTP connection to a full-duplex, message-based channel.', steps: [
        { from: 'c', to: 's', msg: 'GET /ws, Upgrade: websocket', text: 'The browser asks to upgrade the connection.' },
        { from: 's', to: 'c', msg: '101 Switching Protocols', res: true, state: { s: 'socket open', c: 'socket open' }, text: 'Now both sides can send small framed messages at any time over one TCP connection.' },
        { from: 'c', to: 's', msg: 'typing…', text: 'Client to server: typing indicators, chat messages, game moves.' },
        { from: 's', to: 'c', msg: 'msg 42 from Ana', res: true, text: 'Server to client with no request needed. Lowest latency and overhead per message. The cost: stateful connections that need sticky routing, heartbeats and reconnection logic.' }
      ] }
    ]
  }));

  SD.register('rt-calc', box => {
    const fig = SD.frame(box, 'Polling vs push: load calculator', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Online users<output id="o-u"></output></span><input type="range" id="u" min="3" max="8" step=".1" value="6"></label>
        <label><span>Messages per user per minute<output id="o-m"></output></span><input type="range" id="m" min="0" max="30" value="2"></label>
        <label><span>Polling interval<output id="o-i"></output></span><input type="range" id="i" min="1" max="60" value="5"></label>
      </div>
      <div style="overflow-x:auto"><table><thead><tr><th>Approach</th><th>Requests per second</th><th>Share of responses that are empty</th><th>Average delay</th><th>Open connections</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">One WebSocket or SSE server can hold roughly 100k to 1M mostly idle connections with tuning, so push needs connection servers sized by concurrent users, not by request rate.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const U = Math.round(10 ** +$('u').value), M = +$('m').value, I = +$('i').value, msgS = U * M / 60;
      const pollRps = U / I, empty = Math.max(0, 1 - Math.min(1, msgS / pollRps));
      const rows = [
        ['Short polling', SD.fmt(pollRps), Math.round(empty * 100) + '%', (I / 2).toFixed(1) + ' s', '0 (short requests)'],
        ['Long polling (30 s hold)', SD.fmt(msgS + U / 30), Math.round((U / 30) / (msgS + U / 30) * 100) + '%', '< 0.1 s', SD.fmt(U)],
        ['SSE or WebSocket', SD.fmt(msgS) + ' pushes', '0%', '< 0.1 s', SD.fmt(U)]
      ];
      $('tb').innerHTML = rows.map(r => `<tr>${r.map((c, k) => `<td>${k ? c : '<b>' + c + '</b>'}</td>`).join('')}</tr>`).join('');
      $('o-u').textContent = ': ' + SD.fmt(U); $('o-m').textContent = ': ' + M; $('o-i').textContent = ': ' + I + ' s';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ws-fanout', box => SD.stepper(box, {
    title: 'Delivering a chat message across WebSocket servers', h: 340,
    nodes: [
      { id: 'a', label: 'Ana (phone)', kind: 'client', x: 90, y: 80, w: 130 },
      { id: 'g1', label: 'WS gateway 1', kind: 'edge', x: 300, y: 80, w: 150, badge: 'above' },
      { id: 'cs', label: 'Chat service', kind: 'svc', x: 300, y: 270, w: 150 },
      { id: 'pr', label: 'Presence', sub: 'user → gateway', kind: 'cache', x: 540, y: 270, w: 150 },
      { id: 'g7', label: 'WS gateway 7', kind: 'edge', x: 560, y: 80, w: 150, badge: 'above' },
      { id: 'r', label: 'Ravi (laptop)', kind: 'client', x: 760, y: 80, w: 130 }
    ],
    edges: [['a', 'g1'], ['g1', 'cs'], ['cs', 'pr'], ['cs', 'g7'], ['g7', 'r']],
    scenarios: [{ name: 'Ana messages Ravi', intro: 'The two users are connected to different gateway servers.', steps: [
      { from: 'a', to: 'g1', msg: 'send "hi" to Ravi', text: 'Ana\'s WebSocket is held by gateway 1.' },
      { from: 'g1', to: 'cs', msg: 'message + client id', text: 'Gateways are thin: they hold connections and forward messages to the chat service.' },
      { at: 'cs', msg: 'store, assign sequence 812', text: 'The chat service saves the message first, so it is never lost, and gives it a sequence number in the conversation.' },
      { from: 'cs', to: 'pr', msg: 'where is Ravi?', text: 'A presence store (Redis) maps each online user to the gateway holding their connection.' },
      { from: 'pr', to: 'cs', msg: 'gateway 7', res: true, text: 'Ravi is on gateway 7.' },
      { from: 'cs', to: 'g7', msg: 'deliver 812', text: 'The chat service sends the message to gateway 7 (directly, or through pub/sub on a per-gateway channel).' },
      { from: 'g7', to: 'r', msg: '"hi" (seq 812)', res: true, text: 'Ravi gets it in milliseconds. If he was offline, he fetches everything after his last seen sequence when he reconnects, and a push notification goes to his phone.' }
    ] }]
  }));

  /* ---------- Tracing waterfall ---------- */
  SD.register('trace-waterfall', box => {
    const fig = SD.frame(box, 'A distributed trace', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div style="display:flex;flex-wrap:wrap;gap:8px 28px;margin-bottom:8px"><label class="chk"><input type="checkbox" id="slow"> Payment provider has a slow day</label><label class="chk"><input type="checkbox" id="par"> Fetch inventory and pricing in parallel</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 330" role="img" aria-label="Spans of a request on a timeline"></svg></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const slow = $('slow').checked, par = $('par').checked, pay = slow ? 900 : 120;
      const sp = []; const add = (name, svc, start, dur, depth, crit) => sp.push({ name, svc, start, dur, depth, crit });
      add('POST /checkout', 'gateway', 0, 0, 0);
      add('auth.verify_token', 'auth', 5, 12, 1);
      add('cart.get', 'cart', 20, 25, 1); add('SELECT cart_items', 'cart-db', 24, 15, 2);
      const inv0 = 48, pri0 = par ? 48 : 48 + 60;
      add('inventory.reserve', 'inventory', inv0, 60, 1); add('UPDATE stock', 'inventory-db', inv0 + 8, 40, 2);
      add('pricing.quote', 'pricing', pri0, 45, 1); add('GET price cache', 'redis', pri0 + 5, 2, 2);
      const p0 = Math.max(inv0 + 60, pri0 + 45) + 3;
      add('payment.charge', 'payment', p0, pay + 20, 1); add('POST provider /charges', 'provider (external)', p0 + 10, pay, 2);
      add('order.create', 'orders', p0 + pay + 25, 30, 1); add('INSERT order + outbox', 'orders-db', p0 + pay + 28, 20, 2);
      const total = p0 + pay + 60; sp[0].dur = total;
      const sc = 400 / Math.max(total, 400), cols = { 0: 'var(--k-edge)', 1: 'var(--k-svc)', 2: 'var(--k-db)' };
      let s = '';
      for (let t = 0; t <= Math.max(total, 400); t += 200) s += `<line x1="${240 + t * sc}" y1="10" x2="${240 + t * sc}" y2="320" stroke="var(--line)"/><text x="${240 + t * sc}" y="325" text-anchor="middle" style="font:10px Inter;fill:var(--mute)">${t} ms</text>`;
      sp.forEach((x, i) => { const y = 12 + i * 25, w = Math.max(2, x.dur * sc), hot = x.name.startsWith('POST provider') && slow; s += `<text x="${8 + x.depth * 12}" y="${y + 13}" style="font:${x.depth ? '' : '600 '}12px Inter;fill:var(--ink)">${SD.esc(x.name)}</text><rect x="${240 + x.start * sc}" y="${y}" width="${w}" height="18" rx="3" fill="${hot ? '#e8251a' : cols[x.depth]}"/><text x="${244 + x.start * sc + w}" y="${y + 13}" style="font:11px Inter;fill:var(--mute)">${x.svc} · ${x.dur} ms</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('msg').innerHTML = `Total ${total} ms. ` + (slow ? `The external payment call takes ${pay} ms, ${Math.round(pay / total * 100)}% of the request. Metrics would only say "checkout p99 is up"; the trace shows exactly which hop. ` : 'Each bar is a span: one operation in one service, with its parent. ') + (par ? 'Inventory and pricing now overlap, saving about 45 ms on the critical path.' : 'Inventory and pricing run one after the other; they do not depend on each other, so running them in parallel would cut latency.');
    }
    b.addEventListener('input', draw); draw();
  });

  /* ---------- Multi-region ---------- */
  SD.register('mr-failover', box => SD.stepper(box, {
    title: 'Losing a region', h: 340,
    nodes: [
      { id: 'u', label: 'Users', kind: 'client', x: 90, y: 170, w: 110 },
      { id: 'dns', label: 'Global DNS / GSLB', sub: 'health-checked', kind: 'edge', x: 300, y: 170, w: 170, badge: 'above' },
      { id: 'a', label: 'Region A', sub: 'Mumbai', kind: 'svc', x: 560, y: 70, w: 150, badge: 'above' },
      { id: 'b', label: 'Region B', sub: 'Singapore', kind: 'svc', x: 560, y: 270, w: 150, badge: 'below' },
      { id: 'da', label: 'DB A', kind: 'db', x: 770, y: 70, w: 100, h: 50 },
      { id: 'db', label: 'DB B', kind: 'db', x: 770, y: 270, w: 100, h: 50 }
    ],
    edges: [['u', 'dns'], ['dns', 'a'], ['dns', 'b'], ['a', 'da'], ['b', 'db'], ['da', 'db']],
    scenarios: [
      { name: 'Active-passive', intro: 'Region A serves everything; region B is a warm standby with an async replica.', state: { a: 'primary, serving', b: 'warm standby', db: 'async replica, lag 2 s' }, steps: [
        { from: 'u', to: 'dns', msg: 'api.example.com?', text: 'DNS points every user at region A.' },
        { from: 'dns', to: 'a', msg: 'all traffic', text: 'Region A handles all reads and writes. Region B gets a copy of the data with a couple of seconds of lag.' },
        { at: 'a', msg: 'region outage', bad: true, state: { a: 'DOWN' }, text: 'Region A goes down.' },
        { at: 'db', msg: 'promote replica', state: { db: 'promoted primary', b: 'scaling up' }, hot: ['db', 'b'], text: 'Operators (or automation) promote B\'s replica and scale up B\'s servers. The last ~2 seconds of writes in A are lost: that is the RPO.' },
        { from: 'dns', to: 'b', msg: 'switch DNS (TTL 60 s)', res: true, text: 'DNS moves traffic to B. Total time to recover (RTO) is minutes. Simple and cheap, but recovery must be rehearsed or it will fail when needed.' }
      ] },
      { name: 'Active-active', intro: 'Both regions serve users near them; each user\'s data has a home region.', state: { a: 'serving India', b: 'serving South-East Asia' }, steps: [
        { from: 'dns', to: 'a', msg: 'Indian users', text: 'Latency-based DNS sends users to the nearest region.' },
        { from: 'dns', to: 'b', msg: 'SEA users', text: 'Both regions are fully live, so there is no cold standby that might not work.' },
        { from: 'da', to: 'db', msg: 'replicate both ways', text: 'Data is replicated between regions. Each user (or row) has a home region for writes to avoid conflicting updates, or the data type tolerates merging.' },
        { at: 'a', msg: 'region outage', bad: true, state: { a: 'DOWN' }, text: 'Region A fails.' },
        { from: 'dns', to: 'b', msg: 'all users', res: true, state: { b: 'serving everyone' }, text: 'Health checks pull A from DNS within a minute. B must have headroom (or autoscale fast) to absorb A\'s traffic. Users homed in A may see slightly stale data or read-only mode until A returns.' }
      ] }
    ]
  }));

  /* ---------- Auth flow ---------- */
  SD.register('auth-flow', box => SD.stepper(box, {
    title: 'Login with OpenID Connect, then calling APIs', h: 340,
    nodes: [
      { id: 'u', label: 'Browser / app', kind: 'client', x: 90, y: 170, w: 140 },
      { id: 'idp', label: 'Identity provider', sub: 'Google, Okta, Auth0', kind: 'edge', x: 360, y: 60, w: 190, badge: 'above' },
      { id: 'gw', label: 'API gateway', sub: 'verifies tokens', kind: 'edge', x: 360, y: 280, w: 170, badge: 'below' },
      { id: 'api', label: 'Order service', kind: 'svc', x: 700, y: 280, w: 160 }
    ],
    edges: [['u', 'idp'], ['u', 'gw'], ['gw', 'api'], ['gw', 'idp']],
    scenarios: [
      { name: 'Log in', intro: 'Authorization code flow with PKCE: the user signs in at the identity provider, never with your app.', steps: [
        { from: 'u', to: 'idp', msg: 'redirect: /authorize + code_challenge', text: 'The app sends the user to the identity provider with a random verifier\'s hash (PKCE), so a stolen code is useless to anyone else.' },
        { at: 'idp', msg: 'password + MFA', text: 'The user authenticates there. Your app never sees the password.' },
        { from: 'idp', to: 'u', msg: 'redirect back with one-time code', res: true, text: 'The provider redirects back with a short-lived authorization code.' },
        { from: 'u', to: 'idp', msg: 'exchange code + verifier', text: 'The app (or its backend) exchanges the code and the original verifier for tokens.' },
        { from: 'idp', to: 'u', msg: 'ID token, access token (15 min), refresh token', res: true, state: { u: 'tokens stored safely' }, text: 'ID token: who the user is. Access token: a signed JWT for calling APIs, short-lived. Refresh token: used to get new access tokens; stored securely (HttpOnly cookie or the OS keychain).' }
      ] },
      { name: 'Call an API', intro: 'Every request carries the access token; the gateway checks it without a database lookup.', state: { u: 'access token' }, steps: [
        { from: 'u', to: 'gw', msg: 'GET /orders, Authorization: Bearer eyJ…', text: 'The app sends the access token over HTTPS.' },
        { at: 'gw', msg: 'verify signature, exp, aud, iss', state: { gw: 'valid: user 7, scope orders:read' }, text: 'The gateway checks the JWT signature with the provider\'s public keys (cached from its JWKS endpoint), the expiry, audience and issuer. No call to the provider is needed per request.' },
        { from: 'gw', to: 'api', msg: 'request + user 7, scopes', text: 'It forwards the verified identity. The service still checks authorization: may user 7 read this particular order?' },
        { from: 'api', to: 'u', msg: '200 orders of user 7', res: true, text: 'Authentication says who you are; authorization decides what you may do, close to the data.' },
        { at: 'u', msg: 'token expired → refresh', text: 'After 15 minutes the app uses the refresh token to get a new access token. Short access-token lifetimes limit the damage if one leaks; revoking the refresh token logs the user out everywhere.' }
      ] }
    ]
  }));
}
