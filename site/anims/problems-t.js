/* Visuals for more problems: pastebin, online judge, P2P file transfer, backup and DR. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Pastebin ================= */
  SD.register('pb-store', box => {
    const fig = SD.frame(box, 'Where should paste content live?', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>New pastes per day<output id="o-n"></output></span><input type="range" id="n" min="4" max="8" step="0.25" value="6"></label>
      <label><span>Inline in DB if under<output id="o-t"></output></span><input type="range" id="t" min="0" max="7" value="3"></label>
      <label><span>Default expiry</span><select id="e"><option value="30">30 days</option><option value="365">1 year</option><option value="3650">Never (10 years)</option></select></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="120" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-d"><b id="k-d">0</b><span>database size at steady state</span></div><div class="kpi"><b id="k-o">0</b><span>object storage size</span></div><div class="kpi"><b id="k-r">0</b><span>reads needing a second fetch</span></div></div>
      <p class="note">Paste sizes follow a long tail: most are a few KB, a few are megabytes. Small pastes inline in the metadata row make reads one hop; large ones go to object storage so the database stays small. Expiry decides how much ever piles up.</p>`;
    const $ = id => b.querySelector('#' + id);
    const th = [0, 1e3, 4e3, 16e3, 64e3, 256e3, 1e6, 1e7];
    const sizes = Array.from({ length: 2000 }, (_, i) => Math.max(120, Math.min(1e7, Math.exp(7 + 1.6 * Math.sqrt(-2 * Math.log((i + 0.5) / 2000)) * Math.cos(i * 2.399)))));
    function draw() {
      const N = 10 ** +$('n').value, T = th[+$('t').value], days = +$('e').value, live = N * days;
      let inl = 0, ext = 0, extN = 0; sizes.forEach(s => { if (s < T) inl += s; else { ext += s; extN++; } });
      const per = 1 / sizes.length, dbBytes = live * (inl * per + 300), objBytes = live * ext * per;
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const bins = new Array(40).fill(0); sizes.forEach(s => { bins[Math.min(39, Math.max(0, Math.floor((Math.log10(s) - 2) / 5 * 40)))]++; }); const mx = Math.max(...bins);
      bins.forEach((v, i) => { const lo = 10 ** (2 + i / 8), h = v / mx * 90; x.fillStyle = lo < T ? '#2f5fd0' : '#0f8b8d'; x.fillRect(20 + i * 18.5, 100 - h, 15, h); });
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('100 B', 20, 115); x.fillText('10 MB', 720, 115); x.fillText('blue: inline in DB   teal: object storage', 260, 115);
      $('k-d').textContent = SD.bytes(dbBytes); $('kk-d').classList.toggle('hot', dbBytes > 20e12);
      $('k-o').textContent = SD.bytes(objBytes); $('k-r').textContent = Math.round(extN * per * 100) + '%';
      $('o-n').textContent = ': ' + SD.fmt(Math.round(N)); $('o-t').textContent = ': ' + (T ? SD.bytes(T) : 'never inline');
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('pb-flow', box => SD.stepper(box, {
    title: 'Creating and reading a paste', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Browser', kind: 'client', x: 80, y: 180, w: 110 },
      { id: 'cdn', label: 'CDN', kind: 'edge', x: 260, y: 180, w: 100 },
      { id: 'api', label: 'Paste service', kind: 'svc', x: 450, y: 180, w: 150, badge: 'above' },
      { id: 'kv', label: 'Metadata DB', sub: 'key, expiry, small content', kind: 'db', x: 700, y: 80, w: 200 },
      { id: 'obj', label: 'Object storage', sub: 'large content', kind: 'db', x: 700, y: 290, w: 170 }
    ],
    edges: [['u', 'cdn'], ['cdn', 'api'], ['api', 'kv'], ['api', 'obj']],
    scenarios: [
      { name: 'Create', intro: 'Write once, read many.', steps: [
        { from: 'u', to: 'api', msg: 'POST /pastes, 2 KB, expires 7 days', text: 'Writes skip the CDN and go to the service.' },
        { at: 'api', msg: 'key = 8 random base62 chars', state: { api: 'aZ3kP9qT' }, text: 'Random keys are unguessable (good for unlisted pastes); a collision is retried on insert.' },
        { from: 'api', to: 'kv', msg: 'INSERT key, content (inline), expires_at', text: 'Small content sits in the same row, so a read is one lookup.' },
        { from: 'api', to: 'u', msg: '201 https://paste.example/aZ3kP9qT', res: true, text: 'Pastes are immutable; editing creates a new paste.' }
      ] },
      { name: 'Read', intro: 'Popular pastes are served from the edge.', steps: [
        { from: 'u', to: 'cdn', msg: 'GET /aZ3kP9qT', text: 'Immutable content caches perfectly.' },
        { from: 'cdn', to: 'api', msg: 'cache miss', text: 'Only the first reader per edge reaches the service.' },
        { from: 'api', to: 'kv', msg: 'get key → content_ref (large)', text: 'This paste is 3 MB, so the row holds a pointer.' },
        { from: 'api', to: 'obj', msg: 'GET object', text: 'Or redirect the browser to a signed object URL to save service bandwidth.' },
        { from: 'cdn', to: 'u', msg: '200, Cache-Control up to expiry', res: true, text: 'The cache lifetime never exceeds the paste\'s own expiry, so expired pastes vanish from the edge too.' }
      ] }
    ]
  }));

  /* ================= Online judge ================= */
  SD.register('oj-queue', box => {
    const fig = SD.frame(box, 'Submissions during a 2-hour contest', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Judge workers<output id="o-w"></output></span><input type="range" id="w" min="20" max="400" step="20" value="60"></label>
      <label><span>Contestants<output id="o-c"></output></span><input type="range" id="c" min="1000" max="30000" step="1000" value="10000"></label>
      <label><span>Seconds to judge one submission<output id="o-s"></output></span><input type="range" id="s" min="2" max="20" value="6"></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="150" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-q"><b id="k-q">0</b><span>longest wait for a verdict</span></div><div class="kpi"><b id="k-p">0</b><span>peak queue length</span></div></div>
      <p class="note">Submissions per minute (purple) rise sharply near the end of a 2-hour contest. Capacity is workers ÷ seconds per judgement (dashed line). When arrivals exceed it, the queue (red area) grows, and contestants wait for verdicts exactly when it matters most. Autoscale ahead of the end, not after.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const W = +$('w').value, C = +$('c').value, S = +$('s').value, cap = W / S * 60;
      const arr = Array.from({ length: 120 }, (_, m) => C * 0.025 * (0.4 + 2.6 * (m / 120) ** 6) * (m > 110 ? 1.6 : 1));
      let q = 0, peak = 0, wait = 0; const qs = arr.map(a => { q = Math.max(0, q + a - cap); peak = Math.max(peak, q); wait = Math.max(wait, q / cap * 60); return q; });
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const ym = Math.max(...arr, cap, ...qs) * 1.1, X = m => 30 + m / 120 * 740, Y = v => 135 - v / ym * 125;
      x.fillStyle = 'rgba(232,37,26,0.25)'; x.beginPath(); x.moveTo(X(0), Y(0)); qs.forEach((v, m) => x.lineTo(X(m), Y(v))); x.lineTo(X(119), Y(0)); x.fill();
      x.strokeStyle = '#7a4fd6'; x.lineWidth = 2; x.beginPath(); arr.forEach((v, m) => m ? x.lineTo(X(m), Y(v)) : x.moveTo(X(m), Y(v))); x.stroke();
      x.strokeStyle = '#0f8b8d'; x.setLineDash([5, 4]); x.beginPath(); x.moveTo(X(0), Y(cap)); x.lineTo(X(120), Y(cap)); x.stroke(); x.setLineDash([]);
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('start', 30, 148); x.fillText('end (120 min)', 690, 148); x.fillText('capacity ' + SD.fmt(Math.round(cap)) + '/min', 36, Y(cap) - 4);
      $('k-q').textContent = wait < 1 ? 'under 1 s' : wait < 120 ? Math.round(wait) + ' s' : Math.round(wait / 60) + ' min'; $('kk-q').classList.toggle('hot', wait > 60);
      $('k-p').textContent = SD.fmt(Math.round(peak));
      $('o-w').textContent = ': ' + W; $('o-c').textContent = ': ' + SD.fmt(C); $('o-s').textContent = ': ' + S + ' s';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('oj-flow', box => SD.stepper(box, {
    title: 'Judging one submission safely', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Contestant', kind: 'client', x: 80, y: 180, w: 120 },
      { id: 'api', label: 'Submission API', kind: 'svc', x: 280, y: 180, w: 150, badge: 'above' },
      { id: 'q', label: 'Judge queue', sub: 'priority by contest', kind: 'queue', x: 480, y: 80, w: 170 },
      { id: 'j', label: 'Judge worker', sub: 'sandbox per run', kind: 'svc', x: 480, y: 290, w: 160, badge: 'below' },
      { id: 'tc', label: 'Test cases', sub: 'cached locally', kind: 'cache', x: 740, y: 290, w: 150 },
      { id: 'db', label: 'Submissions DB', kind: 'db', x: 740, y: 80, w: 160 }
    ],
    edges: [['u', 'api'], ['api', 'q'], ['api', 'db'], ['q', 'j'], ['j', 'tc'], ['j', 'db'], ['api', 'u']],
    scenarios: [
      { name: 'Accepted', intro: 'Untrusted code, run many times, judged fairly.', steps: [
        { from: 'u', to: 'api', msg: 'submit solution.cpp for problem B', text: 'Rate limited per user; the source is stored first.' },
        { from: 'api', to: 'db', msg: 'insert submission #81231, status queued', text: 'The submission exists before judging, so nothing is lost if a worker dies.' },
        { from: 'api', to: 'q', msg: 'enqueue #81231 (contest priority)', text: 'Live contests get priority over practice submissions.' },
        { from: 'q', to: 'j', msg: 'lease #81231', text: 'A worker leases the job; if it dies, the lease expires and another worker retries.' },
        { at: 'j', msg: 'compile in sandbox (10 s limit)', text: 'Compilation is also untrusted and limited.' },
        { from: 'j', to: 'tc', msg: 'run 40 tests, 2 s CPU, 256 MB each', state: { j: '40/40 ok' }, text: 'Each run uses a fresh sandbox with no network, a read-only filesystem, and CPU time (not wall time) limits on a dedicated core for fair timing.' },
        { from: 'j', to: 'db', msg: 'verdict Accepted, 312 ms, 14 MB', text: 'Results are written idempotently by submission id.' },
        { from: 'api', to: 'u', msg: 'push verdict over WebSocket', res: true, text: 'The scoreboard updates from the same events.' }
      ] },
      { name: 'Hostile code', intro: 'Some submissions try to break the judge.', steps: [
        { from: 'q', to: 'j', msg: 'lease #81240', text: 'A submission arrives that forks endlessly and tries to open sockets.' },
        { at: 'j', msg: 'fork bomb hits pids limit; socket blocked', bad: true, text: 'cgroups cap processes and memory; seccomp blocks dangerous system calls; there is no network namespace.' },
        { at: 'j', msg: 'kill sandbox, verdict Runtime Error', res: true, text: 'The sandbox is thrown away; the worker stays healthy for the next job.' }
      ] }
    ]
  }));

  /* ================= P2P file transfer ================= */
  SD.register('p2p-swarm', box => {
    const fig = SD.frame(box, 'A swarm shares pieces instead of all downloading from one server', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Peers downloading<output id="o-n"></output></span><input type="range" id="n" min="4" max="12" value="8"></label>
      <label><span>Which piece to fetch next</span><select id="m"><option value="rare">Rarest first</option><option value="seq">In order (like streaming)</option></select></label>
      <label><span>Mode</span><select id="mode"><option value="p2p">Peer to peer</option><option value="cs">Everyone from the seeder</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Run</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 250" role="img" aria-label="Pieces per peer"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-r">0</b><span>rounds so far</span></div><div class="kpi" id="kk-s"><b id="k-s">0</b><span>pieces uploaded by the seeder</span></div><div class="kpi"><b id="k-p">0</b><span>pieces uploaded by peers</span></div></div>
      <p class="note">The file has 16 pieces. Each round every peer can upload one piece and download one piece. The seeder (top row) has everything. In peer-to-peer mode, peers trade pieces they already have, so total upload capacity grows with the swarm.</p>`;
    const $ = id => b.querySelector('#' + id), P = 16; let peers, round, seedUp, peerUp, timer = null;
    function reset() {
      clearInterval(timer); timer = null; const n = +$('n').value;
      peers = [new Array(P).fill(true)].concat(Array.from({ length: n }, () => new Array(P).fill(false)));
      round = 0; seedUp = 0; peerUp = 0; draw();
    }
    function step() {
      const p2p = $('mode').value === 'p2p', rare = $('m').value === 'rare';
      const busyUp = new Set(), got = [];
      const counts = new Array(P).fill(0); peers.forEach(pp => pp.forEach((h, i) => { if (h) counts[i]++; }));
      const order = peers.map((_, i) => i).slice(1).sort(() => Math.random() - 0.5);
      order.forEach(i => {
        const need = peers[i].map((h, k) => h ? -1 : k).filter(k => k >= 0); if (!need.length) return;
        const pick = rare ? need.sort((a, z) => counts[a] - counts[z] || Math.random() - 0.5) : need;
        for (const k of pick) {
          const src = peers.map((pp, j) => j).filter(j => j !== i && peers[j][k] && !busyUp.has(j) && (p2p || j === 0));
          if (src.length) { const j = src.includes(0) && src.length > 1 ? src.find(s => s !== 0) : src[0]; busyUp.add(j); got.push([i, k]); if (j === 0) seedUp++; else peerUp++; counts[k]++; break; }
        }
      });
      got.forEach(([i, k]) => peers[i][k] = true); round++; draw();
      if (peers.every(pp => pp.every(Boolean)) || round > 300) { clearInterval(timer); timer = null; }
    }
    function draw() {
      const rows = peers.length, rh = Math.min(26, 240 / rows);
      let svg = '';
      peers.forEach((pp, r) => {
        svg += `<text x="80" y="${10 + r * rh + rh * 0.65}" text-anchor="end" font-size="11" fill="#8a96a3">${r ? 'peer ' + r : 'seeder'}</text>`;
        pp.forEach((h, k) => { svg += `<rect x="${90 + k * 44}" y="${8 + r * rh}" width="40" height="${rh - 4}" rx="3" fill="${h ? (r ? '#0f8b8d' : '#1d2329') : '#8a96a3'}" opacity="${h ? 1 : 0.25}"/>`; });
      });
      b.querySelector('svg').innerHTML = svg;
      $('k-r').textContent = round; $('k-s').textContent = seedUp; $('k-p').textContent = peerUp;
      $('kk-s').classList.toggle('hot', seedUp > 40); $('o-n').textContent = ': ' + (peers.length - 1);
    }
    $('go').addEventListener('click', () => { if (!timer) timer = setInterval(step, 250); });
    $('reset').addEventListener('click', reset); b.querySelectorAll('select, input').forEach(e => e.addEventListener('input', reset));
    autostop(fig, () => clearInterval(timer)); reset();
  });

  SD.register('p2p-flow', box => SD.stepper(box, {
    title: 'Joining a swarm and verifying pieces', h: 380, w: 880,
    nodes: [
      { id: 'me', label: 'Your client', kind: 'client', x: 90, y: 190, w: 130 },
      { id: 'tr', label: 'Tracker or DHT', sub: 'who has this file', kind: 'edge', x: 320, y: 70, w: 170 },
      { id: 'pa', label: 'Peer A', kind: 'svc', x: 560, y: 120, w: 110, badge: 'above' },
      { id: 'pb', label: 'Peer B', kind: 'svc', x: 560, y: 300, w: 110, badge: 'below' },
      { id: 'disk', label: 'Local disk', sub: 'pieces + bitmap', kind: 'db', x: 320, y: 310, w: 150 }
    ],
    edges: [['me', 'tr'], ['me', 'pa'], ['me', 'pb'], ['me', 'disk']],
    scenarios: [
      { name: 'Download', intro: 'A small metadata file describes everything.', steps: [
        { at: 'me', msg: 'open manifest: 1,200 pieces × 1 MB, SHA-256 per piece', text: 'The manifest (or magnet link resolving to it) lists piece hashes and the info hash that identifies the file.' },
        { from: 'me', to: 'tr', msg: 'announce info hash, get peers', text: 'A tracker or a distributed hash table returns addresses of peers in the swarm.' },
        { from: 'me', to: 'pa', msg: 'handshake + bitfield exchange', text: 'Peers tell each other which pieces they have.' },
        { from: 'pa', to: 'me', msg: 'piece 417 (rarest)', text: 'Requesting the rarest pieces first keeps every piece available even if early peers leave.' },
        { from: 'me', to: 'disk', msg: 'hash OK → write piece 417, update bitmap', res: true, text: 'Every piece is verified before it is used or shared, so corrupt or malicious data cannot spread.' },
        { from: 'pb', to: 'me', msg: 'request piece 417', text: 'As soon as you have a piece, you upload it to others; tit-for-tat rewards peers that upload back.' }
      ] },
      { name: 'Bad piece', intro: 'Trust the hashes, not the peers.', steps: [
        { from: 'pb', to: 'me', msg: 'piece 90', text: 'A peer sends data.' },
        { at: 'me', msg: 'SHA-256 mismatch', bad: true, text: 'The piece does not match the manifest.' },
        { at: 'me', msg: 'discard, mark peer B suspicious, re-request from A', res: true, text: 'Peers that repeatedly send bad data are banned. Resume after a restart works the same way: hash the pieces on disk and keep the good ones.' }
      ] }
    ]
  }));

  /* ================= Backup and DR ================= */
  SD.register('dr-rpo', box => {
    const fig = SD.frame(box, 'RPO and RTO: what you lose and how long you are down', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Strategy</span><select id="m"><option value="br">Backup and restore</option><option value="pl">Pilot light</option><option value="ws">Warm standby</option><option value="aa">Active-active</option></select></label>
      <label><span>Disaster</span><select id="d"><option value="region">Region outage</option><option value="corrupt">Bad deploy deletes data</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Timeline"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-p"><b id="k-p">0</b><span>data lost (RPO)</span></div><div class="kpi" id="kk-t"><b id="k-t">0</b><span>downtime (RTO)</span></div><div class="kpi"><b id="k-c">0</b><span>cost vs a single region</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const S = {
      br: { rpo: 24 * 60, rto: 8 * 60, cost: '+10%', txt: 'Nightly snapshots copied to another region. Cheap, but you lose up to a day and rebuilding everything takes hours.' },
      pl: { rpo: 1, rto: 60, cost: '+25%', txt: 'Data replicates continuously to the second region; servers there are off or minimal and are scaled up during a disaster.' },
      ws: { rpo: 1 / 6, rto: 10, cost: '+60%', txt: 'A smaller copy of the whole stack runs in the second region with live data; failover is mostly a traffic switch and scale-up.' },
      aa: { rpo: 0, rto: 1, cost: '+100% or more', txt: 'Both regions serve traffic. Failover is routing away from the bad region, but you must handle cross-region writes and conflicts.' }
    };
    const fmt = m => m === 0 ? '≈ 0' : m < 1 ? Math.round(m * 60) + ' s' : m < 120 ? Math.round(m) + ' min' : Math.round(m / 60) + ' h';
    function draw() {
      const s = S[$('m').value], corrupt = $('d').value === 'corrupt';
      const rpo = corrupt ? Math.min(24 * 60, $('m').value === 'br' ? 24 * 60 : 15) : s.rpo, rto = corrupt ? Math.max(30, s.rto) : s.rto;
      const L = m => Math.log10(1 + m) / Math.log10(1 + 26 * 60) * 380, X = m => 410 + L(m), Xb = m => 410 - L(m);
      let svg = `<line x1="20" y1="70" x2="800" y2="70" stroke="#8a96a3"/>`;
      svg += `<rect x="${Xb(rpo)}" y="45" width="${Math.max(3, 410 - Xb(rpo))}" height="50" fill="#e8251a" opacity="0.6"/>`;
      svg += `<rect x="410" y="45" width="${Math.max(3, X(rto) - 410)}" height="50" fill="#7a4fd6" opacity="0.6"/>`;
      svg += `<line x1="410" y1="25" x2="410" y2="115" stroke="#e8251a" stroke-width="3"/><text x="410" y="18" text-anchor="middle" font-size="12" fill="#e8251a">disaster</text>`;
      svg += `<text x="${Math.min(400, Xb(rpo) + 4)}" y="112" text-anchor="${rpo > 60 ? 'start' : 'end'}" font-size="11" fill="#8a96a3">last good copy</text><text x="${Math.max(420, X(rto) - 4)}" y="112" text-anchor="${rto > 60 ? 'end' : 'start'}" font-size="11" fill="#8a96a3">service back</text>`;
      svg += `<text x="20" y="140" font-size="11" fill="#8a96a3">← 26 h before (log scale)</text><text x="800" y="140" text-anchor="end" font-size="11" fill="#8a96a3">26 h after →</text>`;
      [[1, '1 min'], [60, '1 h']].forEach(([m, t]) => { svg += `<text x="${X(m)}" y="40" text-anchor="middle" font-size="10" fill="#8a96a3">${t}</text><text x="${Xb(m)}" y="40" text-anchor="middle" font-size="10" fill="#8a96a3">${t}</text>`; });
      svg += ``;
      b.querySelector('svg').innerHTML = svg;
      $('k-p').textContent = fmt(rpo); $('kk-p').classList.toggle('hot', rpo > 60);
      $('k-t').textContent = fmt(rto); $('kk-t').classList.toggle('hot', rto > 60);
      $('k-c').textContent = s.cost;
      $('msg').textContent = s.txt + (corrupt ? ' For corruption or deletion, replicas copy the damage instantly, so you recover from point-in-time backups (snapshots plus logs) no matter the strategy.' : '');
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('dr-flow', box => SD.stepper(box, {
    title: 'Failing over a region, then recovering from bad data', h: 400, w: 880,
    nodes: [
      { id: 'dns', label: 'Global DNS / traffic manager', kind: 'edge', x: 160, y: 70, w: 230 },
      { id: 'p', label: 'Primary region', sub: 'app + DB leader', kind: 'svc', x: 160, y: 250, w: 190, badge: 'below' },
      { id: 's', label: 'Standby region', sub: 'app + DB replica', kind: 'svc', x: 500, y: 250, w: 190, badge: 'below' },
      { id: 'bk', label: 'Backup vault', sub: 'immutable, other account', kind: 'db', x: 780, y: 160, w: 190 },
      { id: 'on', label: 'On-call + runbook', kind: 'client', x: 520, y: 70, w: 170 }
    ],
    edges: [['dns', 'p'], ['dns', 's'], ['p', 's'], ['p', 'bk'], ['s', 'bk'], ['on', 'dns']],
    scenarios: [
      { name: 'Region outage', intro: 'Warm standby with asynchronous replication.', steps: [
        { from: 'p', to: 's', msg: 'async replication, lag 4 s', text: 'In normal operation the standby is a few seconds behind.' },
        { at: 'p', msg: 'region unreachable', bad: true, state: { p: 'down' }, text: 'Health checks from several locations fail; one failing probe is not enough to fail over.' },
        { from: 'on', to: 'dns', msg: 'declare disaster (runbook step 1)', text: 'Many teams keep a human decision for region failover to avoid flapping and split brain; the steps after it are automated.' },
        { at: 's', msg: 'promote replica to leader, fence old primary', state: { s: 'leader' }, text: 'Fencing (revoking the old leader\'s write access) prevents two leaders if the old region comes back.' },
        { from: 'dns', to: 's', msg: 'route 100% of traffic to standby', text: 'Low DNS TTLs or anycast make the switch take effect in a minute or two.' },
        { at: 's', msg: 'scale up to full capacity', res: true, text: 'RPO is the replication lag (about 4 s of writes may be lost); RTO is detection plus promotion plus routing.' }
      ] },
      { name: 'Bad data', intro: 'A bug deleted rows; replicas copied the deletion.', steps: [
        { at: 'p', msg: 'migration bug deletes 2M orders at 14:05', bad: true, text: 'Replication is not backup: the standby deleted them too.' },
        { from: 'bk', to: 's', msg: 'restore snapshot 14:00 + logs to 14:04 into a side DB', text: 'Point-in-time recovery: last snapshot plus write-ahead logs replayed to just before the bug.' },
        { at: 's', msg: 'copy missing rows back into production', text: 'Usually only the damaged data is repaired rather than rolling back everything.' },
        { at: 'bk', msg: 'backups immutable for 30 days', res: true, text: 'Write-once storage in a separate account protects backups from ransomware and from the same bug. Restores are tested regularly; an untested backup is a hope, not a plan.' }
      ] }
    ]
  }));
}
