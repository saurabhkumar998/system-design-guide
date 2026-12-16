/* Visuals for more problems: leaderboard, user analytics pipeline, celebrity like counts, on-call escalation. */
{
  /* ================= Leaderboard ================= */
  SD.register('lb-rank', box => {
    const fig = SD.frame(box, 'Exact rank vs bucketed rank for 100M players', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Your score<output id="o-s"></output></span><input type="range" id="s" min="0" max="10000" step="10" value="7420"></label>
      <label><span>Bucket width (points)<output id="o-w"></output></span><input type="range" id="w" min="1" max="500" value="100"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 220" role="img" aria-label="Score distribution with your position"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-e">0</b><span>exact rank (sorted set)</span></div><div class="kpi"><b id="k-a">0</b><span>bucketed rank estimate</span></div><div class="kpi" id="kk-x"><b id="k-x">0</b><span>estimate error</span></div><div class="kpi"><b id="k-m">0</b><span>memory: sorted set / buckets</span></div></div>
      <p class="note">The top players need exact ranks, and a sorted set gives them in O(log n). For the other 99.9%, "you are around #3,120,000" is enough: count players per score bucket, and your rank is the sum of all higher buckets plus a guess inside yours. Use exact sorted sets for the top 10,000 and buckets for everyone else.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg'), N = 1e8;
    const dens = x => Math.exp(-((x - 3500) ** 2) / (2 * 1500 ** 2)) + 0.25 * Math.exp(-((x - 7000) ** 2) / (2 * 900 ** 2));
    const STEP = 10, xs = []; for (let x = 0; x <= 10000; x += STEP) xs.push(x);
    const dv = xs.map(dens), tot = dv.reduce((a, c) => a + c, 0);
    const above = s => { let c = 0; xs.forEach((x, i) => { if (x > s) c += dv[i]; }); return c / tot * N; };
    function render() {
      const s = +$('s').value, w = +$('w').value;
      const exact = Math.round(above(s)) + 1;
      const bLo = Math.floor(s / w) * w, bHi = bLo + w;
      const inBucket = above(bLo - STEP) - above(bHi - STEP);
      const est = Math.round(above(bHi - STEP) + inBucket / 2) + 1;
      const err = Math.abs(est - exact);
      const X = v => 20 + v / 10000 * 780, mx = Math.max(...dv);
      let p = `M20,190 ` + xs.map((x, i) => `L${X(x).toFixed(1)},${(190 - dv[i] / mx * 160).toFixed(1)}`).join(' ') + ' L800,190 Z';
      let g = `<rect x="10" y="10" width="800" height="200" fill="var(--panel2)" rx="6"/><path d="${p}" fill="rgba(47,95,208,.25)" stroke="#2f5fd0" stroke-width="1.5"/>`;
      g += `<rect x="${X(bLo)}" y="20" width="${Math.max(2, X(bHi) - X(bLo))}" height="170" fill="rgba(15,139,141,.25)" stroke="#0f8b8d"/>`;
      g += `<line x1="${X(s)}" y1="20" x2="${X(s)}" y2="190" stroke="#e8251a" stroke-width="2.5"/><text x="${Math.min(X(s) + 6, 700)}" y="34" style="font:600 12px Inter;fill:var(--red)">you</text>`;
      g += `<text x="20" y="206" style="font:11px Inter;fill:var(--mute)">0</text><text x="800" y="206" text-anchor="end" style="font:11px Inter;fill:var(--mute)">10,000 points</text>`;
      svg.innerHTML = g;
      $('o-s').textContent = ': ' + s.toLocaleString('en-US'); $('o-w').textContent = ': ' + w;
      $('k-e').textContent = '#' + exact.toLocaleString('en-US'); $('k-a').textContent = '#' + est.toLocaleString('en-US');
      $('k-x').textContent = (err < 1000 ? err.toLocaleString('en-US') : '±' + SD.fmt(err)) + ' (' + (100 * err / exact).toFixed(1) + '%)'; $('kk-x').classList.toggle('hot', err > 0.01 * exact && err > 1000);
      $('k-m').textContent = '8 GB / ' + SD.bytes(Math.ceil(10000 / w) * 8);
    }
    b.addEventListener('input', render); render();
  });

  SD.register('lb-flow', box => SD.stepper(box, {
    title: 'A score update and a rank lookup', h: 400, w: 880,
    nodes: [
      { id: 'g', label: 'Game servers', kind: 'client', x: 90, y: 190, w: 130 },
      { id: 'sc', label: 'Score service', kind: 'svc', x: 300, y: 190, w: 140, badge: 'above' },
      { id: 'db', label: 'Scores DB', sub: 'source of truth', kind: 'db', x: 520, y: 320, w: 160 },
      { id: 'top', label: 'Top sorted sets', sub: 'global, region, friends', kind: 'cache', x: 520, y: 80, w: 190 },
      { id: 'bk', label: 'Score buckets', sub: 'counts per range', kind: 'cache', x: 760, y: 190, w: 160 },
      { id: 'p', label: 'Player app', kind: 'client', x: 760, y: 330, w: 130 }
    ],
    edges: [['g', 'sc'], ['sc', 'db'], ['sc', 'top'], ['sc', 'bk'], ['p', 'sc']],
    scenarios: [
      { name: 'Update and read', intro: 'Writes are frequent; reads mostly ask "top 100" and "my rank".', steps: [
        { from: 'g', to: 'sc', msg: 'match end: player 77 now 7,420 (was 7,310)', text: 'The game server, not the client, reports scores so they cannot be forged.' },
        { from: 'sc', to: 'db', msg: 'upsert best score (conditional)', text: 'Durable record; leaderboards can always be rebuilt from it.' },
        { from: 'sc', to: 'top', msg: 'ZADD board:season9 7420 p77', text: 'Sorted sets for exact ranking; one per board (global, country, weekly). Very large boards are sharded by score range.' },
        { from: 'sc', to: 'bk', msg: 'bucket 7300: −1, bucket 7400: +1', text: 'Histogram counts for approximate ranks of everyone.' },
        { from: 'p', to: 'sc', msg: 'my rank?', text: 'Top players get ZREVRANK; others get the sum of higher buckets.' },
        { from: 'sc', to: 'p', msg: '#3,118,000 (top 4%)', res: true, text: 'Friends leaderboards are small: fetch friends\' scores and sort on read.' }
      ] }
    ]
  }));

  /* ================= User analytics pipeline ================= */
  SD.register('ua-session', box => {
    const fig = SD.frame(box, 'Turning raw events into sessions', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Inactivity gap that ends a session<output id="o-g"></output></span><input type="range" id="g" min="5" max="60" step="5" value="30"></label>
      <label><span>Late event (phone was offline)</span><select id="l"><option value="0">Not arrived yet</option><option value="1">Arrived: 09:40 event</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Timeline of one user's events grouped into sessions"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-s">0</b><span>sessions</span></div><div class="kpi"><b id="k-d">0</b><span>average session length</span></div></div>
      <p class="note">One user's events from 09:00 to 12:00. A session ends after a gap with no events. The gap is a product decision and changes every metric built on sessions. A late event can merge two sessions, so session tables are recomputed for a day or two as stragglers arrive.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    const EV = [0, 3, 5, 9, 14, 22, 58, 63, 70, 118, 125, 129, 131, 170, 176];
    function render() {
      const gap = +$('g').value, late = $('l').value === '1';
      const ev = (late ? EV.concat([40]) : EV).slice().sort((a, c) => a - c);
      const ses = []; let cur = [ev[0]];
      for (let i = 1; i < ev.length; i++) { if (ev[i] - ev[i - 1] > gap) { ses.push(cur); cur = []; } cur.push(ev[i]); }
      ses.push(cur);
      const X = m => 30 + m / 180 * 760, cols = ['#2f5fd0', '#0f8b8d', '#7a4fd6', '#e8251a', '#59636e', '#1d2329'];
      let s = `<rect x="10" y="10" width="800" height="130" fill="var(--panel2)" rx="6"/><line x1="30" y1="80" x2="790" y2="80" stroke="var(--line)" stroke-width="2"/>`;
      ses.forEach((g, i) => { const c = cols[i % cols.length]; s += `<rect x="${X(g[0]) - 8}" y="52" width="${X(g[g.length - 1]) - X(g[0]) + 16}" height="56" rx="10" fill="none" stroke="${c}" stroke-width="2"/><text x="${X(g[0]) - 6}" y="46" style="font:600 12px Inter;fill:${c}">S${i + 1}</text>`; g.forEach(m => { s += `<circle cx="${X(m)}" cy="80" r="${m === 40 ? 8 : 6}" fill="${m === 40 ? '#e8251a' : c}" ${m === 40 ? 'stroke="#fff" stroke-width="2"' : ''}/>`; }); });
      ['09:00', '10:00', '11:00', '12:00'].forEach((t, i) => { s += `<text x="${X(i * 60)}" y="130" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">${t}</text>`; });
      svg.innerHTML = s;
      const avg = ses.reduce((a, g) => a + (g[g.length - 1] - g[0]), 0) / ses.length;
      $('o-g').textContent = ': ' + gap + ' min'; $('k-s').textContent = ses.length; $('k-d').textContent = Math.round(avg) + ' min';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('ua-flow', box => SD.stepper(box, {
    title: 'From a tap to a dashboard number', h: 400, w: 880,
    nodes: [
      { id: 'sdk', label: 'App SDK', sub: 'batches events', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'col', label: 'Collector', kind: 'edge', x: 250, y: 190, w: 120 },
      { id: 'k', label: 'Event stream', kind: 'queue', x: 430, y: 190, w: 140 },
      { id: 'rt', label: 'Real-time counts', kind: 'cache', x: 650, y: 70, w: 160, badge: 'above' },
      { id: 'lake', label: 'Data lake', sub: 'raw, partitioned by hour', kind: 'db', x: 650, y: 200, w: 190 },
      { id: 'wh', label: 'Warehouse', sub: 'sessions, funnels', kind: 'db', x: 650, y: 330, w: 170, badge: 'below' }
    ],
    edges: [['sdk', 'col'], ['col', 'k'], ['k', 'rt'], ['k', 'lake'], ['lake', 'wh']],
    scenarios: [
      { name: 'One event', intro: 'Raw first, models later.', steps: [
        { from: 'sdk', to: 'col', msg: 'batch: [screen_view, add_to_cart] (event ids)', text: 'The SDK queues events on the device and sends batches; offline events arrive later with their original timestamps.' },
        { from: 'col', to: 'k', msg: 'validate schema, add server time, geo', text: 'Bad events go to a dead-letter area instead of being dropped silently.' },
        { from: 'k', to: 'rt', msg: 'live active users, top screens', text: 'Approximate real-time counters for dashboards that need seconds-level freshness.' },
        { from: 'k', to: 'lake', msg: 'write columnar files per hour', text: 'Raw, immutable, cheap storage; the source for reprocessing.' },
        { from: 'lake', to: 'wh', msg: 'hourly and daily jobs: dedupe, sessions, funnels', res: true, text: 'Models are recomputed for recent days as late events arrive; analysts query the warehouse.' }
      ] }
    ]
  }));

  /* ================= Celebrity like counts ================= */
  SD.register('cl-shards', box => {
    const fig = SD.frame(box, 'One post, a million likes a minute', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Likes per second on this post<output id="o-r"></output></span><input type="range" id="r" min="2" max="5" step="0.1" value="4.2"></label>
      <label><span>Counter shards<output id="o-n"></output></span><input type="range" id="n" min="0" max="7" value="0"></label>
      <label><span>Buffer in memory before writing<output id="o-f"></output></span><input type="range" id="f" min="0" max="2000" step="100" value="0"></label></div>
      <div class="kpis"><div class="kpi" id="kk-w"><b id="k-w">0</b><span>writes per second per counter key (limit about 5K)</span></div><div class="kpi"><b id="k-rd">0</b><span>keys read to show the count</span></div><div class="kpi"><b id="k-l">0</b><span>count lag</span></div></div>
      <p class="note">A single counter key lives on one machine, which caps how many increments it can take. Splitting it into N shards (like:post9:0..N−1, pick one at random) spreads the writes; reading sums N keys, which is cheap and cacheable. Buffering increments in each API server for a moment turns thousands of +1s into one +2,315.</p>`;
    const $ = id => b.querySelector('#' + id);
    function render() {
      const rate = Math.round(10 ** +$('r').value), n = 2 ** +$('n').value, f = +$('f').value, servers = 50;
      const flushes = f ? servers * 1000 / f : rate;
      const perKey = Math.min(rate, flushes) / n;
      $('o-r').textContent = ': ' + rate.toLocaleString('en-US'); $('o-n').textContent = ': ' + n; $('o-f').textContent = ': ' + (f ? f + ' ms' : 'off');
      $('k-w').textContent = Math.round(perKey).toLocaleString('en-US'); $('kk-w').classList.toggle('hot', perKey > 5000);
      $('k-rd').textContent = n; $('k-l').textContent = f ? '≤ ' + (f / 1000).toFixed(1) + ' s' : 'none';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('cl-flow', box => SD.stepper(box, {
    title: 'A like on a celebrity post', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Fans', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Like API', sub: 'buffers per post', kind: 'svc', x: 280, y: 190, w: 150, badge: 'above' },
      { id: 'lk', label: 'Likes store', sub: '(post, user) unique', kind: 'db', x: 510, y: 320, w: 170 },
      { id: 'k', label: 'Like events', kind: 'queue', x: 510, y: 80, w: 140 },
      { id: 'cnt', label: 'Sharded counters', kind: 'cache', x: 750, y: 190, w: 160, badge: 'below' }
    ],
    edges: [['u', 'api'], ['api', 'lk'], ['api', 'k'], ['k', 'cnt'], ['api', 'cnt']],
    scenarios: [
      { name: 'Like and show count', intro: 'Two different questions: did I like it? how many liked it?', steps: [
        { from: 'u', to: 'api', msg: 'like post 9', text: 'Shown as liked immediately on the device.' },
        { from: 'api', to: 'lk', msg: 'insert (post 9, user 4411) if absent', text: 'The unique pair makes double taps harmless and answers "did I like it" exactly. For celebrity posts, this table is partitioned by (post, user hash) so one post spreads over many partitions.' },
        { from: 'api', to: 'k', msg: 'LikeAdded event', text: 'Only real new likes emit events.' },
        { from: 'k', to: 'cnt', msg: 'aggregated +2,315 to shard 5', text: 'Consumers batch increments per post per second and spread them over shards.' },
        { from: 'u', to: 'api', msg: 'view post', text: 'Millions view the count; nobody needs it exact to the second.' },
        { from: 'api', to: 'cnt', msg: 'sum 32 shards (cached 1 s)', res: true, text: 'Displayed as 4.2M; the exact number is reconciled periodically from the likes store.' }
      ] }
    ]
  }));

  /* ================= On-call escalation ================= */
  SD.register('oc-escalate', box => {
    const fig = SD.frame(box, 'An escalation policy playing out', 'Step-through');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>What happens</span><select id="sc"><option value="ack">Primary acknowledges at minute 3</option><option value="none">Primary asleep, secondary acks</option><option value="nobody">Nobody acknowledges</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="next">Next minute</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Minute</th><th>What the system does</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note" id="msg">Policy: page the primary by push and SMS; if no ack in 5 minutes, phone call; if still none at 10 minutes, page the secondary; at 20 minutes, page the team lead. Every step is a durable timer, so a server restart does not lose an escalation.</p>`;
    const $ = id => b.querySelector('#' + id);
    const PLAN = {
      ack: [[0, 'Alert "checkout 5xx > 2%" opens incident #812. Page primary (Asha): push + SMS.'], [3, 'Asha acknowledges. All pending escalation timers are cancelled.', 'res'], [3, 'Incident stays open until resolved; reminders if it is still open in 60 min.']],
      none: [[0, 'Incident #812 opened. Page primary (Asha): push + SMS.'], [5, 'No ack. Phone call to Asha (retries twice).'], [10, 'Still no ack. Page secondary (Ravi).', 'bad'], [12, 'Ravi acknowledges. Asha\'s pending notifications are cancelled.', 'res']],
      nobody: [[0, 'Incident #812 opened. Page primary (Asha).'], [5, 'No ack. Phone call to Asha.'], [10, 'No ack. Page secondary (Ravi).', 'bad'], [15, 'No ack. Phone call to Ravi.', 'bad'], [20, 'No ack. Page team lead and post in the incident channel.', 'bad'], [30, 'Policy exhausted: repeat from step 1 and alert the manager. Never silently stop.', 'bad']]
    };
    let minute = -1;
    function render() {
      const P = PLAN[$('sc').value];
      const rows = P.filter(r => r[0] <= minute);
      $('tb').innerHTML = rows.length ? rows.map(r => `<tr><td>${r[0]}</td><td style="color:${r[2] === 'res' ? 'var(--k-cache)' : r[2] === 'bad' ? 'var(--red)' : ''};font-weight:${r[2] ? 700 : 400}">${r[1]}</td></tr>`).join('') : '<tr><td colspan="2" style="color:var(--mute)">All quiet. Press "Next minute".</td></tr>';
      $('next').textContent = minute < 0 ? 'Start' : 'Next step (minute ' + (P.find(r => r[0] > minute) || [minute])[0] + ')';
      $('next').disabled = !P.some(r => r[0] > minute);
    }
    $('next').addEventListener('click', () => { const P = PLAN[$('sc').value]; const nx = P.find(r => r[0] > minute); if (nx) minute = nx[0]; render(); });
    $('reset').addEventListener('click', () => { minute = -1; render(); });
    b.addEventListener('input', () => { minute = -1; render(); }); render();
  });

  SD.register('oc-flow', box => SD.stepper(box, {
    title: 'Alert to acknowledged incident', h: 400, w: 880,
    nodes: [
      { id: 'mon', label: 'Monitoring', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'in', label: 'Alert intake', sub: 'dedupe, group', kind: 'svc', x: 270, y: 190, w: 150, badge: 'above' },
      { id: 'inc', label: 'Incidents DB', kind: 'db', x: 480, y: 320, w: 140 },
      { id: 'tm', label: 'Durable timers', kind: 'queue', x: 480, y: 80, w: 150 },
      { id: 'esc', label: 'Escalation engine', sub: 'schedules, policies', kind: 'svc', x: 700, y: 190, w: 180, badge: 'below' },
      { id: 'np', label: 'Push / SMS / voice', kind: 'edge', x: 700, y: 330, w: 170 }
    ],
    edges: [['mon', 'in'], ['in', 'inc'], ['in', 'esc'], ['esc', 'tm'], ['tm', 'esc'], ['esc', 'np']],
    scenarios: [
      { name: 'Page and escalate', intro: 'Reliability matters more than speed of any single step.', steps: [
        { from: 'mon', to: 'in', msg: 'alert: checkout 5xx > 2% (fingerprint f91)', text: 'Repeated firings with the same fingerprint attach to the same open incident instead of paging again.' },
        { from: 'in', to: 'inc', msg: 'open incident #812', text: 'Stored with its policy version and state history.' },
        { from: 'in', to: 'esc', msg: 'start policy "payments"', text: 'Who is on call is computed from the schedule (rotations, overrides, time zones).' },
        { from: 'esc', to: 'np', msg: 'page Asha (push + SMS)', text: 'Several providers per channel; failover if one provider errors.' },
        { from: 'esc', to: 'tm', msg: 'timer: incident 812 step 2 at +5 min', text: 'Timers live in a durable store polled by many workers; each fires once (lease + idempotent step).' },
        { from: 'tm', to: 'esc', msg: 'timer fired, still unacked → call', res: true, text: 'Every step checks the latest incident state first, so an ack that just arrived wins.' }
      ] }
    ]
  }));
}
