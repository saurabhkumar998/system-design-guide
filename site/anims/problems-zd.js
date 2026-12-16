/* Visuals for more problems: metrics aggregation, real-time dashboard, video recommendations, search ranking. */
{
  /* ================= Metrics aggregation ================= */
  SD.register('ma-pct', box => {
    const fig = SD.frame(box, 'You cannot average percentiles', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Requests on the slow host (host 4)<output id="o-s"></output></span><input type="range" id="s" min="1" max="60" value="10"></label>
      <label><span>Host 4 latency<output id="o-l"></output></span><input type="range" id="l" min="100" max="2000" step="50" value="900"></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Host</th><th>Share of requests</th><th>p99 on this host</th></tr></thead><tbody id="tb"></tbody></table></div>
      <div class="kpis"><div class="kpi" id="kk-a"><b id="k-a">0</b><span>average of host p99s (wrong)</span></div><div class="kpi"><b id="k-m">0</b><span>p99 from merged histograms</span></div><div class="kpi"><b id="k-t">0</b><span>true p99 over all requests</span></div></div>
      <p class="note">Each host reports a histogram (counts per latency bucket), not a percentile. Histograms add up exactly across hosts and time, so the merged p99 matches the truth to within one bucket width. Averaging per-host p99s ignores how many requests each host served.</p>`;
    const $ = id => b.querySelector('#' + id);
    let seed; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    function sample(n, med) { const out = []; for (let i = 0; i < n; i++) { const u = rnd(), v = rnd(); const z = Math.sqrt(-2 * Math.log(u + 1e-9)) * Math.cos(6.283 * v); out.push(med * Math.exp(0.35 * z)); } return out; }
    const pct = (a, p) => { const s = a.slice().sort((x, y) => x - y); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };
    const EDGES = []; for (let e = 10; e < 5000; e *= 1.1) EDGES.push(e);
    const hist = a => { const h = new Array(EDGES.length + 1).fill(0); a.forEach(x => { let i = EDGES.findIndex(e => x <= e); if (i < 0) i = EDGES.length; h[i]++; }); return h; };
    function render() {
      seed = 21; const share = +$('s').value, L = +$('l').value, total = 6000;
      const n4 = Math.round(total * share / 100), n = Math.round((total - n4) / 3);
      const H = [sample(n, 80), sample(n, 90), sample(n, 85), sample(n4, L)];
      const p99s = H.map(a => pct(a, 0.99)), all = H.flat();
      const merged = H.map(hist).reduce((acc, h) => acc.map((v, i) => v + h[i]));
      let c = 0, target = 0.99 * all.length, mp = 0; for (let i = 0; i < merged.length; i++) { c += merged[i]; if (c >= target) { mp = EDGES[Math.min(i, EDGES.length - 1)]; break; } }
      const avg = p99s.reduce((a, x) => a + x, 0) / 4, truth = pct(all, 0.99);
      $('tb').innerHTML = H.map((a, i) => `<tr><td>Host ${i + 1}</td><td>${Math.round(100 * a.length / all.length)}%</td><td>${Math.round(p99s[i])} ms</td></tr>`).join('');
      $('k-a').textContent = Math.round(avg) + ' ms'; $('k-m').textContent = '≈ ' + Math.round(mp) + ' ms'; $('k-t').textContent = Math.round(truth) + ' ms';
      $('kk-a').classList.toggle('hot', Math.abs(avg - truth) / truth > 0.15);
      $('o-s').textContent = ': ' + share + '%'; $('o-l').textContent = ': median ' + L + ' ms';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('ma-flow', box => SD.stepper(box, {
    title: 'From a counter in code to a graph', h: 400, w: 880,
    nodes: [
      { id: 'app', label: 'Services', sub: 'client library', kind: 'client', x: 80, y: 190, w: 130 },
      { id: 'ag', label: 'Local agent', sub: 'pre-aggregates 10 s', kind: 'svc', x: 280, y: 190, w: 160 },
      { id: 'k', label: 'Ingest stream', kind: 'queue', x: 490, y: 190, w: 140 },
      { id: 'roll', label: 'Rollup workers', sub: '1 min, 1 h', kind: 'svc', x: 700, y: 80, w: 160, badge: 'above' },
      { id: 'ts', label: 'Time-series store', kind: 'db', x: 700, y: 300, w: 170 },
      { id: 'q', label: 'Query + alerts', kind: 'cache', x: 490, y: 330, w: 150, badge: 'below' }
    ],
    edges: [['app', 'ag'], ['ag', 'k'], ['k', 'roll'], ['k', 'ts'], ['roll', 'ts'], ['ts', 'q']],
    scenarios: [
      { name: 'One latency measurement', intro: 'Aggregate as early as possible, without losing what you need later.', steps: [
        { from: 'app', to: 'ag', msg: 'http_latency{route="/pay"} 182 ms', text: 'The library updates an in-process histogram; no network call per request.' },
        { from: 'ag', to: 'k', msg: 'every 10 s: counters, histogram buckets', text: 'One small message per series per interval instead of one per request.' },
        { from: 'k', to: 'ts', msg: 'raw 10 s points', text: 'Kept for days at full resolution.' },
        { from: 'k', to: 'roll', msg: 'merge across hosts and time', text: 'Counters sum, histograms add bucket by bucket, gauges keep min, max and last.' },
        { from: 'roll', to: 'ts', msg: '1 min and 1 h rollups', text: 'Kept for months and years; old raw data expires.' },
        { from: 'ts', to: 'q', msg: 'p99 over 5 min, all hosts', res: true, text: 'Queries choose the coarsest resolution that fits the time range; alert rules run on the same data every minute.' }
      ] }
    ]
  }));

  /* ================= Real-time dashboard ================= */
  SD.register('rd-load', box => {
    const fig = SD.frame(box, 'Polling vs computing once and pushing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Open dashboards<output id="o-v"></output></span><input type="range" id="v" min="1" max="5" step="0.1" value="4"></label>
      <label><span>Widgets per dashboard<output id="o-w"></output></span><input type="range" id="w" min="1" max="30" value="12"></label>
      <label><span>Refresh every<output id="o-r"></output></span><input type="range" id="r" min="1" max="60" value="5"></label></div>
      <div class="kpis"><div class="kpi" id="kk-p"><b id="k-p">0</b><span>queries per second if every viewer polls the database</span></div><div class="kpi"><b id="k-s">0</b><span>queries per second if each distinct widget is computed once</span></div><div class="kpi"><b id="k-m">0</b><span>push messages per second to viewers</span></div></div>
      <p class="note">Most viewers look at the same dashboards (say 300 distinct widget queries in total). Compute each distinct query once per refresh, or keep it updated incrementally from the event stream, and push the result to everyone watching. Database load then depends on distinct queries, not on viewers.</p>`;
    const $ = id => b.querySelector('#' + id);
    function render() {
      const V = Math.round(10 ** +$('v').value), W = +$('w').value, R = +$('r').value, distinct = Math.min(300, V * W);
      const poll = V * W / R, shared = distinct / R, push = V * W / R;
      $('o-v').textContent = ': ' + V.toLocaleString('en-US'); $('o-w').textContent = ': ' + W; $('o-r').textContent = ': ' + R + ' s';
      $('k-p').textContent = SD.fmt(poll); $('kk-p').classList.toggle('hot', poll > 2000); $('k-s').textContent = SD.fmt(shared); $('k-m').textContent = SD.fmt(push);
    }
    b.addEventListener('input', render); render();
  });

  SD.register('rd-flow', box => SD.stepper(box, {
    title: 'An order appears on a live dashboard', h: 400, w: 880,
    nodes: [
      { id: 'src', label: 'Order service', kind: 'client', x: 80, y: 190, w: 130 },
      { id: 'k', label: 'Event stream', kind: 'queue', x: 270, y: 190, w: 130 },
      { id: 'sp', label: 'Stream job', sub: 'windows per minute', kind: 'svc', x: 470, y: 80, w: 160, badge: 'above' },
      { id: 'st', label: 'Serving store', sub: 'latest aggregates', kind: 'cache', x: 470, y: 300, w: 170 },
      { id: 'gw', label: 'Push gateway', sub: 'websockets, topics', kind: 'svc', x: 690, y: 190, w: 170, badge: 'below' },
      { id: 'ui', label: 'Dashboards', kind: 'client', x: 860, y: 300, w: 110 }
    ],
    edges: [['src', 'k'], ['k', 'sp'], ['sp', 'st'], ['st', 'gw'], ['gw', 'ui']],
    scenarios: [
      { name: 'Live update', intro: 'Seconds from event to screen.', steps: [
        { from: 'src', to: 'k', msg: 'OrderPlaced ₹1,240, Pune', text: 'Business events are published by the services that own them.' },
        { from: 'k', to: 'sp', msg: 'update revenue/min, orders by city', text: 'Incremental aggregation in event-time windows; late events update past windows within an allowed lateness.' },
        { from: 'sp', to: 'st', msg: 'write latest values', text: 'A small key-value or analytics store holds the current numbers and recent history for charts.' },
        { from: 'st', to: 'gw', msg: 'topic "sales-overview" changed', text: 'Changes are published per topic; the gateway coalesces bursts to at most a few updates per second.' },
        { from: 'gw', to: 'ui', msg: 'delta to 4,000 viewers', res: true, text: 'On connect, a viewer gets a snapshot, then deltas. On reconnect, it asks for changes since its last version.' }
      ] }
    ]
  }));

  /* ================= Video recommendations ================= */
  SD.register('vr-explore', box => {
    const fig = SD.frame(box, 'Exploit what works or explore new videos', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Slots given to exploration<output id="o-e"></output></span><input type="range" id="e" min="0" max="40" value="10"></label>
      <label><span>Optimise for</span><select id="g"><option value="click">Clicks</option><option value="watch">Satisfied watch time</option></select></label></div>
      <div class="kpis"><div class="kpi"><b id="k-c">0</b><span>click rate today</span></div><div class="kpi"><b id="k-n">0</b><span>new videos getting a fair first test</span></div><div class="kpi" id="kk-r"><b id="k-r">0</b><span>users still active after 3 months (toy model)</span></div></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="A 20-slot home feed split into exploit and explore"></svg></div>
      <p class="note">With no exploration, the model only learns about videos it already shows, so new creators never get a chance and feeds narrow. Some exploration costs a little click rate today and keeps the catalogue and users healthy. Optimising for clicks alone rewards clickbait; satisfied watch time (and surveys) tracks long-term value better.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    function render() {
      const e = +$('e').value / 100, watch = $('g').value === 'watch';
      const ctr = (watch ? 7.4 : 8.6) * (1 - 0.35 * e), fresh = Math.min(98, 8 + 230 * e), ret = Math.min(80, (watch ? 66 : 58) + 40 * e - 90 * Math.max(0, e - 0.2) ** 2);
      $('o-e').textContent = ': ' + Math.round(e * 100) + '%'; $('k-c').textContent = ctr.toFixed(1) + '%'; $('k-n').textContent = Math.round(fresh) + '%'; $('k-r').textContent = Math.round(ret) + '%';
      $('kk-r').classList.toggle('hot', ret < 60);
      const ex = Math.round(20 * e), pos = new Set(); for (let k = 0; k < ex; k++) pos.add(Math.floor((k + 0.5) * 20 / ex)); let s = '';
      for (let i = 0; i < 20; i++) s += `<rect x="${12 + i * 40}" y="14" width="34" height="50" rx="5" fill="${pos.has(i) ? '#7a4fd6' : '#2f5fd0'}"/>`;
      s += `<text x="12" y="82" style="font:11px Inter;fill:var(--mute)">blue: best predicted videos · purple: exploration (new or uncertain videos)</text>`;
      svg.innerHTML = s;
    }
    b.addEventListener('input', render); render();
  });

  SD.register('vr-flow', box => SD.stepper(box, {
    title: 'Building a home feed in 150 ms', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Viewer', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'rec', label: 'Recommendation service', kind: 'svc', x: 300, y: 190, w: 200, badge: 'above' },
      { id: 'cg', label: 'Candidate sources', sub: 'embeddings, subs, trending', kind: 'cache', x: 560, y: 70, w: 210 },
      { id: 'fs', label: 'Feature store', kind: 'db', x: 560, y: 200, w: 140 },
      { id: 'rk', label: 'Ranker + rules', sub: 'multi-task model', kind: 'svc', x: 560, y: 330, w: 170, badge: 'below' },
      { id: 'log', label: 'Impression + watch logs', kind: 'queue', x: 800, y: 260, w: 170 }
    ],
    edges: [['u', 'rec'], ['rec', 'cg'], ['rec', 'fs'], ['rec', 'rk'], ['u', 'log']],
    scenarios: [
      { name: 'Open the app', intro: 'Many cheap sources, then one expensive ranker.', steps: [
        { from: 'u', to: 'rec', msg: 'home feed, user 51', text: 'Context: device, time, recent watches in this session.' },
        { from: 'rec', to: 'cg', msg: '~2,000 candidates', text: 'Nearest neighbours of the user embedding, new uploads from subscriptions, trending in region, exploration pool.' },
        { from: 'rec', to: 'fs', msg: 'features for user and 2,000 videos', text: 'Video stats, freshness, user history, creator signals; precomputed and cached.' },
        { from: 'rec', to: 'rk', msg: 'score: click, watch time, like, skip', text: 'One model predicts several outcomes; a weighted value combines them.' },
        { from: 'rk', to: 'u', msg: '20 videos after diversity and policy rules', res: true, text: 'Limit per creator and topic, remove watched and unsafe, insert exploration slots.' },
        { from: 'u', to: 'log', msg: 'impressions, clicks, watch seconds', text: 'Logged with the model version, for training tomorrow\'s models and for A/B analysis.' }
      ] }
    ]
  }));

  /* ================= Search ranking ================= */
  SD.register('sr-weights', box => {
    const fig = SD.frame(box, 'Blending ranking signals', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Text match weight<output id="o-t"></output></span><input type="range" id="t" min="0" max="10" value="6"></label>
      <label><span>Popularity weight<output id="o-p"></output></span><input type="range" id="p" min="0" max="10" value="2"></label>
      <label><span>Freshness weight<output id="o-f"></output></span><input type="range" id="f" min="0" max="10" value="2"></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>#</th><th>Result for "python async tutorial"</th><th>Judged</th><th>Score</th></tr></thead><tbody id="tb"></tbody></table></div>
      <div class="kpis"><div class="kpi" id="kk-n"><b id="k-n">0</b><span>NDCG@5 against human judgements (1.0 is perfect)</span></div></div>
      <p class="note">Each document has signals; ranking combines them. Hand-tuned weights get you started; learning-to-rank fits the combination from judged queries and clicks. NDCG rewards putting the most relevant results at the very top.</p>`;
    const $ = id => b.querySelector('#' + id);
    const D = [
      { n: 'Async IO in Python: a complete walkthrough', t: 0.95, p: 0.6, f: 0.5, rel: 3 },
      { n: 'Python asyncio official docs', t: 0.8, p: 0.95, f: 0.7, rel: 3 },
      { n: 'Python tutorial for beginners (2014)', t: 0.55, p: 0.9, f: 0.05, rel: 1 },
      { n: 'Async/await in JavaScript explained', t: 0.6, p: 0.85, f: 0.8, rel: 0 },
      { n: 'Hot take: async Python is overrated (yesterday)', t: 0.5, p: 0.3, f: 1.0, rel: 1 },
      { n: 'Trio vs asyncio: structured concurrency', t: 0.7, p: 0.35, f: 0.6, rel: 2 }
    ];
    function render() {
      const wt = +$('t').value, wp = +$('p').value, wf = +$('f').value, s = wt + wp + wf || 1;
      const R = D.map(d => ({ ...d, sc: (wt * d.t + wp * d.p + wf * d.f) / s })).sort((a, c) => c.sc - a.sc);
      const dcg = a => a.slice(0, 5).reduce((x, d, i) => x + (2 ** d.rel - 1) / Math.log2(i + 2), 0);
      const nd = dcg(R) / dcg(D.slice().sort((a, c) => c.rel - a.rel));
      const lab = ['not relevant', 'somewhat', 'relevant', 'perfect'];
      $('tb').innerHTML = R.map((d, i) => `<tr><td>${i + 1}</td><td>${d.n}</td><td style="color:${d.rel === 0 ? 'var(--red)' : ''}">${lab[d.rel]}</td><td>${d.sc.toFixed(2)}</td></tr>`).join('');
      $('k-n').textContent = nd.toFixed(3); $('kk-n').classList.toggle('hot', nd < 0.9);
      $('o-t').textContent = ': ' + wt; $('o-p').textContent = ': ' + wp; $('o-f').textContent = ': ' + wf;
    }
    b.addEventListener('input', render); render();
  });

  SD.register('sr-flow', box => SD.stepper(box, {
    title: 'A query through retrieval and ranking', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Searcher', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'qu', label: 'Query understanding', sub: 'spelling, synonyms, intent', kind: 'svc', x: 300, y: 80, w: 210, badge: 'above' },
      { id: 'ret', label: 'Retrieval', sub: 'inverted index + vectors', kind: 'cache', x: 300, y: 300, w: 200 },
      { id: 'l1', label: 'Fast ranker', sub: 'top 1,000', kind: 'svc', x: 560, y: 300, w: 150 },
      { id: 'l2', label: 'Deep ranker', sub: 'top 100', kind: 'svc', x: 560, y: 80, w: 150, badge: 'above' },
      { id: 'log', label: 'Clicks + judgements', kind: 'queue', x: 800, y: 190, w: 160 }
    ],
    edges: [['u', 'qu'], ['qu', 'ret'], ['ret', 'l1'], ['l1', 'l2'], ['l2', 'u'], ['u', 'log']],
    scenarios: [
      { name: 'Search', intro: 'Each stage is slower and smarter on fewer documents.', steps: [
        { from: 'u', to: 'qu', msg: '"pyhton async tutorial"', text: 'Fix spelling, expand synonyms (asyncio), detect intent (learning) and language.' },
        { from: 'qu', to: 'ret', msg: 'terms + query embedding', text: 'Lexical matches from the inverted index and semantic matches from a vector index, merged: about 10,000 documents.' },
        { from: 'ret', to: 'l1', msg: 'cheap features: BM25, popularity, freshness', text: 'A light model trims to 1,000 in a few milliseconds per shard.' },
        { from: 'l1', to: 'l2', msg: 'rich features, cross-encoder on top 100', text: 'The expensive model only sees the best candidates.' },
        { from: 'l2', to: 'u', msg: '10 results + snippets', res: true, text: 'Business rules (diversity, safety) apply last.' },
        { from: 'u', to: 'log', msg: 'clicks, dwell, reformulations', text: 'Clicks are biased by position, so training corrects for it; human judgements give clean labels for offline evaluation.' }
      ] }
    ]
  }));
}
