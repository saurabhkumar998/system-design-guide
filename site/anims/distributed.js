/* Visuals for Module 3: Distributing data. */
{
  const COLORS = ['#2f5fd0', '#0f8b8d', '#7a4fd6', '#d9480f', '#2b8a3e', '#c2255c', '#5c7cfa', '#868e96'];
  const hash32 = s => { let x = 2166136261; for (let i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619); } x ^= x >>> 13; x = Math.imul(x, 0x5bd1e995); x ^= x >>> 15; return x >>> 0; };
  const H = s => hash32(s) / 4294967296; // position on ring, 0..1

  /* ---------- Consistent hashing ring ---------- */
  SD.register('hash-ring', box => {
    const fig = SD.frame(box, 'Consistent hashing ring', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Virtual nodes per server: <output id="o-v"></output></span><input type="range" id="v" min="1" max="64" value="1"></label><label>Compare with<select id="cmp"><option value="ring">ring only</option><option value="mod">hash(key) mod N</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="add">Add a server</button><button class="vbtn danger" id="rm">Remove a server</button><button class="vbtn" id="rs">Reset</button></div>
      <div class="cols2" style="align-items:center"><div class="stage" style="padding:0"><svg viewBox="0 0 400 400" role="img" aria-label="Hash ring"></svg></div><div><div class="kpis"><div class="kpi hot"><b id="mv">0</b><span>keys moved by the last change</span></div><div class="kpi"><b id="mm">0</b><span>keys mod N would have moved</span></div></div><div id="load"></div></div></div>
      <p class="note">200 keys (small dots) sit on the ring at hash(key). Each key belongs to the first server point clockwise from it. Adding or removing a server only moves the keys in the arcs next to its points. Raise the virtual nodes to even out the load.</p>`;
    const $ = id => b.querySelector('#' + id);
    const svg = b.querySelector('svg');
    const keys = Array.from({ length: 200 }, (_, i) => 'key' + i);
    let servers = ['A', 'B', 'C', 'D'], nextId = 4, prevOwner = null, prevMod = null;
    const owners = () => {
      const vn = +$('v').value, pts = [];
      servers.forEach((s, k) => { for (let j = 0; j < vn; j++) pts.push([H(s + '#' + j), s]); });
      pts.sort((a, b) => a[0] - b[0]);
      const own = {};
      keys.forEach(key => { const p = H(key); const hit = pts.find(x => x[0] >= p) || pts[0]; own[key] = hit[1]; });
      return { own, pts };
    };
    const modOwn = () => Object.fromEntries(keys.map(k => [k, servers[hash32(k + '!') % servers.length]]));
    const col = s => COLORS[(s.charCodeAt(0) - 65) % COLORS.length];
    function draw(change) {
      const { own, pts } = owners(), mod = modOwn();
      if (change && prevOwner) {
        $('mv').textContent = keys.filter(k => own[k] !== prevOwner[k]).length + ' of 200';
        $('mm').textContent = keys.filter(k => mod[k] !== prevMod[k]).length + ' of 200';
      }
      prevOwner = own; prevMod = mod;
      const cx = 200, cy = 200, R = 150;
      const P = (f, r) => [cx + r * Math.sin(f * 2 * Math.PI), cy - r * Math.cos(f * 2 * Math.PI)];
      let h = `<circle cx="200" cy="200" r="${R}" fill="none" stroke="var(--line)" stroke-width="10"/>`;
      keys.forEach(k => { const [x, y] = P(H(k), R + 18); h += `<circle cx="${x}" cy="${y}" r="3.2" fill="${col(own[k])}"/>`; });
      pts.forEach(([f, s]) => { const [x, y] = P(f, R); h += `<circle cx="${x}" cy="${y}" r="${pts.length > 60 ? 4 : 9}" fill="${col(s)}" stroke="var(--bg)" stroke-width="2"/>`; });
      if (+$('v').value <= 2) pts.forEach(([f, s]) => { const [x, y] = P(f, R - 28); h += `<text x="${x}" y="${y + 5}" text-anchor="middle" style="font:600 14px Inter;fill:${col(s)}">${s}</text>`; });
      svg.innerHTML = h;
      const cnt = {}; servers.forEach(s => cnt[s] = 0); keys.forEach(k => cnt[own[k]]++);
      const max = Math.max(...Object.values(cnt)), ideal = 200 / servers.length;
      $('load').innerHTML = `<p class="note" style="margin:6px 0">Keys per server (ideal ${ideal.toFixed(0)}; busiest is ${(max / ideal).toFixed(2)}× the ideal)</p>` + servers.map(s => `<div class="ladder"><div class="r" style="grid-template-columns:3em minmax(0,1fr) 3em"><span>${s}</span><div class="b"><i style="width:${cnt[s] / Math.max(max, 1) * 100}%;background:${col(s)}"></i></div><span class="v">${cnt[s]}</span></div></div>`).join('');
      $('o-v').textContent = $('v').value;
      $('mm').parentElement.style.display = $('cmp').value === 'mod' ? '' : 'none';
    }
    $('add').onclick = () => { if (servers.length >= 8) return; servers.push(String.fromCharCode(65 + nextId++ % 8)); servers = [...new Set(servers)]; draw(true); };
    $('rm').onclick = () => { if (servers.length <= 2) return; servers.splice(Math.floor(servers.length / 2), 1); draw(true); };
    $('rs').onclick = () => { servers = ['A', 'B', 'C', 'D']; nextId = 4; prevOwner = null; $('mv').textContent = '0'; $('mm').textContent = '0'; draw(false); };
    b.addEventListener('input', e => { if (e.target.id === 'v') { prevOwner = null; draw(false); } });
    b.addEventListener('change', () => draw(false));
    draw(false);
  });

  /* ---------- Sharding skew ---------- */
  SD.register('shard-skew', box => {
    const fig = SD.frame(box, 'Where does the load land?', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Partition by<select id="st"><option value="hash">hash(user_id)</option><option value="range">range of user_id (signup order)</option><option value="geo">country</option></select></label><label><span>Shards: <output id="o-n"></output></span><input type="range" id="n" min="2" max="8" value="4"></label><label class="chk" style="align-self:end"><input type="checkbox" id="celeb"> A celebrity's post goes viral</label><label class="chk" style="align-self:end"><input type="checkbox" id="split"> Split the hot key (key#0..9)</label></div>
      <div id="bars"></div><p class="note" id="nt"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const n = +$('n').value, st = $('st').value, celeb = $('celeb').checked, split = $('split').checked;
      $('o-n').textContent = n;
      const load = new Array(n).fill(0), data = new Array(n).fill(0);
      for (let u = 0; u < 4000; u++) {
        const recent = u / 4000; // later signups are more active
        const act = 0.3 + 1.4 * recent;
        let s;
        if (st === 'hash') s = hash32('u' + u) % n;
        else if (st === 'range') s = Math.min(n - 1, Math.floor(u / 4000 * n));
        else { const c = hash32('c' + u) % 100; s = c < 45 ? 0 : c < 65 ? 1 % n : c < 80 ? 2 % n : 3 + (c % Math.max(1, n - 3)); s = Math.min(s, n - 1); }
        load[s] += act; data[s] += 1;
      }
      if (celeb) { if (split) for (let k = 0; k < 10; k++) load[hash32('celeb#' + k) % n] += 2500 / 10; else load[hash32('celeb') % n] += 2500; }
      const max = Math.max(...load), avg = load.reduce((a, x) => a + x, 0) / n;
      $('bars').innerHTML = load.map((l, k) => `<div class="ladder"><div class="r" style="grid-template-columns:5em minmax(0,1fr) 6em"><span>Shard ${k + 1}</span><div class="b"><i style="width:${l / max * 100}%;background:${l > avg * 1.5 ? 'var(--red)' : 'var(--k-db)'}"></i></div><span class="v">${Math.round(l)} req/s</span></div></div>`).join('');
      const notes = { hash: 'Hashing spreads users evenly whatever their signup order or location, but range queries over user IDs now hit every shard.', range: 'Range partitioning keeps neighbouring IDs together (good for range scans), but new users are the most active, so the last shard runs hot.', geo: 'Partitioning by country follows real-world skew: one big country dominates one shard.' };
      $('nt').textContent = notes[st] + (celeb ? (split ? ' Splitting the hot key spreads its traffic over several shards; readers now combine ten sub-keys.' : ' A single hot key overloads one shard no matter how good the partitioning is.') : '') + ` Busiest shard: ${(max / avg).toFixed(1)}× the average.`;
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  /* ---------- Replication and failover ---------- */
  const rep = [
    { id: 'c', label: 'Client', kind: 'client', x: 80, y: 170, w: 110 },
    { id: 'l', label: 'Leader', sub: 'accepts writes', kind: 'db', x: 340, y: 170, w: 150, h: 60, badge: 'above' },
    { id: 'f1', label: 'Follower 1', kind: 'db', x: 640, y: 70, w: 140, h: 56 },
    { id: 'f2', label: 'Follower 2', kind: 'db', x: 640, y: 270, w: 140, h: 56 }
  ];
  SD.register('replication-flow', box => SD.stepper(box, {
    title: 'Leader-follower replication', h: 340, nodes: rep,
    edges: [['c', 'l'], ['l', 'f1'], ['l', 'f2'], ['c', 'f1'], ['c', 'f2']],
    state: { l: 'log: 1..41', f1: 'log: 1..41', f2: 'log: 1..41' },
    scenarios: [
      { name: 'Async replication', intro: 'The leader confirms writes before followers have them. Fast, but followers lag.', steps: [
        { from: 'c', to: 'l', msg: 'write #42', state: { l: 'log: 1..42' }, text: 'A write reaches the leader and is appended to its log.' },
        { from: 'l', to: 'c', msg: 'ok', res: true, text: 'The leader confirms at once. The client moves on.' },
        { from: 'l', to: 'f1', msg: 'ship #42', state: { f1: 'log: 1..42' }, text: 'The change streams to follower 1 a few milliseconds later.' },
        { from: 'c', to: 'f2', msg: 'read', bad: true, state: { f2: 'log: 1..41 (lagging)' }, hot: ['f2'], text: 'The same user reads from follower 2, which has not received #42 yet. They do not see their own write. Fix: read-your-writes, by routing a user\'s reads to the leader for a short time after they write, or waiting for the follower to reach their write position.' },
        { from: 'l', to: 'f2', msg: 'ship #42', state: { f2: 'log: 1..42' }, text: 'Follower 2 catches up. Replication lag is usually milliseconds, but can grow to seconds or minutes under load.' }
      ] },
      { name: 'Semi-sync', intro: 'The leader waits for at least one follower before confirming. A confirmed write survives the loss of the leader.', steps: [
        { from: 'c', to: 'l', msg: 'write #42', state: { l: 'log: 1..42' }, text: 'The write reaches the leader.' },
        { from: 'l', to: 'f1', msg: 'ship #42', state: { f1: 'log: 1..42' }, text: 'The leader ships it to followers.' },
        { from: 'f1', to: 'l', msg: 'ack', res: true, text: 'Follower 1 acknowledges.' },
        { from: 'l', to: 'c', msg: 'ok', res: true, text: 'Only now does the client get its confirmation: one extra round trip inside the data centre.' },
        { from: 'l', to: 'f2', msg: 'ship #42', state: { f2: 'log: 1..42' }, text: 'Follower 2 catches up asynchronously. If one follower is slow, the leader still needs only one ack.' }
      ] },
      { name: 'Leader fails', intro: 'Automatic failover: detect, elect, redirect. The risky part is writes that only the old leader had.', steps: [
        { from: 'c', to: 'l', msg: 'write #42', state: { l: 'log: 1..42', f1: 'log: 1..41', f2: 'log: 1..41' }, text: 'An async write #42 is confirmed by the leader but not yet shipped.' },
        { at: 'l', msg: 'crash', bad: true, state: { l: 'DOWN' }, hot: ['l'], text: 'The leader crashes. Health checks miss several heartbeats (typically 10 to 30 seconds) before failover starts, to avoid reacting to a short blip.' },
        { at: 'f1', msg: 'promoted', state: { f1: 'NEW LEADER\nlog: 1..41' }, hot: ['f1'], text: 'A coordinator (or consensus among nodes) promotes the most up-to-date follower. Write #42 is lost: it was confirmed to the client but never reached a follower.' },
        { from: 'f1', to: 'f2', msg: 'follow me', text: 'The other follower now replicates from the new leader.' },
        { from: 'c', to: 'f1', msg: 'write #43', text: 'Clients are redirected (DNS, proxy or service discovery) and writes resume.' },
        { at: 'l', msg: 'old leader returns', bad: true, state: { l: 'thinks it is leader!' }, text: 'If the old leader comes back still believing it leads, two nodes accept writes: split brain. Fencing tokens or epoch numbers make the rest of the system reject the old leader.' }
      ] }
    ]
  }));

  /* ---------- CAP during a partition ---------- */
  SD.register('cap-partition', box => SD.stepper(box, {
    title: 'A network partition forces a choice', h: 330,
    nodes: [
      { id: 'u1', label: 'User in Mumbai', kind: 'client', x: 100, y: 80, w: 150 },
      { id: 'a', label: 'Replica A', sub: 'Mumbai', kind: 'db', x: 290, y: 230, w: 140, h: 60, badge: 'below' },
      { id: 'b', label: 'Replica B', sub: 'Frankfurt', kind: 'db', x: 560, y: 230, w: 140, h: 60, badge: 'below' },
      { id: 'u2', label: 'User in Berlin', kind: 'client', x: 730, y: 80, w: 150 }
    ],
    edges: [['u1', 'a'], ['a', 'b'], ['b', 'u2']],
    state: { a: 'stock = 1', b: 'stock = 1' },
    scenarios: [
      { name: 'Choose consistency (CP)', intro: 'The link between the replicas breaks. A CP system refuses operations it cannot make consistent.', steps: [
        { from: 'a', to: 'b', msg: '✕ link down', bad: true, text: 'The network between the two regions fails. Both replicas are healthy but cannot talk.' },
        { from: 'u1', to: 'a', msg: 'buy last item', text: 'A user in Mumbai tries to buy the last item.' },
        { at: 'a', msg: 'cannot reach majority', state: { a: 'stock = 1 (write refused)' }, hot: ['a'], text: 'Replica A cannot confirm the write with B (or with a majority), so it refuses or times out. The data stays correct.' },
        { from: 'a', to: 'u1', msg: '503, try later', res: true, bad: true, text: 'The user sees an error. The system chose consistency over availability for this operation.' }
      ] },
      { name: 'Choose availability (AP)', intro: 'An AP system keeps accepting operations on both sides and reconciles later.', steps: [
        { from: 'a', to: 'b', msg: '✕ link down', bad: true, text: 'The same partition.' },
        { from: 'u1', to: 'a', msg: 'buy last item', state: { a: 'stock = 0 (sold to Mumbai)' }, text: 'Mumbai\'s purchase succeeds locally.' },
        { from: 'u2', to: 'b', msg: 'buy last item', state: { b: 'stock = 0 (sold to Berlin)' }, hot: ['b'], text: 'Berlin\'s purchase also succeeds. Both users got a confirmation.' },
        { from: 'a', to: 'b', msg: 'link heals, sync', bad: true, state: { a: 'conflict: sold twice', b: 'conflict: sold twice' }, hot: ['a', 'b'], text: 'When the link heals, the replicas find conflicting writes. The business must resolve it: apologise and refund one, or backorder. Fine for a shopping cart or a like count; not for the last seat on a flight.' }
      ] }
    ]
  }));

  /* ---------- Quorum lab ---------- */
  SD.register('quorum-lab', box => {
    const fig = SD.frame(box, 'Quorum lab: N, W and R', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Replicas N: <output id="o-n"></output></span><input type="range" id="n" min="3" max="7" step="2" value="3"></label><label><span>Write quorum W: <output id="o-w"></output></span><input type="range" id="w" min="1" max="3" value="2"></label><label><span>Read quorum R: <output id="o-r"></output></span><input type="range" id="r" min="1" max="3" value="2"></label></div>
      <div class="inrow"><button class="vbtn primary" id="wr">Write next version</button><button class="vbtn" id="rd">Read</button><button class="vbtn danger" id="kill">Take a replica down</button><button class="vbtn" id="heal">Heal all</button></div>
      <div class="bits" id="reps" style="grid-template-columns:repeat(7,minmax(0,1fr))"></div>
      <div class="kpis"><div class="kpi" id="rule"><b id="ru"></b><span id="rus"></span></div><div class="kpi"><b id="res">–</b><span id="ress">last operation</span></div></div>
      <ul class="log" id="lg"></ul>`;
    const $ = id => b.querySelector('#' + id);
    let reps, ver;
    const log = (t, bad) => { const li = document.createElement('li'); li.innerHTML = t; if (bad) li.className = 'fp'; $('lg').prepend(li); while ($('lg').children.length > 5) $('lg').lastChild.remove(); };
    function reset() { const n = +$('n').value; reps = Array.from({ length: n }, () => ({ v: 1, up: true })); ver = 1; draw(); }
    function draw(touched = []) {
      const n = +$('n').value; $('w').max = n; $('r').max = n;
      const W = Math.min(+$('w').value, n), R = Math.min(+$('r').value, n);
      $('o-n').textContent = n; $('o-w').textContent = W; $('o-r').textContent = R;
      $('reps').innerHTML = reps.map((x, k) => `<div class="${x.up ? 'set' : ''}${touched.includes(k) ? ' probe' : ''}" style="aspect-ratio:auto;padding:10px 0">${x.up ? 'v' + x.v : 'down'}</div>`).join('');
      const ok = R + W > n;
      $('ru').textContent = `R + W = ${R + W} ${ok ? '>' : '≤'} N = ${n}`;
      $('rus').textContent = ok ? 'Every read set overlaps every write set, so a read sees the latest acknowledged write.' : 'Read and write sets can miss each other: stale reads are possible.';
      $('rule').classList.toggle('hot', !ok);
    }
    const pick = (k) => { const up = reps.map((x, i) => x.up ? i : -1).filter(i => i >= 0); for (let i = up.length - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [up[i], up[j]] = [up[j], up[i]]; } return up.slice(0, k); };
    $('wr').onclick = () => {
      const W = +$('w').value, up = reps.filter(x => x.up).length;
      if (up < W) { $('res').textContent = 'write failed'; log(`Only ${up} replicas are up but W = ${W}: the write is <b>rejected</b> (unavailable for writes).`, true); draw(); return; }
      ver++; const t = pick(W); t.forEach(i => reps[i].v = ver);
      $('res').textContent = 'wrote v' + ver; log(`Wrote <b>v${ver}</b> to replicas ${t.map(i => i + 1).join(', ')} and acknowledged after ${W}. The others get it later (read repair or anti-entropy).`); draw(t);
    };
    $('rd').onclick = () => {
      const R = +$('r').value, up = reps.filter(x => x.up).length;
      if (up < R) { $('res').textContent = 'read failed'; log(`Only ${up} replicas are up but R = ${R}: the read <b>fails</b>.`, true); draw(); return; }
      const t = pick(R), best = Math.max(...t.map(i => reps[i].v));
      const stale = best < ver;
      $('res').textContent = 'read v' + best;
      log(`Read from replicas ${t.map(i => i + 1).join(', ')} and took the newest: <b>v${best}</b>${stale ? ` while v${ver} exists. <b>Stale read.</b>` : '. Up to date.'}`, stale); draw(t);
    };
    $('kill').onclick = () => { const up = reps.map((x, i) => x.up ? i : -1).filter(i => i >= 0); if (up.length) { reps[up[up.length - 1]].up = false; log(`Replica ${up[up.length - 1] + 1} is down.`); } draw(); };
    $('heal').onclick = () => { reps.forEach(x => { x.up = true; x.v = ver; }); log('All replicas are back and repaired to v' + ver + '.'); draw(); };
    b.addEventListener('input', e => { if (e.target.id === 'n') reset(); else draw(); });
    reset();
  });

  /* ---------- Raft ---------- */
  const ring5 = [0, 1, 2, 3, 4].map(k => ({ id: 'n' + k, label: 'Node ' + (k + 1), kind: 'svc', x: 410 + 250 * Math.sin(k * 2 * Math.PI / 5), y: 175 - 125 * Math.cos(k * 2 * Math.PI / 5), w: 110, h: 48 }));
  SD.register('raft', box => SD.stepper(box, {
    title: 'Raft: election, log replication and a partition', h: 380, nodes: ring5,
    edges: [['n0', 'n1'], ['n0', 'n2'], ['n0', 'n3'], ['n0', 'n4'], ['n1', 'n2'], ['n3', 'n4'], ['n2', 'n3']],
    scenarios: [
      { name: 'Leader election', intro: 'Every node starts as a follower with a random election timeout (for example 150 to 300 ms).', state: { n0: 'follower, term 1', n1: 'follower', n2: 'follower', n3: 'follower', n4: 'follower' }, steps: [
        { at: 'n2', msg: 'timeout: no heartbeat', state: { n2: 'CANDIDATE, term 2\nvotes: 1 (self)' }, hot: ['n2'], text: 'Node 3 hears nothing from a leader before its timer fires. It becomes a candidate, increments the term to 2 and votes for itself.' },
        { from: 'n2', to: 'n1', msg: 'RequestVote term 2', text: 'It asks every other node for a vote.' },
        { from: 'n1', to: 'n2', msg: 'vote yes', res: true, state: { n2: 'CANDIDATE, term 2\nvotes: 2' }, text: 'Node 2 has not voted in term 2 and the candidate\'s log is at least as up to date as its own, so it votes yes. Each node votes at most once per term.' },
        { from: 'n3', to: 'n2', msg: 'vote yes', res: true, state: { n2: 'LEADER, term 2\nvotes: 3 of 5' }, hot: ['n2'], text: 'Node 4 votes yes. Three of five is a majority: node 3 is leader for term 2. Two leaders in one term are impossible, because two majorities always share a node.' },
        { from: 'n2', to: 'n0', msg: 'heartbeat term 2', state: { n0: 'follower, term 2' }, text: 'The leader sends heartbeats to everyone, which resets their timers and stops new elections.' }
      ] },
      { name: 'Log replication', intro: 'The leader appends commands to its log and commits them once a majority has stored them.', state: { n2: 'LEADER t2\nlog: [x=1]', n0: 'log: [x=1]', n1: 'log: [x=1]', n3: 'log: [x=1]', n4: 'log: [x=1]' }, steps: [
        { at: 'n2', msg: 'client: set y=2', state: { n2: 'LEADER t2\nlog: [x=1, y=2*]' }, hot: ['n2'], text: 'A client sends a command. The leader appends it to its log, uncommitted (marked *).' },
        { from: 'n2', to: 'n1', msg: 'AppendEntries y=2', state: { n1: 'log: [x=1, y=2*]' }, text: 'The leader sends the entry to followers.' },
        { from: 'n2', to: 'n3', msg: 'AppendEntries y=2', state: { n3: 'log: [x=1, y=2*]' }, text: 'Two followers store it and acknowledge.' },
        { at: 'n2', msg: 'majority (3 of 5): commit', state: { n2: 'LEADER t2\nlog: [x=1, y=2] ✓' }, hot: ['n2'], text: 'With the leader, three of five nodes have the entry, so it is committed. The leader applies it and replies to the client. Nodes 1 and 5 catch up later; a slow minority never blocks progress.' }
      ] },
      { name: 'Network partition', intro: 'The old leader ends up on the minority side of a split.', state: { n0: 'LEADER t2', n1: 'follower t2', n2: 'follower t2', n3: 'follower t2', n4: 'follower t2' }, steps: [
        { from: 'n0', to: 'n2', msg: '✕ partition', bad: true, text: 'The network splits: nodes 1 and 2 on one side, nodes 3, 4 and 5 on the other. Node 1 is the leader.' },
        { at: 'n0', msg: 'cannot commit', bad: true, state: { n0: 'LEADER t2\nwrite z=9: no majority' }, hot: ['n0'], text: 'Node 1 accepts a write but can only reach node 2: two of five is not a majority, so the write never commits and the client gets no success.' },
        { at: 'n3', msg: 'election, term 3', state: { n3: 'LEADER t3' }, hot: ['n3'], text: 'On the majority side, node 4 times out, wins votes from nodes 3 and 5, and becomes leader of term 3. That side keeps serving writes.' },
        { from: 'n3', to: 'n0', msg: 'heals: term 3', state: { n0: 'follower t3\nz=9 discarded' }, text: 'When the network heals, node 1 sees the higher term, steps down, and replaces its uncommitted entry with the new leader\'s log. Nothing committed was lost, and there was never a moment with two working leaders.' }
      ] }
    ]
  }));

  /* ---------- Gossip ---------- */
  SD.register('gossip-sim', box => {
    const fig = SD.frame(box, 'Gossip: how fast does news spread?', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Nodes: <output id="o-n"></output></span><input type="range" id="n" min="16" max="128" step="16" value="64"></label><label><span>Fan-out per round: <output id="o-f"></output></span><input type="range" id="f" min="1" max="4" value="2"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Run</button><button class="vbtn" id="step">One round</button><button class="vbtn" id="rs">Reset</button></div>
      <div class="bits" id="g" style="grid-template-columns:repeat(16,minmax(0,1fr))"></div>
      <div class="kpis"><div class="kpi hot"><b id="rd">0</b><span>rounds so far</span></div><div class="kpi"><b id="inf">1</b><span>nodes that know</span></div><div class="kpi"><b id="lg"></b><span>log₂(N), the rough number of rounds to expect</span></div></div>`;
    const $ = id => b.querySelector('#' + id);
    let know, round, timer;
    function reset() { clearInterval(timer); timer = null; $('go').textContent = 'Run'; const n = +$('n').value; know = new Array(n).fill(false); know[0] = true; round = 0; draw([]); }
    function draw(fresh) {
      const n = know.length; $('o-n').textContent = n; $('o-f').textContent = $('f').value;
      $('g').innerHTML = know.map((k, i) => `<div class="${k ? 'set' : ''}${fresh.includes(i) ? ' probe' : ''}"></div>`).join('');
      $('rd').textContent = round; $('inf').textContent = know.filter(Boolean).length + ' of ' + n; $('lg').textContent = Math.log2(n).toFixed(1);
    }
    function step() {
      const n = know.length, f = +$('f').value, fresh = [];
      if (know.every(Boolean)) { clearInterval(timer); timer = null; $('go').textContent = 'Run'; return; }
      const senders = know.map((k, i) => k ? i : -1).filter(i => i >= 0);
      senders.forEach(() => { for (let j = 0; j < f; j++) { const t = Math.floor(Math.random() * n); if (!know[t] && !fresh.includes(t)) fresh.push(t); } });
      fresh.forEach(t => know[t] = true); round++; draw(fresh);
    }
    $('step').onclick = step;
    $('go').onclick = () => { if (timer) { clearInterval(timer); timer = null; $('go').textContent = 'Run'; return; } $('go').textContent = 'Pause'; timer = setInterval(step, 700); };
    $('rs').onclick = reset;
    b.addEventListener('input', reset);
    const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { clearInterval(timer); mo.disconnect(); } });
    mo.observe(document.body, { childList: true, subtree: true });
    reset();
  });

  /* ---------- Merkle tree compare ---------- */
  SD.register('merkle-compare', box => {
    const fig = SD.frame(box, 'Finding differences between two replicas', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<p class="note" style="margin-top:0">Each replica holds 8 key ranges. Click a range on replica B to change its data, then compare. Only mismatching hashes are followed down.</p>
      <div class="inrow"><button class="vbtn primary" id="cmp">Compare</button><button class="vbtn" id="rs">Make identical</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 300" role="img" aria-label="Two Merkle trees"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="hc">0</b><span>hashes compared</span></div><div class="kpi"><b id="dc">0</b><span>ranges found different</span></div><div class="kpi"><b>8</b><span>ranges a full compare would send</span></div></div>`;
    const $ = id => b.querySelector('#' + id);
    const svg = b.querySelector('svg');
    let diff = new Set([5]), mark = new Set(), hits = 0;
    const h4 = s => (hash32(s) >>> 16).toString(16).padStart(4, '0');
    function tree(isB) {
      const lv = [Array.from({ length: 8 }, (_, i) => h4('r' + i + (isB && diff.has(i) ? 'changed' : '')))];
      while (lv[lv.length - 1].length > 1) { const p = lv[lv.length - 1], q = []; for (let i = 0; i < p.length; i += 2) q.push(h4(p[i] + p[i + 1])); lv.push(q); }
      return lv;
    }
    function draw() {
      const A = tree(false), B = tree(true); let h = '';
      [[A, 0, 'Replica A'], [B, 410, 'Replica B']].forEach(([T, ox, name], side) => {
        h += `<text x="${ox + 205}" y="18" text-anchor="middle" style="font:600 14px Inter;fill:var(--ink)">${name}</text>`;
        const ys = [250, 180, 110, 45];
        T.forEach((lvl, d) => lvl.forEach((hh, i) => {
          const n = lvl.length, x = ox + 25 + (i + 0.5) * (360 / n), y = ys[d];
          if (d > 0) [0, 1].forEach(c => { const cx = ox + 25 + (2 * i + c + 0.5) * (360 / (n * 2)); h += `<line x1="${x}" y1="${y + 12}" x2="${cx}" y2="${ys[d - 1] - 12}" class="ln"/>`; });
          const differs = T === B && hh !== A[d][i], key = d + ':' + i, m = mark.has(key);
          h += `<g ${d === 0 && side ? `data-leaf="${i}" style="cursor:pointer"` : ''}><rect x="${x - 21}" y="${y - 12}" width="42" height="24" rx="5" fill="${m && differs ? '#e8251a' : m ? 'var(--k-cache)' : 'var(--panel2)'}" stroke="var(--line)"/><text x="${x}" y="${y + 4}" text-anchor="middle" style="font:11px ui-monospace,monospace;fill:${m ? '#fff' : 'var(--ink)'}">${hh}</text></g>`;
        }));
      });
      svg.innerHTML = h;
    }
    svg.addEventListener('click', e => { const g = e.target.closest('[data-leaf]'); if (!g) return; const i = +g.dataset.leaf; diff.has(i) ? diff.delete(i) : diff.add(i); mark.clear(); draw(); });
    $('rs').onclick = () => { diff.clear(); mark.clear(); $('hc').textContent = 0; $('dc').textContent = 0; draw(); };
    $('cmp').onclick = () => {
      const A = tree(false), B = tree(true); mark.clear(); hits = 0; let found = 0;
      const queue = [[3, 0]], seq = [];
      while (queue.length) { const [d, i] = queue.shift(); seq.push([d, i]); hits++; if (A[d][i] !== B[d][i]) { if (d === 0) found++; else queue.push([d - 1, 2 * i], [d - 1, 2 * i + 1]); } }
      $('hc').textContent = hits; $('dc').textContent = found;
      seq.forEach(([d, i], k) => setTimeout(() => { mark.add(d + ':' + i); draw(); }, k * 350));
    };
    draw();
  });
}
