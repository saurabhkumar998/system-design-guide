/* Visuals for more problems: proximity search, geofencing, check-ins, vehicle tracking. */
{
  /* ================= Proximity search ================= */
  SD.register('ps-rings', box => {
    const fig = SD.frame(box, 'Find the K nearest places by expanding rings', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Area</span><select id="ar"><option value="c">Dense city centre</option><option value="s">Suburb</option><option value="r">Countryside</option></select></label>
      <label><span>Results wanted (K)<output id="o-k"></output></span><input type="range" id="k" min="1" max="20" value="5"></label>
      <label><span>Cell size</span><select id="cs"><option value="16">Small cells</option><option value="10">Medium cells</option><option value="6">Large cells</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 420" role="img" aria-label="Grid of cells with rings searched around the user"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-r">0</b><span>rings searched</span></div><div class="kpi"><b id="k-c">0</b><span>cells read</span></div><div class="kpi"><b id="k-n">0</b><span>candidates checked</span></div></div>
      <p class="note">Start with the user's cell and its neighbours, then add one ring of cells at a time until at least K places are found, plus one more ring so a closer place just outside the square is not missed. Then sort candidates by true distance (and rating). Dense areas stop after one ring; empty areas need many, which is why a fixed radius fails in the countryside.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg'), W = 800, H = 400;
    let seed; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    function places(ar) {
      seed = 11; const n = ar === 'c' ? 420 : ar === 's' ? 120 : 26, pts = [];
      for (let i = 0; i < n; i++) { if (ar === 'c' && i < 300) { const a = rnd() * 6.283, r = Math.sqrt(rnd()) * 0.18; pts.push([0.5 + r * Math.cos(a) * 0.55, 0.5 + r * Math.sin(a)]); } else pts.push([rnd(), rnd()]); }
      return pts;
    }
    function draw() {
      const ar = $('ar').value, K = +$('k').value, G = +$('cs').value, gx = G * 2, gy = G, pts = places(ar);
      const U = [0.47, 0.52], ux = Math.floor(U[0] * gx), uy = Math.floor(U[1] * gy);
      const cellOf = p => [Math.min(gx - 1, Math.floor(p[0] * gx)), Math.min(gy - 1, Math.floor(p[1] * gy))];
      let ring = 1, found = [], extra = false;
      while (ring < Math.max(gx, gy)) {
        found = pts.filter(p => { const [cx, cy] = cellOf(p); return Math.abs(cx - ux) <= ring && Math.abs(cy - uy) <= ring; });
        if (found.length >= K) { if (extra) break; extra = true; }
        ring++;
      }
      const d = p => Math.hypot((p[0] - U[0]) * 2, p[1] - U[1]);
      const top = found.slice().sort((a, c) => d(a) - d(c)).slice(0, K);
      const X = v => 10 + v * W, Y = v => 10 + v * H, cw = W / gx, ch = H / gy;
      let s = `<rect x="10" y="10" width="${W}" height="${H}" fill="var(--panel2)" rx="6"/>`;
      for (let i = 1; i < gx; i++) s += `<line x1="${10 + i * cw}" y1="10" x2="${10 + i * cw}" y2="${10 + H}" stroke="var(--line)" stroke-width=".6"/>`;
      for (let i = 1; i < gy; i++) s += `<line x1="10" y1="${10 + i * ch}" x2="${10 + W}" y2="${10 + i * ch}" stroke="var(--line)" stroke-width=".6"/>`;
      const x0 = Math.max(0, ux - ring), x1 = Math.min(gx - 1, ux + ring), y0 = Math.max(0, uy - ring), y1 = Math.min(gy - 1, uy + ring);
      s += `<rect x="${10 + x0 * cw}" y="${10 + y0 * ch}" width="${(x1 - x0 + 1) * cw}" height="${(y1 - y0 + 1) * ch}" fill="rgba(47,95,208,.14)" stroke="#2f5fd0" stroke-width="2"/>`;
      s += `<rect x="${10 + ux * cw}" y="${10 + uy * ch}" width="${cw}" height="${ch}" fill="rgba(232,37,26,.16)" stroke="#e8251a" stroke-width="2"/>`;
      const topSet = new Set(top);
      pts.forEach(p => { const t = topSet.has(p), f = found.includes(p); s += `<circle cx="${X(p[0])}" cy="${Y(p[1])}" r="${t ? 6 : 3.5}" fill="${t ? '#0f8b8d' : f ? '#2f5fd0' : '#8a96a3'}" opacity="${t || f ? 1 : .5}" ${t ? 'stroke="#fff" stroke-width="1.5"' : ''}/>`; });
      s += `<circle cx="${X(U[0])}" cy="${Y(U[1])}" r="8" fill="#e8251a" stroke="#fff" stroke-width="2"/>`;
      svg.innerHTML = s;
      $('o-k').textContent = ': ' + K; $('k-r').textContent = ring; $('k-c').textContent = (x1 - x0 + 1) * (y1 - y0 + 1); $('k-n').textContent = found.length;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ps-flow', box => SD.stepper(box, {
    title: '"Coffee near me" from request to results', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'User', sub: 'lat, lng', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'api', label: 'Search service', kind: 'svc', x: 290, y: 190, w: 150, badge: 'above' },
      { id: 'geo', label: 'Geo index', sub: 'cell id → place ids', kind: 'cache', x: 520, y: 80, w: 180 },
      { id: 'pl', label: 'Place details', sub: 'cache + DB', kind: 'db', x: 520, y: 300, w: 160 },
      { id: 'rk', label: 'Ranker', sub: 'distance, rating, open now', kind: 'svc', x: 770, y: 190, w: 180, badge: 'below' }
    ],
    edges: [['u', 'api'], ['api', 'geo'], ['api', 'pl'], ['api', 'rk']],
    scenarios: [
      { name: 'Search', intro: 'Read-heavy and cache-friendly; places change rarely.', steps: [
        { from: 'u', to: 'api', msg: 'q=coffee, (12.97, 77.59), k=20', text: 'The client sends its location and filters.' },
        { from: 'api', to: 'geo', msg: 'cells: own cell + neighbours, expand if few', text: 'The index maps each cell to the ids of places in it; the whole index fits in memory and is replicated.' },
        { from: 'geo', to: 'api', msg: '140 candidate ids', text: 'Candidates are filtered by category with a small per-cell list or a combined key (cell, category).' },
        { from: 'api', to: 'pl', msg: 'batch get details for 140 ids', text: 'Names, ratings, hours from a cache in front of the places DB.' },
        { from: 'api', to: 'rk', msg: 'exact distance, open now, rating', text: 'Exact distance is computed only for candidates; a score mixes distance with quality.' },
        { from: 'rk', to: 'u', msg: 'top 20', res: true, text: 'Responses can be cached briefly per (cell, query) for popular searches.' }
      ] },
      { name: 'Owner edits a place', intro: 'Writes are rare and can be slightly delayed.', steps: [
        { from: 'u', to: 'pl', msg: 'business moves across the street', text: 'The write goes to the places DB.' },
        { from: 'pl', to: 'geo', msg: 'change event → move id from old cell to new cell', res: true, text: 'Index replicas update within seconds or in the next rebuild; nobody needs it instantly.' }
      ] }
    ]
  }));

  /* ================= Geofencing ================= */
  SD.register('gf-jitter', box => {
    const fig = SD.frame(box, 'Enter and exit events with noisy GPS', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Time<output id="o-t"></output></span><input type="range" id="t" min="1" max="40" value="40"></label>
      <label><span>Rule</span><select id="r"><option value="raw">Raw: inside or not, every ping</option><option value="hys">Buffer zone + 2 pings in a row</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 340" role="img" aria-label="A device path near a circular geofence"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-e"><b id="k-e">0</b><span>events sent</span></div><div class="kpi"><b id="k-s">0</b><span>current state</span></div></div>
      <ul class="log" id="log"></ul>
      <p class="note">A phone walks along the edge of a store's fence, goes in, then leaves. It reports positions with 10 to 30 m of error. Treating every ping literally sends a flurry of enter and exit notifications. A buffer (enter at the fence, exit only beyond fence + margin) and requiring consecutive pings removes the flapping.</p>`;
    const $ = id => b.querySelector('#' + id), svg = b.querySelector('svg');
    let seed = 4; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
    const C = [410, 170], R = 110, M = 22;
    const path = Array.from({ length: 40 }, (_, i) => {
      const j = (rnd() - .5) * 40;
      if (i < 6) return [70 + i * 40, 60 + i * 4 + j * 0.3];
      if (i < 21) { const a = Math.PI * (1.12 + (i - 6) / 14 * 0.62), r = R + 14 + j; return [C[0] + r * Math.cos(a), C[1] + r * Math.sin(a)]; }
      if (i < 28) { const a = Math.PI * (1.74 + (i - 21) * 0.12), r = R * 0.45 + j * 0.4; return [C[0] + r * Math.cos(a), C[1] + r * Math.sin(a)]; }
      const k = i - 28; return [C[0] + R * 0.5 + k * 30, C[1] + 40 + k * 8 + j * 0.3];
    });
    function draw() {
      const T = +$('t').value, hys = $('r').value === 'hys';
      let inside = false, streak = 0, events = [];
      for (let i = 0; i < T; i++) {
        const dd = Math.hypot(path[i][0] - C[0], path[i][1] - C[1]);
        if (!hys) { const now = dd <= R; if (now !== inside) { inside = now; events.push([i, now ? 'enter' : 'exit']); } }
        else { const want = inside ? !(dd > R + M) : dd <= R; if (want !== inside) { streak++; if (streak >= 2) { inside = want; streak = 0; events.push([i, inside ? 'enter' : 'exit']); } } else streak = 0; }
      }
      let s = `<rect x="10" y="10" width="800" height="320" fill="var(--panel2)" rx="6"/>`;
      if (hys) s += `<circle cx="${C[0]}" cy="${C[1]}" r="${R + M}" fill="none" stroke="#0f8b8d" stroke-dasharray="6 5" stroke-width="2"/>`;
      s += `<circle cx="${C[0]}" cy="${C[1]}" r="${R}" fill="rgba(15,139,141,.14)" stroke="#0f8b8d" stroke-width="2"/><text x="${C[0]}" y="${C[1] + 4}" text-anchor="middle" style="font:600 13px Inter;fill:var(--ink)">Store fence</text>`;
      s += `<polyline points="${path.slice(0, T).map(p => p.join(',')).join(' ')}" fill="none" stroke="var(--mute)" stroke-width="1.5"/>`;
      const ev = new Map(events);
      path.slice(0, T).forEach((p, i) => { const e = ev.get(i); s += `<circle cx="${p[0]}" cy="${p[1]}" r="${e ? 7 : 3.5}" fill="${e === 'enter' ? '#0f8b8d' : e === 'exit' ? '#e8251a' : '#2f5fd0'}" ${e ? 'stroke="#fff" stroke-width="1.5"' : ''}/>`; });
      svg.innerHTML = s;
      $('o-t').textContent = ': ping ' + T; $('k-e').textContent = events.length; $('kk-e').classList.toggle('hot', events.length > 3); $('k-s').textContent = inside ? 'inside' : 'outside';
      $('log').innerHTML = events.length ? '<li>' + events.map(([i, e]) => `ping ${i + 1} <b style="color:${e === 'enter' ? 'var(--k-cache)' : 'var(--red)'}">${e}</b>`).join(' · ') + '</li>' : '<li>No events yet.</li>';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('gf-flow', box => SD.stepper(box, {
    title: 'From a location ping to a geofence event', h: 400, w: 880,
    nodes: [
      { id: 'd', label: 'Devices', sub: 'batched pings', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'in', label: 'Ingest', kind: 'edge', x: 260, y: 190, w: 110 },
      { id: 'k', label: 'Stream by device', kind: 'queue', x: 440, y: 190, w: 150 },
      { id: 'ev', label: 'Fence evaluator', sub: 'fence index in memory', kind: 'svc', x: 650, y: 190, w: 180, badge: 'above' },
      { id: 'st', label: 'Device fence state', kind: 'cache', x: 650, y: 330, w: 170 },
      { id: 'out', label: 'Webhooks / push', kind: 'svc', x: 650, y: 60, w: 160 }
    ],
    edges: [['d', 'in'], ['in', 'k'], ['k', 'ev'], ['ev', 'st'], ['ev', 'out']],
    scenarios: [
      { name: 'Enter a fence', intro: 'Find candidate fences by cell, test exactly, compare with last state.', steps: [
        { from: 'd', to: 'in', msg: '3 pings since last upload', text: 'Phones batch and send on significant movement to save battery.' },
        { from: 'in', to: 'k', msg: 'key = device id', text: 'Partitioning by device keeps one device\'s pings in order on one evaluator.' },
        { from: 'k', to: 'ev', msg: 'ping (lat, lng, accuracy 15 m, t)', text: 'Look up fences overlapping the ping\'s cell (fences are pre-indexed by the cells they cover), then run a point-in-polygon or distance test.' },
        { from: 'ev', to: 'st', msg: 'was outside, now inside twice', text: 'State per (device, fence) plus the buffer and dwell rules decide whether this is a real transition.' },
        { from: 'ev', to: 'out', msg: 'ENTER store-881 (event id)', res: true, text: 'Event ids let receivers drop duplicates if a ping is reprocessed.' }
      ] }
    ]
  }));

  /* ================= Check-ins ================= */
  SD.register('chk-verify', box => {
    const fig = SD.frame(box, 'Is this check-in plausible?', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Distance from venue<output id="o-d"></output></span><input type="range" id="d" min="0" max="2000" step="10" value="120"></label>
      <label><span>GPS accuracy reported<output id="o-a"></output></span><input type="range" id="a" min="5" max="500" step="5" value="30"></label>
      <label><span>Speed needed from the last check-in<output id="o-v"></output></span><input type="range" id="v" min="0" max="1200" step="10" value="20"></label></div>
      <div class="kpis"><div class="kpi" id="kk-o"><b id="k-o">0</b><span>decision</span></div><div class="kpi"><b id="k-p">0</b><span>counts toward points and streaks</span></div></div>
      <ul class="log" id="why"></ul>
      <p class="note">The check-in is always saved for the user's own history. Only plausible ones count for rewards and venue leaderboards, so spoofing gains nothing. The thresholds here are examples.</p>`;
    const $ = id => b.querySelector('#' + id);
    function render() {
      const d = +$('d').value, a = +$('a').value, v = +$('v').value, why = []; let score = 0;
      if (d <= Math.max(150, a * 1.5)) why.push(`Within ${Math.max(150, a * 1.5)} m of the venue, allowing for GPS error.`); else { score += 2; why.push(`${d} m away is farther than the error allows.`); }
      if (a > 200) { score += 1; why.push('Very poor accuracy: indoor or spoofed location.'); }
      if (v > 900) { score += 3; why.push(`Would need ${v} km/h since the last check-in: impossible travel.`); } else if (v > 250) { score += 1; why.push(`${v} km/h since the last check-in is only possible by plane.`); }
      const res = score === 0 ? 'accept' : score <= 2 ? 'accept, no rewards' : 'flag';
      $('k-o').textContent = res; $('kk-o').classList.toggle('hot', score > 0); $('k-p').textContent = score === 0 ? 'yes' : 'no';
      $('o-d').textContent = ': ' + d + ' m'; $('o-a').textContent = ': ±' + a + ' m'; $('o-v').textContent = ': ' + v + ' km/h';
      $('why').innerHTML = why.map(w => `<li>${w}</li>`).join('');
    }
    b.addEventListener('input', render); render();
  });

  SD.register('chk-flow', box => SD.stepper(box, {
    title: 'A check-in and its side effects', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Check-in service', kind: 'svc', x: 280, y: 190, w: 160, badge: 'above' },
      { id: 'db', label: 'Check-ins DB', sub: 'by user, time', kind: 'db', x: 500, y: 320, w: 160 },
      { id: 'k', label: 'Event stream', kind: 'queue', x: 500, y: 190, w: 140 },
      { id: 'feed', label: 'Friends\' feeds', kind: 'svc', x: 740, y: 80, w: 150 },
      { id: 'cnt', label: 'Venue counters, streaks', kind: 'cache', x: 740, y: 300, w: 190 }
    ],
    edges: [['u', 'api'], ['api', 'db'], ['api', 'k'], ['k', 'feed'], ['k', 'cnt']],
    scenarios: [
      { name: 'Check in', intro: 'The write is small; the fan-out happens after.', steps: [
        { from: 'u', to: 'api', msg: 'venues near me', text: 'A proximity search returns likely venues, ranked by distance and the user\'s history.' },
        { from: 'u', to: 'api', msg: 'check in at Blue Tokai (idempotency key)', text: 'Plausibility checks run inline in a few milliseconds.' },
        { from: 'api', to: 'db', msg: 'insert check-in', text: 'Stored by user and time for history; by venue for "who was here" in a separate table.' },
        { from: 'api', to: 'k', msg: 'CheckedIn event', text: 'The API returns now; everything else is asynchronous.' },
        { from: 'k', to: 'feed', msg: 'notify friends who opted in', text: 'Fan-out to friends\' feeds, respecting privacy settings.' },
        { from: 'k', to: 'cnt', msg: 'venue +1, user streak, badges', res: true, text: 'Counters for busy venues are sharded and summed; badges are rules evaluated on events.' }
      ] }
    ]
  }));

  /* ================= Vehicle tracking ================= */
  SD.register('veh-order', box => {
    const fig = SD.frame(box, 'Out-of-order pings and the "latest position"', 'Step-through');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How the latest position is updated</span><select id="m"><option value="arr">Overwrite on every arrival</option><option value="ts">Only if device time is newer</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="next">Next ping arrives</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Arrives</th><th>Device time</th><th>Position</th><th>Latest position after</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const P = [{ t: '10:00:00', s: 0, pos: 'Km 12.0' }, { t: '10:00:10', s: 10, pos: 'Km 12.3' }, { t: '10:00:30', s: 30, pos: 'Km 12.9' }, { t: '10:00:20', s: 20, pos: 'Km 12.6', late: 'Delayed in a tunnel, sent later' }, { t: '10:00:40', s: 40, pos: 'Km 13.2' }];
    let step = 0;
    function render() {
      const ts = $('m').value === 'ts'; let cur = null, rows = '', note = 'Pings travel over mobile networks and can arrive late or out of order. Press "Next ping arrives".';
      for (let i = 0; i < step; i++) {
        const p = P[i]; let applied = !cur || !ts || p.s > cur.s; if (applied) cur = p;
        const wrong = !ts && p.late;
        rows += `<tr><td>#${i + 1}</td><td>${p.t}</td><td>${p.pos}${p.late ? ' <i>(late)</i>' : ''}</td><td style="color:${wrong ? 'var(--red)' : ''}">${applied ? '<b>' + cur.pos + '</b>' : cur.pos + ' (ping ignored, older)'}</td></tr>`;
        if (i === 3) note = ts ? 'The late ping is older than the stored one, so the latest position stays at Km 12.9. It is still written to the history table, in its correct time slot.' : 'The late ping overwrote a newer position: the map jumps the truck backwards to Km 12.6, and the ETA gets worse for no reason.';
        if (i === 4) note = ts ? 'Correct throughout. A conditional write (update only if the new device time is greater) makes the latest position safe even with retries and duplicates.' : 'The next ping fixes it, but every late ping causes a backward jump. Use device time, with a sanity check against server time for clocks that are badly wrong.';
      }
      $('tb').innerHTML = rows || '<tr><td colspan="4" style="color:var(--mute)">No pings yet.</td></tr>'; $('msg').textContent = note;
    }
    $('next').addEventListener('click', () => { step = Math.min(P.length, step + 1); render(); });
    $('reset').addEventListener('click', () => { step = 0; render(); });
    b.addEventListener('input', () => { step = 0; render(); }); render();
  });

  SD.register('veh-flow', box => SD.stepper(box, {
    title: 'Fleet pings to live map, history and alerts', h: 400, w: 880,
    nodes: [
      { id: 'v', label: 'Vehicles', sub: 'GPS every 5–10 s', kind: 'client', x: 80, y: 190, w: 130 },
      { id: 'gw', label: 'Ingest (MQTT / HTTPS)', kind: 'edge', x: 280, y: 190, w: 180 },
      { id: 'k', label: 'Stream by vehicle', kind: 'queue', x: 490, y: 190, w: 150 },
      { id: 'live', label: 'Latest position', sub: 'in-memory + geo index', kind: 'cache', x: 730, y: 70, w: 190, badge: 'above' },
      { id: 'ts', label: 'History', sub: 'time-series store', kind: 'db', x: 730, y: 190, w: 170 },
      { id: 'al', label: 'Rules: geofence, speeding, idle', kind: 'svc', x: 730, y: 320, w: 220, badge: 'below' }
    ],
    edges: [['v', 'gw'], ['gw', 'k'], ['k', 'live'], ['k', 'ts'], ['k', 'al']],
    scenarios: [
      { name: 'One ping', intro: 'Three consumers, three different needs.', steps: [
        { from: 'v', to: 'gw', msg: 'batch of 6 pings (device time, lat, lng, speed)', text: 'Devices buffer while offline and upload when coverage returns.' },
        { from: 'gw', to: 'k', msg: 'key = vehicle id', text: 'Order per vehicle is preserved within a partition.' },
        { from: 'k', to: 'live', msg: 'update if newer', text: 'The live map and "vehicles near the depot" queries read this.' },
        { from: 'k', to: 'ts', msg: 'append to history', text: 'Compressed by vehicle and time; downsampled after 30 days.' },
        { from: 'k', to: 'al', msg: 'evaluate rules', res: true, text: 'Speeding, leaving a route, idling for 20 minutes; alerts go to dispatchers.' }
      ] },
      { name: 'Vehicle goes silent', intro: 'Absence of data is also a signal.', steps: [
        { from: 'v', to: 'gw', msg: 'no ping for 3 minutes', bad: true, text: 'Tunnel, dead modem or tampering.' },
        { from: 'live', to: 'al', msg: 'last seen 3 min ago', text: 'A timer per vehicle (or a periodic scan) marks it stale on the map.' },
        { from: 'al', to: 'live', msg: 'mark stale; alert after 15 min outside dead zones', res: true, text: 'When the backlog arrives, history fills in, but the latest position only moves forward.' }
      ] }
    ]
  }));
}
