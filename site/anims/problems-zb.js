/* Visuals for more problems: dating app matching, ETA service, trending topics, top-K shared articles. */
{
  /* ================= Dating app matching ================= */
  SD.register('dm-exposure', box => {
    const fig = SD.frame(box, 'Who gets shown, who gets matches', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Ranking</span><select id="rk"><option value="pop">Most-liked profiles first</option><option value="bal">Balance exposure + likely mutual interest</option></select></label>
      <label><span>Profiles shown per user per day<output id="o-n"></output></span><input type="range" id="n" min="10" max="100" step="10" value="40"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 260" role="img" aria-label="Bar chart of likes received by 20 profiles"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-m">0</b><span>matches per day (toy model)</span></div><div class="kpi" id="kk-z"><b id="k-z">0</b><span>profiles with no likes</span></div><div class="kpi"><b id="k-t">0</b><span>likes going to the top 4 profiles</span></div></div>
      <p class="note">A match needs two likes. If the ranker shows the most popular profiles to everyone, those few get flooded (and cannot reply to all), while most profiles are never seen. Spreading exposure and predicting mutual interest creates more two-way matches. Bars are likes received by 20 sample profiles.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    const appeal = Array.from({ length: 20 }, (_, i) => 0.9 * Math.exp(-i / 6) + 0.08);
    function render() {
      const bal = $('rk').value === 'bal', n = +$('n').value, users = 200;
      const share = appeal.map((a, i) => bal ? 1 / 20 : Math.pow(a, 2.2));
      const sum = share.reduce((x, y) => x + y, 0);
      const views = share.map(s => users * n * s / sum / 20);
      const likes = views.map((v, i) => v * appeal[i] * (bal ? 0.55 : 0.45));
      const matchRate = likes.map((l, i) => Math.min(1, (bal ? 0.35 : 0.2) * Math.min(1, 25 / Math.max(1, l)) * (appeal[i] < 0.3 && bal ? 1.6 : 1)));
      const matches = likes.reduce((x, l, i) => x + l * matchRate[i], 0);
      const mx = Math.max(...likes), W = 800, H = 210, bw = W / 20;
      let s = `<rect x="10" y="10" width="${W}" height="${H + 30}" fill="var(--panel2)" rx="6"/>`;
      likes.forEach((l, i) => { const h = l / Math.max(mx, 1) * (H - 20); s += `<rect x="${12 + i * bw + 4}" y="${10 + H - h}" width="${bw - 8}" height="${h}" rx="3" fill="${i < 4 ? '#e8251a' : '#2f5fd0'}"/>`; if (l < 0.5) s += `<text x="${12 + i * bw + bw / 2}" y="${10 + H - 4}" text-anchor="middle" style="font:600 11px Inter;fill:var(--red)">0</text>`; });
      s += `<text x="20" y="${10 + H + 22}" style="font:12px Inter;fill:var(--mute)">profiles ordered from most to least liked by default →</text>`;
      svg.innerHTML = s;
      const zero = likes.filter(l => l < 0.5).length, tot = likes.reduce((x, y) => x + y, 0);
      $('o-n').textContent = ': ' + n; $('k-m').textContent = Math.round(matches);
      $('k-z').textContent = zero + ' of 20'; $('kk-z').classList.toggle('hot', zero > 3);
      $('k-t').textContent = Math.round(100 * likes.slice(0, 4).reduce((x, y) => x + y, 0) / tot) + '%';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('dm-flow', box => SD.stepper(box, {
    title: 'Building a deck and detecting a match', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'User A', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'rec', label: 'Deck service', sub: 'candidates + ranker', kind: 'svc', x: 290, y: 90, w: 170, badge: 'above' },
      { id: 'geo', label: 'Profiles by area', sub: 'geo + filters', kind: 'db', x: 540, y: 90, w: 170 },
      { id: 'sw', label: 'Swipe service', kind: 'svc', x: 290, y: 300, w: 150, badge: 'below' },
      { id: 'lk', label: 'Likes store', sub: 'key (from, to)', kind: 'cache', x: 540, y: 300, w: 160 },
      { id: 'm', label: 'Matches + chat', kind: 'queue', x: 780, y: 300, w: 150 }
    ],
    edges: [['u', 'rec'], ['rec', 'geo'], ['u', 'sw'], ['sw', 'lk'], ['sw', 'm']],
    scenarios: [
      { name: 'Deck and match', intro: 'Most work happens before the user swipes.', steps: [
        { from: 'u', to: 'rec', msg: 'next 50 profiles', text: 'Decks are precomputed in batches and refreshed as the user swipes.' },
        { from: 'rec', to: 'geo', msg: 'within 15 km, age 26–34, wants same', text: 'Hard filters both ways: A fits B\'s preferences and B fits A\'s. Exclude already-seen and blocked (a per-user seen set or Bloom filter).' },
        { from: 'rec', to: 'u', msg: 'ranked deck', text: 'Rank by predicted mutual like, with exposure balancing and freshness boosts for new profiles.' },
        { from: 'u', to: 'sw', msg: 'A likes B', text: 'Swipes are tiny writes; very high volume.' },
        { from: 'sw', to: 'lk', msg: 'write (A→B); read (B→A)?', text: 'One write and one point lookup. Store likes keyed so the reverse check is a single key read.' },
        { from: 'sw', to: 'm', msg: 'B already liked A → match', res: true, text: 'Create the match once (idempotent on the sorted pair), notify both, open a chat.' }
      ] }
    ]
  }));

  /* ================= ETA service ================= */
  SD.register('eta-blend', box => {
    const fig = SD.frame(box, 'ETA from road segments', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Departure time<output id="o-h"></output></span><input type="range" id="h" min="0" max="23" value="9"></label>
      <label><span>Speeds used</span><select id="m"><option value="hist">Historical for this hour</option><option value="live">Live only</option><option value="blend">Blend: live near, historical far</option></select></label>
      <label class="chk" style="align-self:end"><input type="checkbox" id="inc"> Accident on segment 4</label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Segment</th><th>Length</th><th>Reached at</th><th>Speed used</th><th>Time</th></tr></thead><tbody id="tb"></tbody></table></div>
      <div class="kpis"><div class="kpi"><b id="k-e">0</b><span>predicted ETA</span></div><div class="kpi" id="kk-a"><b id="k-a">0</b><span>actual (simulated)</span></div></div>
      <p class="note">An ETA is the sum of segment travel times. Live speeds are best for the next few minutes; by the time you reach a far segment, conditions will have changed, so the historical pattern for that time is better. A learned model then corrects the sum (turns, signals, pickup time).</p>`;
    const $ = id => b.querySelector('#' + id);
    const SEG = [{ n: 'Home street', km: 0.8, free: 30 }, { n: 'Ring road', km: 6, free: 60 }, { n: 'Flyover', km: 3, free: 70 }, { n: 'Market road', km: 2.5, free: 40 }, { n: 'Tech park lane', km: 1.2, free: 25 }];
    const rush = h => 1 - 0.55 * (Math.exp(-((h - 9.5) ** 2) / 3) + Math.exp(-((h - 18.5) ** 2) / 3));
    function render() {
      const h = +$('h').value, m = $('m').value, inc = $('inc').checked;
      let tPred = 0, tAct = 0, rows = '';
      SEG.forEach((s, i) => {
        const hNowPred = h + tPred / 60, hNowAct = h + tAct / 60;
        const hist = s.free * rush(hNowPred), liveNow = s.free * rush(h) * (inc && i === 3 ? 0.25 : 1);
        const actual = s.free * rush(hNowAct) * (inc && i === 3 && tAct < 40 ? 0.25 : 1);
        const near = tPred < 10;
        const used = m === 'hist' ? hist : m === 'live' ? liveNow : (near || (inc && i === 3) ? liveNow : hist);
        const t = s.km / used * 60; tPred += t; tAct += s.km / actual * 60;
        rows += `<tr><td>${i + 1}. ${s.n}</td><td>${s.km} km</td><td>+${Math.round(tPred - t)} min</td><td>${Math.round(used)} km/h</td><td>${t.toFixed(1)} min</td></tr>`;
      });
      $('tb').innerHTML = rows; $('o-h').textContent = ': ' + String(h).padStart(2, '0') + ':00';
      $('k-e').textContent = Math.round(tPred) + ' min'; $('k-a').textContent = Math.round(tAct) + ' min';
      $('kk-a').classList.toggle('hot', Math.abs(tAct - tPred) > 3);
    }
    b.addEventListener('input', render); render();
  });

  SD.register('eta-flow', box => SD.stepper(box, {
    title: 'Answering "how long?" in milliseconds', h: 400, w: 880,
    nodes: [
      { id: 'c', label: 'Apps and services', kind: 'client', x: 90, y: 190, w: 150 },
      { id: 'eta', label: 'ETA service', kind: 'svc', x: 300, y: 190, w: 140, badge: 'above' },
      { id: 'rt', label: 'Router', sub: 'graph in memory', kind: 'svc', x: 520, y: 80, w: 160 },
      { id: 'sp', label: 'Segment speeds', sub: 'live + historical', kind: 'cache', x: 520, y: 300, w: 170 },
      { id: 'ml', label: 'Correction model', kind: 'svc', x: 760, y: 190, w: 160, badge: 'below' },
      { id: 'gps', label: 'GPS traces stream', kind: 'queue', x: 760, y: 330, w: 170 }
    ],
    edges: [['c', 'eta'], ['eta', 'rt'], ['rt', 'sp'], ['eta', 'ml'], ['gps', 'sp']],
    scenarios: [
      { name: 'One ETA', intro: 'Route, sum segments, correct.', steps: [
        { from: 'c', to: 'eta', msg: 'A → B, depart now, car', text: 'Callers include rider apps, dispatch and pricing; batch requests (many drivers to one pickup) are common.' },
        { from: 'eta', to: 'rt', msg: 'best route', text: 'Shortest path over a road graph with precomputed shortcuts (contraction hierarchies or similar) so it takes milliseconds.' },
        { from: 'rt', to: 'sp', msg: 'speeds for 140 segments at their arrival times', text: 'Live speeds for near segments, historical profiles (by weekday and 15-minute slot) for far ones.' },
        { from: 'eta', to: 'ml', msg: 'route features + raw sum', text: 'A model learns the leftover error: turns, lights, pickup and drop-off time, weather.' },
        { from: 'ml', to: 'c', msg: '17 min (p50), 21 min (p90)', res: true, text: 'Return a range when the caller needs it; log the prediction to compare with the actual trip.' }
      ] },
      { name: 'Keep speeds fresh', intro: 'Every moving phone is a sensor.', steps: [
        { from: 'gps', to: 'sp', msg: 'map-match traces → segment speeds per minute', text: 'Traces are snapped to roads, then averaged per segment in short windows. Few samples? Fall back to historical.' },
        { from: 'sp', to: 'rt', msg: 'updated weights', res: true, text: 'Routers pick up new speeds every minute without rebuilding the whole graph.' }
      ] }
    ]
  }));

  /* ================= Trending topics ================= */
  SD.register('tr-velocity', box => {
    const fig = SD.frame(box, 'Trending means unusual, not just big', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Score by</span><select id="s"><option value="raw">Mentions in the last hour</option><option value="vel">Last hour ÷ usual for this hour</option></select></label>
      <label><span>Hour of day<output id="o-h"></output></span><input type="range" id="h" min="0" max="23" value="21"></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>#</th><th>Topic</th><th>Last hour</th><th>Usual</th><th>Score</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">"Good morning" is huge every morning and never news. A topic that is ten times its usual level is. Normalising by a per-topic baseline for the same hour finds real spikes; a minimum count stops tiny topics jumping from 1 to 10 mentions.</p>`;
    const $ = id => b.querySelector('#' + id);
    const T = [
      { n: '#goodmorning', base: h => 9000 * Math.exp(-((h - 8) ** 2) / 4) + 300, spike: () => 1 },
      { n: '#cricket', base: () => 4000, spike: h => h >= 19 ? 2.2 : 1 },
      { n: '#monsoon', base: () => 600, spike: h => h >= 16 ? 9 : 1 },
      { n: '#newphone', base: () => 2500, spike: () => 1.1 },
      { n: '#metroline3', base: () => 80, spike: h => h >= 20 ? 30 : 1 },
      { n: '#weekend', base: h => 3000 + 1500 * Math.sin(h / 4), spike: () => 1 },
      { n: '#tinytopic', base: () => 1, spike: () => 12 }
    ];
    function render() {
      const vel = $('s').value === 'vel', h = +$('h').value;
      const rows = T.map(t => { const u = t.base(h), now = Math.round(u * t.spike(h)); const score = vel ? (now < 200 ? 0 : now / u) : now; return { n: t.n, now, u: Math.round(u), score }; }).sort((a, c) => c.score - a.score);
      $('tb').innerHTML = rows.map((r, i) => `<tr style="${i < 3 ? 'font-weight:700' : ''}"><td>${i + 1}</td><td>${r.n}</td><td>${r.now.toLocaleString('en-US')}</td><td>${r.u.toLocaleString('en-US')}</td><td>${vel ? (r.score ? r.score.toFixed(1) + '×' : 'too small') : r.score.toLocaleString('en-US')}</td></tr>`).join('');
      $('o-h').textContent = ': ' + String(h).padStart(2, '0') + ':00';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('tr-flow', box => SD.stepper(box, {
    title: 'From posts to a trending list per region', h: 400, w: 880,
    nodes: [
      { id: 'p', label: 'New posts', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'k', label: 'Post stream', kind: 'queue', x: 260, y: 190, w: 130 },
      { id: 'ex', label: 'Extract + clean', sub: 'hashtags, entities', kind: 'svc', x: 450, y: 80, w: 170 },
      { id: 'cnt', label: 'Windowed counts', sub: 'per topic, region', kind: 'svc', x: 450, y: 300, w: 170, badge: 'below' },
      { id: 'sc', label: 'Scorer', sub: 'vs baseline, filters', kind: 'svc', x: 690, y: 190, w: 160, badge: 'above' },
      { id: 'out', label: 'Trending lists', kind: 'cache', x: 690, y: 330, w: 150 }
    ],
    edges: [['p', 'k'], ['k', 'ex'], ['ex', 'cnt'], ['cnt', 'sc'], ['sc', 'out']],
    scenarios: [
      { name: 'Every minute', intro: 'Counts stream in; lists are recomputed on a short cycle.', steps: [
        { from: 'p', to: 'k', msg: '"Metro line 3 finally open! #metroline3"', text: 'Every post is an event with language and coarse location.' },
        { from: 'k', to: 'ex', msg: 'extract topics', text: 'Hashtags, named entities and phrases; normalise case and spelling variants into one topic.' },
        { from: 'ex', to: 'cnt', msg: '(metroline3, Mumbai) +1', text: 'Sliding windows (5 min, 1 h) per topic and region; distinct authors counted with HyperLogLog so one account cannot inflate a topic.' },
        { from: 'cnt', to: 'sc', msg: 'counts + baselines', text: 'Score = current rate ÷ expected rate for this hour, with a minimum volume and decay so topics fade.' },
        { from: 'sc', to: 'out', msg: 'top 30 per region, after safety filters', res: true, text: 'Spam, coordinated campaigns and unsafe topics are filtered; lists are cached and served to everyone in the region.' }
      ] }
    ]
  }));

  /* ================= Top-K shared articles ================= */
  SD.register('tka-dedupe', box => {
    const fig = SD.frame(box, 'Counting shares fairly over a window', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Window</span><select id="w"><option value="1">Last hour</option><option value="24" selected>Last 24 hours</option><option value="168">Last 7 days</option></select></label>
      <label><span>Count</span><select id="c"><option value="all">Every share event</option><option value="uniq">Distinct sharers only</option></select></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>#</th><th>Article</th><th>Shares in window</th><th>Notes</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">One bot sharing an article 5,000 times should not top the list. Counting distinct users per article (exactly for small counts, or with HyperLogLog sketches) removes that. The window decides what "top" means: an hour favours breaking news, a week favours long-lived explainers.</p>`;
    const $ = id => b.querySelector('#' + id);
    const A = [
      { n: 'Budget 2027 explained', by: { 1: 900, 24: 21000, 168: 64000 }, u: 0.92 },
      { n: 'Live: cyclone landfall', by: { 1: 6200, 24: 30000, 168: 31000 }, u: 0.9 },
      { n: 'Ten cheap travel hacks', by: { 1: 5400, 24: 26000, 168: 27000 }, u: 0.12, note: 'one network re-sharing' },
      { n: 'How UPI really works', by: { 1: 300, 24: 9000, 168: 52000 }, u: 0.95 },
      { n: 'Election results', by: { 1: 2500, 24: 18000, 168: 40000 }, u: 0.88 }
    ];
    function render() {
      const w = +$('w').value, uq = $('c').value === 'uniq';
      const rows = A.map(a => ({ ...a, v: Math.round(a.by[w] * (uq ? a.u : 1)) })).sort((x, y) => y.v - x.v);
      $('tb').innerHTML = rows.map((r, i) => `<tr style="${i < 3 ? 'font-weight:700' : ''}"><td>${i + 1}</td><td>${r.n}</td><td>${r.v.toLocaleString('en-US')}</td><td style="font-weight:400;color:${r.note && !uq ? 'var(--red)' : 'var(--mute)'}">${r.note ? (uq ? 'repeats removed' : r.note) : ''}</td></tr>`).join('');
    }
    b.addEventListener('input', render); render();
  });

  SD.register('tka-flow', box => SD.stepper(box, {
    title: 'Share events to a top-K list per window', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Share buttons', kind: 'client', x: 80, y: 190, w: 130 },
      { id: 'k', label: 'Share events', kind: 'queue', x: 270, y: 190, w: 130 },
      { id: 'agg', label: 'Minute buckets', sub: 'per article: count + HLL', kind: 'svc', x: 490, y: 80, w: 200, badge: 'above' },
      { id: 'kv', label: 'Bucket store', kind: 'db', x: 490, y: 300, w: 140 },
      { id: 'tk', label: 'Top-K builder', sub: 'merge buckets per window', kind: 'svc', x: 740, y: 190, w: 190 },
      { id: 'c', label: 'Cached lists', kind: 'cache', x: 740, y: 330, w: 140 }
    ],
    edges: [['u', 'k'], ['k', 'agg'], ['agg', 'kv'], ['kv', 'tk'], ['tk', 'c']],
    scenarios: [
      { name: 'Build the lists', intro: 'Pre-aggregate small buckets; combine them into any window.', steps: [
        { from: 'u', to: 'k', msg: 'user 81 shared article 5521', text: 'Events carry user, article, time and channel.' },
        { from: 'k', to: 'agg', msg: 'partition by article', text: 'Each worker owns some articles and keeps per-minute counts plus a small distinct-user sketch.' },
        { from: 'agg', to: 'kv', msg: 'flush minute bucket', text: 'Minute buckets roll up into hour and day buckets to keep merges cheap.' },
        { from: 'kv', to: 'tk', msg: 'sum 24 hour buckets per article', text: 'Each worker computes its local top K; a final step merges the small local lists.' },
        { from: 'tk', to: 'c', msg: 'top 100 for 1h, 24h, 7d', res: true, text: 'Recomputed every minute (1 h) or every few minutes (longer windows); readers hit the cache.' }
      ] }
    ]
  }));
}
