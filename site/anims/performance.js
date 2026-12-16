/* Visuals for Module 4: Performance and traffic. */
{
  /* ---------- Load balancer simulator ---------- */
  SD.register('lb-sim', box => {
    const fig = SD.frame(box, 'Load balancer simulator', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Algorithm<select id="alg"><option value="rr">Round robin</option><option value="rand">Random</option><option value="lc">Least connections</option><option value="p2c">Power of two choices</option><option value="hash">Hash of client IP</option></select></label><label><span>Traffic: <output id="o-q"></output></span><input type="range" id="q" min="2" max="14" value="8"></label></div><div style="display:flex;flex-wrap:wrap;gap:8px 28px;margin-top:10px"><label class="chk"><input type="checkbox" id="slow"> Server 2 becomes slow (4× slower)</label><label class="chk"><input type="checkbox" id="down"> Server 4 fails its health check</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 300" role="img" aria-label="Requests flowing from a load balancer to servers"></svg></div>
      <div class="kpis"><div class="kpi"><b id="avg">0</b><span>average latency</span></div><div class="kpi hot"><b id="p99">0</b><span>p99 latency</span></div><div class="kpi"><b id="err">0</b><span>requests failed</span></div></div>
      <p class="note">Each server handles 2 requests at once and queues the rest. Make server 2 slow and compare round robin with least connections or power of two choices: the smarter algorithms stop piling work onto the slow server.</p>`;
    const $ = id => b.querySelector('#' + id);
    const svg = b.querySelector('svg');
    const S = [0, 1, 2, 3].map(k => ({ y: 45 + k * 70, busy: [], queue: [], rr: 0 }));
    let rr = 0, t = 0, lat = [], fails = 0, dots = [], timer;
    const NS = 'http://www.w3.org/2000/svg';
    svg.innerHTML = `<rect x="40" y="115" width="130" height="70" rx="9" fill="var(--k-edge)"/><text x="105" y="155" text-anchor="middle" style="font:600 15px Inter;fill:#fff">Load balancer</text>` +
      S.map((s, k) => `<line x1="170" y1="150" x2="560" y2="${s.y + 20}" class="ln"/><rect class="srv" data-k="${k}" x="560" y="${s.y}" width="130" height="42" rx="8" fill="var(--k-svc)"/><text x="625" y="${s.y + 26}" text-anchor="middle" style="font:600 14px Inter;fill:var(--k-svc-ink)">Server ${k + 1}</text><g class="q" data-k="${k}"></g>`).join('') + '<g id="dots"></g>';
    const gd = svg.querySelector('#dots');
    function choose(ip) {
      const up = S.map((s, k) => k).filter(k => !(k === 3 && $('down').checked));
      const load = k => S[k].busy.length + S[k].queue.length;
      switch ($('alg').value) {
        case 'rr': return up[rr++ % up.length];
        case 'rand': return up[Math.floor(Math.random() * up.length)];
        case 'lc': return up.reduce((a, k) => load(k) < load(a) ? k : a, up[0]);
        case 'p2c': { const a = up[Math.floor(Math.random() * up.length)], c = up[Math.floor(Math.random() * up.length)]; return load(a) <= load(c) ? a : c; }
        default: return up[ip % up.length];
      }
    }
    function tick() {
      t++;
      const rate = +$('q').value / 10;
      let n = Math.floor(rate) + (Math.random() < rate % 1 ? 1 : 0);
      for (let i = 0; i < n; i++) {
        const ip = Math.floor(Math.random() * 6) * 7 + (Math.random() < 0.5 ? 0 : 1);
        const k = choose(ip);
        const c = document.createElementNS(NS, 'circle'); c.setAttribute('r', 5); c.setAttribute('fill', 'var(--ink)');
        gd.appendChild(c); dots.push({ c, k, f: 0, born: t });
      }
      dots = dots.filter(d => {
        d.f += 0.2; const s = S[d.k];
        const x = 170 + (560 - 170) * Math.min(d.f, 1), y = 150 + (s.y + 20 - 150) * Math.min(d.f, 1);
        d.c.setAttribute('cx', x); d.c.setAttribute('cy', y);
        if (d.f >= 1) { d.c.remove(); s.queue.push(d.born); return false; }
        return true;
      });
      S.forEach((s, k) => {
        const svc = k === 1 && $('slow').checked ? 32 : 8;
        s.busy = s.busy.filter(j => { if (t - j.start >= svc) { lat.push((t - j.born) * 25); return false; } return true; });
        while (s.busy.length < 2 && s.queue.length) s.busy.push({ born: s.queue.shift(), start: t });
        if (s.queue.length > 30) { s.queue.shift(); fails++; }
        const g = svg.querySelector(`.q[data-k="${k}"]`), l = s.busy.length + s.queue.length;
        g.innerHTML = `<rect x="700" y="${s.y + 10}" width="${Math.min(110, l * 6)}" height="22" rx="4" fill="${l > 10 ? '#e8251a' : 'var(--k-db)'}"/><text x="${704 + Math.min(110, l * 6)}" y="${s.y + 26}" style="font:12px Inter;fill:var(--ink)">${l}</text>`;
        svg.querySelector(`.srv[data-k="${k}"]`).setAttribute('fill', k === 3 && $('down').checked ? '#e8251a' : k === 1 && $('slow').checked ? '#d9480f' : 'var(--k-svc)');
      });
      if (lat.length > 400) lat = lat.slice(-400);
      if (lat.length) { const so = [...lat].sort((a, c) => a - c); $('avg').textContent = Math.round(so.reduce((a, x) => a + x, 0) / so.length) + ' ms'; $('p99').textContent = so[Math.min(so.length - 1, Math.floor(so.length * 0.99))] + ' ms'; }
      $('err').textContent = fails;
      $('o-q').textContent = (+$('q').value * 40) + ' req/s';
    }
    b.addEventListener('change', () => { lat = []; fails = 0; });
    $('o-q').textContent = (+$('q').value * 40) + ' req/s';
    timer = setInterval(tick, 50);
    const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { clearInterval(timer); mo.disconnect(); } });
    mo.observe(document.body, { childList: true, subtree: true });
  });

  SD.register('lb-health', box => SD.stepper(box, {
    title: 'Health checks and connection draining', h: 330,
    nodes: [
      { id: 'c', label: 'Clients', kind: 'client', x: 90, y: 160, w: 110 },
      { id: 'lb', label: 'Load balancer', kind: 'edge', x: 320, y: 160, w: 150, badge: 'above' },
      { id: 'a', label: 'Server A', kind: 'svc', x: 640, y: 60, w: 130 },
      { id: 'b', label: 'Server B', kind: 'svc', x: 640, y: 160, w: 130 },
      { id: 'x', label: 'Server C', kind: 'svc', x: 640, y: 260, w: 130 }
    ],
    edges: [['c', 'lb'], ['lb', 'a'], ['lb', 'b'], ['lb', 'x']],
    state: { lb: 'pool: A, B, C' },
    scenarios: [
      { name: 'A server dies', intro: 'Active health checks find a dead server and take it out of the pool.', steps: [
        { from: 'lb', to: 'x', msg: 'GET /healthz', text: 'Every few seconds the load balancer calls each server\'s health endpoint.' },
        { at: 'x', msg: 'no answer ×3', bad: true, state: { x: 'DOWN' }, hot: ['x'], text: 'Server C stops answering. After a few failed checks in a row (to ignore one-off blips), it is marked unhealthy.' },
        { at: 'lb', msg: 'remove C', state: { lb: 'pool: A, B' }, hot: ['lb'], text: 'C is removed from the pool. Requests that were in flight to C fail and clients retry, landing on A or B.' },
        { from: 'c', to: 'lb', msg: 'requests', text: 'New traffic arrives.' },
        { from: 'lb', to: 'b', msg: 'to A or B only', text: 'Only healthy servers get traffic. The remaining servers must have the headroom to absorb C\'s share.' }
      ] },
      { name: 'Deploy with draining', intro: 'Planned removal: stop sending new work, let current work finish, then stop the server.', steps: [
        { at: 'lb', msg: 'drain A', state: { lb: 'pool: B, C (A draining)', a: 'finishing 12 requests' }, text: 'The deploy marks A as draining. The load balancer sends no new requests to A.' },
        { from: 'lb', to: 'b', msg: 'new requests', text: 'New requests go to B and C.' },
        { at: 'a', msg: 'in-flight done', state: { a: '0 in flight, stopping' }, text: 'A finishes its in-flight requests (with a time limit, say 30 seconds). Long-lived WebSocket clients are asked to reconnect.' },
        { at: 'a', msg: 'new version up', state: { a: 'v2, health ok' }, text: 'A restarts on the new version and passes its health check (including a readiness check that dependencies are reachable).' },
        { at: 'lb', msg: 'add A back', state: { lb: 'pool: A, B, C' }, text: 'A rejoins the pool, ideally with slow start (a ramp of traffic) so cold caches are not flooded. Repeat for B and C: a rolling deploy with no dropped requests.' }
      ] }
    ]
  }));

  /* ---------- Redis ---------- */
  SD.register('redis-leaderboard', box => {
    const fig = SD.frame(box, 'Sorted set leaderboard', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><input id="who" value="priya" aria-label="Player"><input id="pts" type="number" value="50" aria-label="Points" style="flex:0 1 110px"><button class="vbtn primary" id="inc">ZINCRBY</button><button class="vbtn" id="rank">ZREVRANK</button><button class="vbtn" id="rnd">20 random games</button></div>
      <div class="cols2"><div><h4 style="margin:.8em 0 .3em">ZREVRANGE board 0 9 WITHSCORES</h4><ol class="feed" id="top"></ol></div><div><h4 style="margin:.8em 0 .3em">Commands sent</h4><ul class="log" id="cmd"></ul></div></div>
      <p class="note">A sorted set keeps members ordered by score in a skip list, so updating a score and reading the top 10 or a player's rank are O(log N), even with millions of players.</p>`;
    const $ = id => b.querySelector('#' + id);
    const z = new Map([['ana', 420], ['raj', 380], ['mei', 300], ['li', 260], ['omar', 210], ['zoe', 150], ['ben', 90]]);
    const cmd = t => { const li = document.createElement('li'); li.innerHTML = '<code>' + SD.esc(t) + '</code>'; $('cmd').prepend(li); while ($('cmd').children.length > 6) $('cmd').lastChild.remove(); };
    const sorted = () => [...z.entries()].sort((a, c) => c[1] - a[1] || (a[0] < c[0] ? -1 : 1));
    function draw(hl) { $('top').innerHTML = sorted().slice(0, 10).map(([m, s], i) => `<li class="${m === hl ? 'new' : ''}">${i + 1}. ${SD.esc(m)} <b style="float:right">${s}</b></li>`).join(''); }
    $('inc').onclick = () => { const m = $('who').value.trim().toLowerCase() || 'player'; const p = Math.round(+$('pts').value || 0); z.set(m, (z.get(m) || 0) + p); cmd(`ZINCRBY board ${p} ${m}  → ${z.get(m)}`); draw(m); };
    $('rank').onclick = () => { const m = $('who').value.trim().toLowerCase(); const r = sorted().findIndex(x => x[0] === m); cmd(`ZREVRANK board ${m}  → ${r < 0 ? '(nil)' : r}`); draw(m); };
    $('rnd').onclick = () => { const names = [...z.keys(), 'kai', 'noor', 'sam']; for (let i = 0; i < 20; i++) { const m = names[Math.floor(Math.random() * names.length)], p = 10 + Math.floor(Math.random() * 60); z.set(m, (z.get(m) || 0) + p); } cmd('20 × ZINCRBY board … (pipelined)'); draw(); };
    draw();
  });

  SD.register('redis-lock', box => SD.stepper(box, {
    title: 'A Redis lock done safely', h: 310,
    nodes: [
      { id: 'a', label: 'Worker A', kind: 'client', x: 100, y: 70, w: 130 },
      { id: 'b', label: 'Worker B', kind: 'client', x: 100, y: 240, w: 130 },
      { id: 'r', label: 'Redis', kind: 'cache', x: 460, y: 155, w: 140, badge: 'above' },
      { id: 'j', label: 'Job table', kind: 'db', x: 730, y: 155, w: 130, h: 56 }
    ],
    edges: [['a', 'r'], ['b', 'r'], ['a', 'j'], ['b', 'j']],
    scenarios: [{ name: 'Acquire and release', intro: 'Set with NX and an expiry in one command, store a unique token, and release only if the token still matches.', steps: [
      { from: 'a', to: 'r', msg: 'SET lock:job7 tokA NX PX 30000', state: { r: 'lock:job7 = tokA (30 s)' }, text: 'A sets the key only if it does not exist (NX), with a 30-second expiry (PX), atomically. The value is a random token only A knows.' },
      { from: 'b', to: 'r', msg: 'SET … NX', bad: true, text: 'B tries the same and gets nil: the lock is taken. B backs off and retries later.' },
      { from: 'a', to: 'j', msg: 'do the work', text: 'A runs the job. The expiry guarantees the lock is freed even if A crashes.' },
      { from: 'a', to: 'r', msg: 'EVAL: if GET = tokA then DEL', state: { r: '(free)' }, text: 'A releases with a small Lua script that deletes the key only if it still holds A\'s token, so A can never delete a lock that expired and was taken by B.' },
      { at: 'r', msg: 'not enough for correctness', bad: true, text: 'This is fine for efficiency (avoiding duplicate work). If two holders at once would corrupt data, add a fencing token checked by the job table, or use a consensus store such as etcd.' }
    ] }]
  }));

  /* ---------- Proxies ---------- */
  SD.register('proxy-kinds', box => SD.stepper(box, {
    title: 'Forward proxy vs reverse proxy', h: 300,
    nodes: [
      { id: 'u', label: 'Employee laptop', kind: 'client', x: 90, y: 150, w: 140 },
      { id: 'f', label: 'Forward proxy', sub: 'company network', kind: 'edge', x: 300, y: 150, w: 150 },
      { id: 'n', label: 'Internet', kind: 'client', x: 480, y: 60, w: 110 },
      { id: 'r', label: 'Reverse proxy', sub: 'nginx / Envoy', kind: 'edge', x: 560, y: 200, w: 150 },
      { id: 's', label: 'App servers', kind: 'svc', x: 740, y: 200, w: 120 }
    ],
    edges: [['u', 'f'], ['f', 'n'], ['n', 'r'], ['f', 'r'], ['r', 's']],
    scenarios: [
      { name: 'Forward proxy', intro: 'Sits in front of clients and acts on their behalf.', steps: [
        { from: 'u', to: 'f', msg: 'GET news.site', text: 'The laptop is configured to send all web traffic to the company proxy.' },
        { at: 'f', msg: 'policy check, cache', text: 'The proxy checks policy (blocked sites, malware scanning), may serve from its cache, and logs the request.' },
        { from: 'f', to: 'n', msg: 'request (proxy IP)', text: 'It fetches the page itself. The website sees the proxy\'s address, not the laptop\'s.' }
      ] },
      { name: 'Reverse proxy', intro: 'Sits in front of servers and acts on their behalf.', steps: [
        { from: 'n', to: 'r', msg: 'HTTPS api.shop.com', text: 'Users connect to one public address: the reverse proxy.' },
        { at: 'r', msg: 'TLS, auth, rate limit, cache', state: { r: 'terminates TLS' }, text: 'It terminates TLS, can check auth tokens, enforce rate limits, compress, cache responses and route by path.' },
        { from: 'r', to: 's', msg: '/api → app pool', text: 'It forwards to a healthy backend over the private network. Backends are never exposed directly, and can be swapped without clients noticing.' }
      ] }
    ]
  }));

  /* ---------- CDN ---------- */
  SD.register('cdn-path', box => SD.stepper(box, {
    title: 'A request through a CDN', h: 320,
    nodes: [
      { id: 'u', label: 'User in Pune', kind: 'client', x: 90, y: 160, w: 130 },
      { id: 'e', label: 'Edge PoP', sub: 'Mumbai', kind: 'cache', x: 310, y: 160, w: 130, badge: 'above' },
      { id: 'sh', label: 'Origin shield', sub: 'Singapore', kind: 'cache', x: 530, y: 160, w: 140, badge: 'above' },
      { id: 'o', label: 'Origin', sub: 'object storage + app', kind: 'db', x: 740, y: 160, w: 140, h: 60 }
    ],
    edges: [['u', 'e'], ['e', 'sh'], ['sh', 'o']],
    scenarios: [
      { name: 'Edge hit', intro: 'Most requests for popular content end at the nearest edge.', state: { e: 'has logo.v42.png' }, steps: [
        { from: 'u', to: 'e', msg: 'GET /img/logo.v42.png', text: 'DNS (or anycast) sends the user to the nearest point of presence, about 10 ms away.' },
        { from: 'e', to: 'u', msg: '200 (HIT, age 3h)', res: true, text: 'The edge has a fresh copy and answers immediately. The origin never sees this request.' }
      ] },
      { name: 'Miss, through the shield', intro: 'A miss at the edge goes to a regional shield, which collapses requests before they reach the origin.', steps: [
        { from: 'u', to: 'e', msg: 'GET /video/seg_118.ts', text: 'A segment of a new video, not yet cached in Mumbai.' },
        { from: 'e', to: 'sh', msg: 'MISS → shield', text: 'The edge asks the origin shield, a larger regional cache that all edges in the area use.' },
        { from: 'sh', to: 'o', msg: 'MISS → origin (once)', text: 'The shield misses too and fetches from the origin. If 200 edges ask at once, the shield sends just one request (request collapsing).' },
        { from: 'o', to: 'sh', msg: '200, Cache-Control: max-age=31536000', res: true, state: { sh: 'cached' }, text: 'The origin returns the file with caching headers. Video segments never change, so they can be cached for a year.' },
        { from: 'sh', to: 'e', msg: '200', res: true, state: { e: 'cached' }, text: 'The shield and the edge both keep a copy.' },
        { from: 'e', to: 'u', msg: '200 (MISS)', res: true, text: 'The user gets the file. The next user in the area gets an edge hit.' }
      ] },
      { name: 'Update a file', intro: 'Two ways to change content that edges have cached.', state: { e: 'has app.js (old)', sh: 'has app.js (old)' }, steps: [
        { at: 'o', msg: 'deploy app.v43.js', state: { o: 'app.v43.js uploaded' }, text: 'Best: versioned file names. The new build is a new URL, so there is nothing to invalidate. The HTML (short TTL) points to the new name.' },
        { from: 'u', to: 'e', msg: 'GET app.v43.js', text: 'Users load the new name; the first request per edge misses and fills from the shield.' },
        { at: 'e', msg: 'or: purge /app.js', bad: true, state: { e: 'purged' }, text: 'Alternative: call the CDN\'s purge API to drop a path from every edge. It takes seconds to minutes to spread and causes a burst of misses, so keep it for mistakes and urgent takedowns.' }
      ] }
    ]
  }));
}
