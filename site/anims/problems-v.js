/* Visuals for more problems: live likes, shared calendar, collaborative docs, multiplayer game. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Live likes ================= */
  SD.register('ll-agg', box => {
    const fig = SD.frame(box, 'A million viewers tapping hearts', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Viewers on the stream<output id="o-v"></output></span><input type="range" id="v" min="3" max="7" step="0.25" value="6"></label>
      <label><span>Taps per viewer per minute<output id="o-t"></output></span><input type="range" id="t" min="1" max="60" value="10"></label>
      <label><span>Aggregation window<output id="o-w"></output></span><input type="range" id="w" min="0" max="5" value="2"></label></div>
      <div class="stage" style="padding:0;position:relative"><canvas width="780" height="140" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-c"><b id="k-c">0</b><span>writes to the central counter per second</span></div><div class="kpi" id="kk-b"><b id="k-b">0</b><span>messages pushed to viewers per second</span></div><div class="kpi"><b id="k-l">0</b><span>delay before others see a like</span></div></div>
      <p class="note">Edge servers count taps locally and flush one number per window; viewers receive one aggregated update per window ("+2,140") and the app animates a sample of hearts. Without aggregation, every tap is a counter write and a broadcast to every viewer.</p>`;
    const $ = id => b.querySelector('#' + id), wins = [0, 0.25, 0.5, 1, 2, 5]; let hearts = [], rate = 1, timer;
    function calc() {
      const V = 10 ** +$('v').value, T = +$('t').value, W = wins[+$('w').value], tps = V * T / 60, edges = Math.max(1, Math.ceil(V / 50000));
      const writes = W ? edges / W : tps, push = W ? V / W : tps * V;
      $('k-c').textContent = SD.fmt(Math.round(writes)); $('kk-c').classList.toggle('hot', writes > 1e5);
      $('k-b').textContent = SD.fmt(Math.round(push)); $('kk-b').classList.toggle('hot', push > 1e8);
      $('k-l').textContent = W ? (W + 0.2).toFixed(1) + ' s' : '0.2 s';
      $('o-v').textContent = ': ' + SD.fmt(Math.round(V)); $('o-t').textContent = ': ' + T; $('o-w').textContent = ': ' + (W ? W + ' s' : 'none');
      rate = Math.min(8, Math.max(0.3, Math.log10(tps)));
    }
    function tick() {
      const c = b.querySelector('canvas'); if (!c) return; const x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      for (let i = 0; i < rate; i++) if (Math.random() < 0.5) hearts.push({ x: 650 + Math.random() * 100, y: 140, vx: -0.5 + Math.random(), life: 0, col: ['#e8251a', '#7a4fd6', '#0f8b8d', '#2f5fd0'][Math.floor(Math.random() * 4)] });
      hearts = hearts.filter(h => h.life < 70);
      hearts.forEach(h => { h.life++; h.y -= 2; h.x += h.vx + Math.sin(h.life / 6) * 0.8; x.globalAlpha = 1 - h.life / 70; x.fillStyle = h.col; x.font = '18px sans-serif'; x.fillText('♥', h.x, h.y); });
      x.globalAlpha = 1; x.fillStyle = '#8a96a3'; x.font = '12px Inter'; x.fillText('the app shows a sample of hearts; the counter shows the true total', 20, 20);
    }
    b.addEventListener('input', calc); calc(); timer = setInterval(tick, 50); autostop(fig, () => clearInterval(timer));
  });

  SD.register('ll-flow', box => SD.stepper(box, {
    title: 'From a tap to hearts on a million screens', h: 380, w: 880,
    nodes: [
      { id: 'v', label: 'Viewer taps', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'e', label: 'Edge gateway', sub: 'local counts', kind: 'edge', x: 270, y: 190, w: 150 },
      { id: 'a', label: 'Stream aggregator', sub: 'one per live stream', kind: 'svc', x: 500, y: 80, w: 180, badge: 'above' },
      { id: 'db', label: 'Counter store', kind: 'db', x: 760, y: 80, w: 140 },
      { id: 'ps', label: 'Pub/sub', sub: 'topic per stream', kind: 'queue', x: 500, y: 300, w: 150 },
      { id: 'w', label: 'All viewers', kind: 'client', x: 760, y: 300, w: 130 }
    ],
    edges: [['v', 'e'], ['e', 'a'], ['a', 'db'], ['a', 'ps'], ['ps', 'e'], ['e', 'w']],
    scenarios: [
      { name: 'Aggregate and fan out', intro: 'Counts are merged twice before anyone sees them.', steps: [
        { from: 'v', to: 'e', msg: 'like stream 42 (fire and forget)', text: 'Taps are tiny messages on the existing connection; the app shows your own heart instantly.' },
        { at: 'e', msg: 'stream 42: +1,830 in the last 500 ms', state: { e: '+1,830' }, text: 'Each edge server sums taps per stream locally.' },
        { from: 'e', to: 'a', msg: 'flush +1,830', text: 'Hundreds of edges send one number each per window instead of millions of taps.' },
        { from: 'a', to: 'db', msg: 'INCRBY likes:42 by 412,000 every second', text: 'The aggregator writes the running total periodically; exact counts are not urgent.' },
        { from: 'a', to: 'ps', msg: 'stream 42: total 8.1M, +412K/s', text: 'One message per window goes to the stream\'s topic.' },
        { from: 'ps', to: 'e', msg: 'to every edge with viewers of stream 42', text: 'Edges subscribe to the streams their viewers watch.' },
        { from: 'e', to: 'w', msg: 'animate ~30 hearts, show 8.1M', res: true, text: 'Clients animate a capped number of hearts scaled to the rate; nobody can see 400K hearts a second anyway.' }
      ] }
    ]
  }));

  /* ================= Shared calendar ================= */
  SD.register('cal-tz', box => {
    const fig = SD.frame(box, 'A weekly 9:00 meeting across a daylight-saving change', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How the recurring event is stored</span><select id="m"><option value="local">Local time + time zone (09:00 America/New_York)</option><option value="utc">Fixed UTC time (14:00 UTC)</option></select></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Week</th><th>New York (organiser)</th><th>UTC</th><th>India (attendee)</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const weeks = ['Mon 2 Mar', 'Mon 9 Mar (US DST starts Sun 8 Mar)', 'Mon 16 Mar', 'Mon 23 Mar'];
    const f = m => { m = (m + 1440) % 1440; return String(Math.floor(m / 60)).padStart(2, '0') + ':' + String(m % 60).padStart(2, '0'); };
    function render() {
      const local = $('m').value === 'local';
      $('tb').innerHTML = weeks.map((w, i) => {
        const nyOff = i === 0 ? -300 : -240, utc = local ? 9 * 60 - nyOff : 14 * 60, ny = utc + nyOff, ist = utc + 330, bad = !local && ny !== 540;
        return `<tr><td>${w}</td><td style="${bad ? 'color:var(--red);font-weight:700' : ''}">${f(ny)}</td><td>${f(utc)}</td><td>${f(ist)}</td></tr>`;
      }).join('');
      $('msg').textContent = local
        ? 'Stored as "09:00 every Monday in America/New_York" (an RRULE with a time zone). The organiser always meets at 09:00; the UTC time and the time in India shift by an hour when the US changes clocks, which is what people expect.'
        : 'Stored as a fixed UTC time, the meeting jumps to 10:00 in New York after the clock change. Expand recurrences in the event\'s own time zone, then convert each occurrence to UTC.';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('cal-flow', box => SD.stepper(box, {
    title: 'Scheduling a meeting with three people', h: 400, w: 880,
    nodes: [
      { id: 'o', label: 'Organiser', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'api', label: 'Calendar service', kind: 'svc', x: 300, y: 190, w: 160, badge: 'above' },
      { id: 'fb', label: 'Free/busy index', sub: 'busy intervals per user', kind: 'cache', x: 560, y: 70, w: 190 },
      { id: 'db', label: 'Events DB', sub: 'sharded by calendar', kind: 'db', x: 560, y: 190, w: 180 },
      { id: 'q', label: 'Event stream', kind: 'queue', x: 560, y: 310, w: 150 },
      { id: 'n', label: 'Invites, reminders, sync', kind: 'svc', x: 800, y: 250, w: 170, badge: 'below' }
    ],
    edges: [['o', 'api'], ['api', 'fb'], ['api', 'db'], ['api', 'q'], ['q', 'n']],
    scenarios: [
      { name: 'Create', intro: 'Find a time, write once, notify everyone.', steps: [
        { from: 'o', to: 'api', msg: 'free/busy for Ravi, Meera, Li, next week', text: 'Only busy intervals are returned, not event details, respecting privacy.' },
        { from: 'api', to: 'fb', msg: 'query intervals (recurrences expanded)', text: 'A precomputed index of busy intervals per user makes this fast; recurring events are expanded for the window asked.' },
        { from: 'o', to: 'api', msg: 'create Tue 15:00 Asia/Kolkata, weekly, 3 attendees', text: 'The event stores its own time zone and recurrence rule.' },
        { from: 'api', to: 'db', msg: 'insert event on organiser calendar + attendee rows', text: 'One master event with attendee status rows, rather than copies that drift apart.' },
        { from: 'api', to: 'q', msg: 'event.created', text: 'Everything else is asynchronous.' },
        { from: 'q', to: 'n', msg: 'invites (email with iCalendar for external), schedule reminders, update free/busy', res: true, text: 'Attendees\' calendars show the event as tentative until they respond; reminders are scheduled per occurrence near its time.' }
      ] },
      { name: 'Change one occurrence', intro: 'Exceptions to a recurring series.', steps: [
        { from: 'o', to: 'api', msg: 'move only next Tuesday to Wednesday', text: 'The series stays; one occurrence gets an override.' },
        { from: 'api', to: 'db', msg: 'insert exception (series id, original start) → new time', text: 'Recurrence id identifies the overridden occurrence.' },
        { from: 'q', to: 'n', msg: 'update attendees, reschedule that reminder', res: true, text: 'Clients sync the exception and render the series with the override.' }
      ] }
    ]
  }));

  /* ================= Collaborative docs ================= */
  SD.register('cd-ot', box => {
    const fig = SD.frame(box, 'Two people edit the same word at the same time', 'Step-through');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How remote edits are applied</span><select id="m"><option value="naive">Apply positions as received</option><option value="ot">Transform against concurrent edits</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="next">Next step</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="cols2"><div class="stage" style="padding:14px"><b>Alice</b><div id="da" style="font:600 28px ui-monospace,monospace;letter-spacing:4px;margin-top:8px"></div><div id="la" style="color:var(--mute);font-size:13px;margin-top:6px"></div></div>
      <div class="stage" style="padding:14px"><b>Bob</b><div id="db" style="font:600 28px ui-monospace,monospace;letter-spacing:4px;margin-top:8px"></div><div id="lb" style="color:var(--mute);font-size:13px;margin-top:6px"></div></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id); let step = 0;
    const ins = (s, i, c) => s.slice(0, i) + c + s.slice(i), del = (s, i) => s.slice(0, i) + s.slice(i + 1);
    function render() {
      const ot = $('m').value === 'ot'; let A = 'CAT', B = 'CAT', la = '', lb = '', msg = 'Both start with "CAT".';
      if (step >= 1) { A = ins(A, 1, 'O'); la = 'local: insert "O" at 1'; B = del(B, 2); lb = 'local: delete position 2 ("T")'; msg = 'At the same moment, Alice inserts O after C (COAT) and Bob deletes T (CA). Each sends its operation to the other.'; }
      if (step >= 2) {
        const delPos = ot ? 3 : 2; A = del(A, delPos); la += ' → remote: delete ' + delPos + (ot ? ' (shifted by Alice\'s insert)' : '');
        B = ins(B, 1, 'O'); lb += ' → remote: insert "O" at 1' + (ot ? ' (unchanged, before the delete)' : '');
        msg = ot ? 'Bob\'s delete was transformed: Alice\'s insert before it moved the T from position 2 to 3. Both now read "COA". The documents converge.' : 'Alice applied "delete 2" to COAT and removed the A, so she sees COT; Bob sees COA. The copies have silently diverged.';
      }
      $('da').textContent = A; $('db').textContent = B; $('la').textContent = la; $('lb').textContent = lb; $('msg').textContent = msg;
      $('da').style.color = $('db').style.color = step >= 2 ? (A === B ? 'var(--k-cache)' : 'var(--red)') : '';
    }
    $('next').addEventListener('click', () => { step = Math.min(2, step + 1); render(); });
    $('reset').addEventListener('click', () => { step = 0; render(); });
    b.addEventListener('input', () => { step = 0; render(); }); render();
  });

  SD.register('cd-flow', box => SD.stepper(box, {
    title: 'Edits through a central document server', h: 380, w: 880,
    nodes: [
      { id: 'a', label: 'Alice\'s editor', kind: 'client', x: 90, y: 90, w: 150 },
      { id: 'b', label: 'Bob\'s editor', kind: 'client', x: 90, y: 290, w: 150 },
      { id: 's', label: 'Document server', sub: 'one owner per doc', kind: 'svc', x: 400, y: 190, w: 180, badge: 'above' },
      { id: 'log', label: 'Op log', sub: 'revision numbers', kind: 'queue', x: 660, y: 90, w: 140 },
      { id: 'snap', label: 'Snapshots', kind: 'db', x: 660, y: 290, w: 140 }
    ],
    edges: [['a', 's'], ['b', 's'], ['s', 'log'], ['s', 'snap']],
    scenarios: [
      { name: 'Concurrent edits', intro: 'The server orders operations; clients transform what they have not yet seen.', steps: [
        { from: 'a', to: 's', msg: 'op: insert "O"@1, based on rev 41', text: 'Each client sends its operation with the revision it was based on, and keeps editing locally without waiting.' },
        { from: 'b', to: 's', msg: 'op: delete @2, based on rev 41', text: 'Bob\'s op arrives second and was also based on 41.' },
        { at: 's', msg: 'rev 42 = Alice\'s insert; transform Bob\'s delete → @3 = rev 43', state: { s: 'rev 43' }, text: 'The server transforms Bob\'s operation against everything committed since rev 41.' },
        { from: 's', to: 'log', msg: 'append rev 42, rev 43', text: 'The log is the document history (and powers undo, version history and audits).' },
        { from: 's', to: 'b', msg: 'ack rev 43 + remote op rev 42', text: 'Bob transforms Alice\'s insert against his own pending ops before applying it.' },
        { from: 's', to: 'a', msg: 'ack rev 42 + remote op rev 43 (delete @3)', res: true, text: 'Both converge on the same text. Cursors are sent the same way, transformed too.' },
        { from: 's', to: 'snap', msg: 'snapshot every 500 ops', text: 'Opening a doc loads the latest snapshot plus later ops.' }
      ] },
      { name: 'Offline', intro: 'Edits made on a plane.', steps: [
        { at: 'a', msg: '30 local ops while offline (based on rev 43)', text: 'The client queues operations.' },
        { from: 'a', to: 's', msg: 'reconnect: send 30 ops based on rev 43', text: 'Meanwhile the doc moved to rev 120.' },
        { at: 's', msg: 'transform 30 ops against revs 44 to 120', res: true, text: 'The same algorithm handles long divergence; CRDT-based editors merge without a central transform, at the cost of more metadata.' }
      ] }
    ]
  }));

  /* ================= Multiplayer game ================= */
  SD.register('mg-net', box => {
    const fig = SD.frame(box, 'What each player sees with network delay', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>One-way latency<output id="o-l"></output></span><input type="range" id="l" min="10" max="200" step="10" value="80"></label>
      <label><span>Server tick rate<output id="o-t"></output></span><input type="range" id="t" min="10" max="64" step="2" value="20"></label>
      <label><span>Your own movement</span><select id="p"><option value="1">Client-side prediction</option><option value="0">Wait for the server</option></select></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="170" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-i"><b id="k-i">0</b><span>delay between pressing a key and moving</span></div><div class="kpi"><b id="k-r">0</b><span>how far behind other players appear</span></div><div class="kpi"><b id="k-b">0</b><span>server upload per match (64 players)</span></div></div>
      <p class="note">Top: your character (blue) moving on your screen versus the server's truth (outline). Bottom: another player as the server knows them (outline) versus what you render (purple), drawn a little in the past and interpolated between snapshots so motion stays smooth.</p>`;
    const $ = id => b.querySelector('#' + id); let t0 = performance.now(), timer;
    const pos = t => 60 + ((t / 1000 * 160) % 1320 < 660 ? (t / 1000 * 160) % 1320 : 1320 - (t / 1000 * 160) % 1320);
    function frame() {
      const c = b.querySelector('canvas'); if (!c) return; const x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const L = +$('l').value, T = +$('t').value, pred = +$('p').value, now = performance.now() - t0, tickMs = 1000 / T;
      const interp = 2 * tickMs, inputDelay = pred ? 0 : 2 * L + tickMs / 2, remoteLag = L + interp;
      x.strokeStyle = '#8a96a3'; x.beginPath(); x.moveTo(40, 85); x.lineTo(740, 85); x.stroke();
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('you', 4, 45); x.fillText('other player', 4, 135);
      const serverYou = pos(now - (pred ? L : L + tickMs / 2)), shownYou = pos(now - inputDelay);
      x.strokeStyle = '#1d2329'; x.lineWidth = 2; x.strokeRect(serverYou - 10, 30, 20, 30);
      x.fillStyle = '#2f5fd0'; x.fillRect(shownYou - 9, 31, 18, 28);
      const truth = pos(now + 700), snapT = Math.floor((now - remoteLag) / tickMs) * tickMs, shown = pos(snapT + 700);
      x.strokeStyle = '#1d2329'; x.strokeRect(truth - 10, 115, 20, 30);
      x.fillStyle = '#7a4fd6'; x.fillRect(shown - 9, 116, 18, 28);
      x.fillStyle = '#8a96a3'; x.fillText('outline = server now', 620, 165);
      $('k-i').textContent = Math.round(inputDelay) + ' ms'; $('kk-i').classList.toggle('hot', inputDelay > 100);
      $('k-r').textContent = Math.round(remoteLag) + ' ms';
      $('k-b').textContent = SD.bytes(T * 64 * 64 * 30 / 1) + '/s';
      $('o-l').textContent = ': ' + L + ' ms'; $('o-t').textContent = ': ' + T + ' Hz';
    }
    timer = setInterval(frame, 33); autostop(fig, () => clearInterval(timer));
  });

  SD.register('mg-flow', box => SD.stepper(box, {
    title: 'Matchmaking to an authoritative game server', h: 400, w: 880,
    nodes: [
      { id: 'p', label: 'Players', sub: 'game clients', kind: 'client', x: 90, y: 190, w: 130 },
      { id: 'mm', label: 'Matchmaker', sub: 'skill, region, ping', kind: 'svc', x: 320, y: 80, w: 170, badge: 'above' },
      { id: 'al', label: 'Fleet allocator', kind: 'svc', x: 580, y: 80, w: 150 },
      { id: 'gs', label: 'Game server', sub: 'authoritative, 20-64 Hz', kind: 'svc', x: 450, y: 300, w: 200, badge: 'below' },
      { id: 'res', label: 'Results + stats', kind: 'db', x: 760, y: 300, w: 140 }
    ],
    edges: [['p', 'mm'], ['mm', 'al'], ['al', 'gs'], ['p', 'gs'], ['gs', 'res']],
    scenarios: [
      { name: 'Play a match', intro: 'The server owns the truth; clients predict and render.', steps: [
        { from: 'p', to: 'mm', msg: 'queue: rank Gold 2, ping to regions', text: 'Tickets wait until enough players with close skill and low ping are found; constraints relax with waiting time.' },
        { from: 'mm', to: 'al', msg: 'need server for match 771 in ap-south', text: 'A fleet of pre-warmed game servers runs in each region.' },
        { from: 'al', to: 'gs', msg: 'allocate ready server, load map', text: 'One process hosts one or a few matches; state lives in memory for the match.' },
        { from: 'p', to: 'gs', msg: 'connect UDP with session token', text: 'UDP avoids head-of-line blocking; the game adds its own reliability for important messages.' },
        { from: 'p', to: 'gs', msg: 'inputs: move, aim, fire (seq 3,021)', text: 'Clients send inputs, not positions; the server simulates and validates.' },
        { from: 'gs', to: 'p', msg: 'snapshot tick 1,204 (delta compressed)', text: 'Each tick the server sends what each player can see; clients reconcile their prediction with it.' },
        { from: 'gs', to: 'res', msg: 'match result, stats', res: true, text: 'After the match the server reports results and returns to the pool.' }
      ] },
      { name: 'Hit or cheat', intro: 'Fairness under latency.', steps: [
        { from: 'p', to: 'gs', msg: 'fire at tick 1,198 (what I saw)', text: 'The shooter saw the target 100 ms in the past.' },
        { at: 'gs', msg: 'rewind positions to tick 1,198, check hit', text: 'Lag compensation: the server keeps recent history and checks the shot against what the shooter saw, within limits.' },
        { from: 'p', to: 'gs', msg: 'move 40 m in one tick', bad: true, text: 'A modified client sends an impossible movement.' },
        { at: 'gs', msg: 'reject, correct position, flag account', res: true, text: 'Because the server is authoritative, impossible actions are simply not applied.' }
      ] }
    ]
  }));
}
