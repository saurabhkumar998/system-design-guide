/* Visuals for more problems: ZooKeeper-style coordination, user presence, email service, Q&A site. */
{
  /* ================= Coordination service (ZooKeeper) ================= */
  SD.register('zk-herd', box => {
    const fig = SD.frame(box, 'Leader election without a thundering herd', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Candidates waiting<output id="o-n"></output></span><input type="range" id="n" min="3" max="12" value="8"></label>
      <label><span>Recipe</span><select id="m"><option value="herd">Everyone watches /leader</option><option value="seq">Watch your predecessor</option></select></label></div>
      <div class="inrow"><button class="vbtn danger" id="kill">Current leader dies</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Znodes"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-w"><b id="k-w">0</b><span>watch notifications on this change</span></div><div class="kpi"><b id="k-r">0</b><span>reads and create attempts that follow</span></div><div class="kpi"><b id="k-l">-</b><span>new leader</span></div></div>
      <p class="note" id="msg">Each candidate creates an ephemeral sequential znode under /election. The lowest number is the leader.</p>`;
    const $ = id => b.querySelector('#' + id); let nodes, last = null;
    function reset() { const n = +$('n').value; nodes = Array.from({ length: n }, (_, i) => ({ seq: i + 1, alive: true })); last = null; draw(); }
    function draw() {
      const herd = $('m').value === 'herd', alive = nodes.filter(x => x.alive), leader = alive[0];
      let svg = `<rect x="350" y="10" width="120" height="30" rx="6" fill="#1d2329"/><text x="410" y="30" text-anchor="middle" font-size="12" fill="#fff">/election</text>`;
      const w = 780 / nodes.length;
      nodes.forEach((x, i) => {
        const cx = 20 + i * w + w / 2, isL = leader && x.seq === leader.seq;
        svg += `<line x1="410" y1="40" x2="${cx}" y2="90" stroke="#8a96a3" opacity="${x.alive ? 1 : 0.2}"/>`;
        svg += `<rect x="${cx - w / 2 + 4}" y="90" width="${w - 8}" height="34" rx="6" fill="${!x.alive ? '#e8251a' : isL ? '#0f8b8d' : '#2f5fd0'}" opacity="${x.alive ? 1 : 0.35}"/>`;
        svg += `<text x="${cx}" y="111" text-anchor="middle" font-size="11" fill="#fff">n_${String(x.seq).padStart(3, '0')}${isL ? ' ★' : ''}</text>`;
        if (x.alive && !isL) {
          if (herd) svg += `<path d="M${cx} 124 Q ${cx} 170 ${(cx + 410) / 2} 175" stroke="#7a4fd6" fill="none" stroke-dasharray="3 3"/>`;
          else { const prev = alive[alive.indexOf(x) - 1], px = 20 + nodes.indexOf(prev) * w + w / 2; svg += `<path d="M${cx} 124 Q ${(cx + px) / 2} 160 ${px} 124" stroke="#7a4fd6" fill="none" marker-end="url(#zka)"/>`; }
        }
      });
      svg = `<defs><marker id="zka" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="6" markerHeight="6" orient="auto"><path d="M0 0L10 5L0 10z" fill="#7a4fd6"/></marker></defs>` + svg;
      svg += `<text x="410" y="195" text-anchor="middle" font-size="11" fill="#8a96a3">${herd ? 'every waiting client watches the leader node' : 'each client watches only the node just before it'}</text>`;
      b.querySelector('svg').innerHTML = svg;
      if (last) { $('k-w').textContent = last.w; $('k-r').textContent = last.r; $('k-l').textContent = last.l; $('kk-w').classList.toggle('hot', last.w > 2); }
      else { $('k-w').textContent = '0'; $('k-r').textContent = '0'; $('k-l').textContent = leader ? 'n_' + String(leader.seq).padStart(3, '0') : '-'; }
      $('o-n').textContent = ': ' + nodes.length;
    }
    $('kill').addEventListener('click', () => {
      const alive = nodes.filter(x => x.alive); if (alive.length < 2) return;
      const herd = $('m').value === 'herd', waiting = alive.length - 1; alive[0].alive = false;
      const nl = nodes.filter(x => x.alive)[0];
      last = { w: herd ? waiting : 1, r: herd ? waiting * 2 : 1, l: 'n_' + String(nl.seq).padStart(3, '0') };
      $('msg').textContent = herd
        ? 'The leader\'s session expired and its ephemeral node vanished. All ' + waiting + ' waiting clients were notified at once and all hit the ensemble to re-check: a thundering herd that grows with the cluster.'
        : 'Only the next node in line was notified. It checks that it now has the lowest number and becomes leader. Everyone else keeps sleeping. Cost per change: one notification.';
      draw();
    });
    $('reset').addEventListener('click', reset); b.querySelectorAll('select, input').forEach(e => e.addEventListener('input', reset));
    reset();
  });

  SD.register('zk-flow', box => SD.stepper(box, {
    title: 'Sessions, ephemeral nodes and watches', h: 380, w: 880,
    nodes: [
      { id: 'c1', label: 'Scheduler A', sub: 'leader', kind: 'client', x: 90, y: 90, w: 140 },
      { id: 'c2', label: 'Scheduler B', sub: 'standby', kind: 'client', x: 90, y: 290, w: 140 },
      { id: 'f', label: 'Follower', sub: 'serves reads', kind: 'svc', x: 380, y: 190, w: 140, badge: 'above' },
      { id: 'l', label: 'Leader', sub: 'orders writes (ZAB)', kind: 'svc', x: 640, y: 90, w: 170, badge: 'above' },
      { id: 'f2', label: 'Follower', kind: 'svc', x: 640, y: 290, w: 130 }
    ],
    edges: [['c1', 'f'], ['c2', 'f'], ['f', 'l'], ['l', 'f2']],
    scenarios: [
      { name: 'Elect and fail over', intro: 'The leader is whoever holds the lowest ephemeral sequential node.', steps: [
        { from: 'c1', to: 'f', msg: 'create /election/n_ (ephemeral, sequential)', text: 'Each client has a session with the ensemble, kept alive by heartbeats.' },
        { from: 'f', to: 'l', msg: 'forward write', text: 'Followers forward writes to the leader, which gives each a zxid (a global order) and commits after a majority acknowledge.' },
        { from: 'l', to: 'f2', msg: 'propose + commit zxid 0x5001', text: 'A write is durable once a quorum has logged it.' },
        { from: 'f', to: 'c1', msg: 'created n_0000001 → you are lowest', res: true, text: 'Scheduler A becomes leader.' },
        { from: 'c2', to: 'f', msg: 'create n_0000002, exists(n_0000001, watch)', text: 'Scheduler B watches only its predecessor.' },
        { at: 'c1', msg: 'GC pause 40 s, heartbeats stop', bad: true, state: { c1: 'paused' }, text: 'After the session timeout, the ensemble expires the session and deletes its ephemeral nodes.' },
        { from: 'f', to: 'c2', msg: 'watch fired: n_0000001 deleted', text: 'Watches are one-time notifications; B must re-read state and re-register any watch it still needs.' },
        { at: 'c2', msg: 'getChildren → I am lowest → leader', state: { c2: 'leader' }, res: true, text: 'B takes over. When A wakes up it learns its session expired and must stop acting as leader (and fencing tokens protect resources in the gap).' }
      ] }
    ]
  }));

  /* ================= User presence ================= */
  SD.register('up-heartbeat', box => {
    const fig = SD.frame(box, 'Heartbeats: fast detection costs writes and flapping', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Heartbeat every<output id="o-h"></output></span><input type="range" id="h" min="5" max="120" step="5" value="30"></label>
      <label><span>Mark offline after missing<output id="o-k"></output></span><input type="range" id="k" min="1" max="4" value="2"></label>
      <label><span>Online users<output id="o-u"></output></span><input type="range" id="u" min="1" max="200" value="50"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 110" role="img" aria-label="Heartbeat timeline"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-w">0</b><span>presence writes per second</span></div><div class="kpi" id="kk-d"><b id="k-d">0</b><span>time to show "offline" after a crash</span></div><div class="kpi" id="kk-f"><b id="k-f">0</b><span>false "offline" from a 20 s network blip</span></div></div>
      <p class="note">Clients on a live connection send a small heartbeat; the presence store keeps a key with a TTL. A clean logout is instant; a crash or lost network is only noticed when heartbeats stop. Short timeouts make status flicker on flaky mobile networks.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const H = +$('h').value, K = +$('k').value, U = +$('u').value * 1e6, T = H * K;
      let svg = '', X = s => 20 + s / 300 * 780;
      for (let s = 0; s <= 150; s += H) svg += `<rect x="${X(s) - 2}" y="25" width="4" height="30" fill="#0f8b8d"/>`;
      svg += `<line x1="${X(150)}" y1="15" x2="${X(150)}" y2="70" stroke="#e8251a" stroke-width="2"/><text x="${X(150)}" y="12" text-anchor="middle" font-size="11" fill="#e8251a">app crashes</text>`;
      const lastBeat = Math.floor(150 / H) * H, off = lastBeat + T;
      svg += `<rect x="${X(150)}" y="35" width="${Math.max(2, X(Math.min(300, off)) - X(150))}" height="10" fill="#e8251a" opacity="0.35"/>`;
      svg += `<line x1="${X(Math.min(300, off))}" y1="20" x2="${X(Math.min(300, off))}" y2="70" stroke="#7a4fd6" stroke-width="2"/><text x="${Math.min(790, X(Math.min(300, off)))}" y="85" text-anchor="${off > 260 ? 'end' : 'middle'}" font-size="11" fill="#7a4fd6">shown offline</text>`;
      svg += `<text x="20" y="104" font-size="11" fill="#8a96a3">0 s</text><text x="800" y="104" text-anchor="end" font-size="11" fill="#8a96a3">300 s</text>`;
      b.querySelector('svg').innerHTML = svg;
      $('k-w').textContent = SD.fmt(Math.round(U / H)); $('k-d').textContent = Math.round(off - 150) + ' s';
      $('kk-d').classList.toggle('hot', off - 150 > 90);
      const flap = T <= 20; $('k-f').textContent = flap ? 'yes' : 'no'; $('kk-f').classList.toggle('hot', flap);
      $('o-h').textContent = ': ' + H + ' s'; $('o-k').textContent = ': ' + K + ' beat' + (K > 1 ? 's' : ''); $('o-u').textContent = ': ' + U / 1e6 + 'M';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('up-flow', box => SD.stepper(box, {
    title: 'Going online, being seen, dropping off', h: 380, w: 880,
    nodes: [
      { id: 'a', label: 'Asha\'s app', kind: 'client', x: 80, y: 190, w: 130 },
      { id: 'gw', label: 'Connection gateway', sub: 'WebSocket', kind: 'edge', x: 290, y: 190, w: 170 },
      { id: 'ps', label: 'Presence service', kind: 'svc', x: 520, y: 80, w: 160, badge: 'above' },
      { id: 'kv', label: 'Presence store', sub: 'key + TTL', kind: 'cache', x: 760, y: 80, w: 150 },
      { id: 'pub', label: 'Pub/sub', sub: 'channel per user', kind: 'queue', x: 520, y: 300, w: 160 },
      { id: 'f', label: 'Friends online', sub: '40 of 300', kind: 'client', x: 760, y: 300, w: 150 }
    ],
    edges: [['a', 'gw'], ['gw', 'ps'], ['ps', 'kv'], ['ps', 'pub'], ['pub', 'gw'], ['gw', 'f']],
    scenarios: [
      { name: 'Online', intro: 'Only people looking at Asha need to know.', steps: [
        { from: 'a', to: 'gw', msg: 'connect, auth', text: 'The persistent connection is the strongest signal that a user is online.' },
        { from: 'gw', to: 'ps', msg: 'online(asha, gw-7)', text: 'The gateway reports the connection; several devices count as one user online.' },
        { from: 'ps', to: 'kv', msg: 'SET presence:asha online EX 60', text: 'A TTL makes the key disappear by itself if heartbeats stop.' },
        { from: 'ps', to: 'pub', msg: 'publish presence:asha → online', text: 'Only subscribers get this: clients subscribe to presence of contacts visible on screen (chat list, open chat), not all 300 friends.' },
        { from: 'pub', to: 'gw', msg: 'to gateways with subscribers', text: 'Gateways fan out to their local connections.' },
        { from: 'gw', to: 'f', msg: 'Asha is online', res: true, text: 'Fan-out is proportional to watchers, not friends.' }
      ] },
      { name: 'Drop off', intro: 'Avoid flicker when the network blips.', steps: [
        { at: 'a', msg: 'train enters tunnel', bad: true, text: 'The connection drops without a goodbye.' },
        { at: 'gw', msg: 'socket closed → wait 30 s grace', text: 'The gateway waits before reporting offline, since mobile clients often reconnect within seconds.' },
        { from: 'a', to: 'gw', msg: 'reconnect after 12 s', text: 'Reconnected within grace: nothing is published.' },
        { at: 'kv', msg: 'if no reconnect: TTL expires → offline, last_seen 18:42', res: true, text: 'Last seen is written once when the user goes offline, not on every heartbeat.' }
      ] }
    ]
  }));

  /* ================= Email service ================= */
  SD.register('mail-retry', box => {
    const fig = SD.frame(box, 'Delivering to a server that is down', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Recipient server down for<output id="o-d"></output></span><input type="range" id="d" min="0" max="12" value="5"></label>
      <label><span>Retry schedule</span><select id="m"><option value="exp">Exponential backoff, give up after 5 days</option><option value="fix">Every 5 minutes, give up after 1 day</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="Attempts"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-a">0</b><span>delivery attempts</span></div><div class="kpi" id="kk-r"><b id="k-r">0</b><span>result</span></div><div class="kpi"><b id="k-l">0</b><span>delay after the server came back</span></div></div>
      <p class="note">SMTP treats 4xx replies and timeouts as temporary: the sender keeps the message queued and retries. Backoff avoids hammering a struggling server and still delivers soon after it returns; after the give-up time the sender returns a bounce to the author.</p>`;
    const $ = id => b.querySelector('#' + id), downs = [0, 0.1, 0.5, 1, 3, 6, 12, 24, 48, 72, 96, 130, 160];
    function draw() {
      const D = downs[+$('d').value], exp = $('m').value === 'exp', limit = exp ? 120 : 24;
      const times = []; let t = 0, i = 0;
      while (t <= limit) { times.push(t); t = exp ? Math.min(t + Math.min(4, 0.25 * 2 ** i), t + 4) : t + 1 / 12; i++; if (times.length > 400) break; }
      const ok = times.find(x => x >= D);
      const X = h => 20 + Math.log10(1 + h * 60) / Math.log10(1 + 170 * 60) * 780;
      let svg = `<rect x="20" y="30" width="${Math.max(0, X(D) - 20)}" height="24" fill="#e8251a" opacity="0.25"/>`;
      times.forEach(x => { const good = ok !== undefined && x === ok; if (ok !== undefined && x > ok) return; svg += `<line x1="${X(x)}" y1="${good ? 22 : 30}" x2="${X(x)}" y2="${good ? 62 : 54}" stroke="${good ? '#0f8b8d' : '#7a4fd6'}" stroke-width="${good ? 3 : 1}"/>`; });
      [[1 / 60, '1 min'], [1, '1 h'], [24, '1 day'], [120, '5 days']].forEach(([h, l]) => svg += `<text x="${X(h)}" y="80" text-anchor="middle" font-size="10" fill="#8a96a3">${l}</text>`);
      svg += `<text x="22" y="16" font-size="11" fill="#e8251a">${D ? 'server down' : ''}</text>`;
      b.querySelector('svg').innerHTML = svg;
      const n = ok !== undefined ? times.indexOf(ok) + 1 : times.length;
      $('k-a').textContent = SD.fmt(n); $('k-r').textContent = ok !== undefined ? 'delivered' : 'bounced';
      $('kk-r').classList.toggle('hot', ok === undefined);
      const lag = ok !== undefined ? (ok - D) * 60 : null; $('k-l').textContent = lag === null ? '-' : lag < 1 ? 'under 1 min' : lag < 90 ? Math.round(lag) + ' min' : (lag / 60).toFixed(1) + ' h';
      $('o-d').textContent = ': ' + (D === 0 ? 'not down' : D < 1 ? Math.round(D * 60) + ' min' : D < 48 ? D + ' h' : Math.round(D / 24) + ' days');
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('mail-flow', box => SD.stepper(box, {
    title: 'An email arrives, is checked, stored and shown', h: 400, w: 880,
    nodes: [
      { id: 's', label: 'Sender\'s mail server', kind: 'client', x: 100, y: 80, w: 180 },
      { id: 'dns', label: 'DNS', sub: 'MX, SPF, DKIM keys', kind: 'edge', x: 100, y: 300, w: 160 },
      { id: 'mx', label: 'Inbound MX', sub: 'SMTP servers', kind: 'svc', x: 360, y: 80, w: 150, badge: 'above' },
      { id: 'sp', label: 'Spam and malware filter', kind: 'svc', x: 360, y: 300, w: 200, badge: 'below' },
      { id: 'st', label: 'Mailbox store', sub: 'messages + index', kind: 'db', x: 640, y: 190, w: 160 },
      { id: 'c', label: 'Recipient app', sub: 'push + sync', kind: 'client', x: 820, y: 80, w: 140 }
    ],
    edges: [['s', 'dns'], ['s', 'mx'], ['mx', 'dns'], ['mx', 'sp'], ['sp', 'st'], ['st', 'c']],
    scenarios: [
      { name: 'Inbound mail', intro: 'Accept, authenticate, filter, store, notify.', steps: [
        { from: 's', to: 'dns', msg: 'MX for example.com?', text: 'The sender finds our inbound servers through MX records.' },
        { from: 's', to: 'mx', msg: 'SMTP over TLS: MAIL FROM, RCPT TO, DATA', text: 'Unknown recipients are rejected during the conversation, which avoids sending bounces to forged addresses.' },
        { from: 'mx', to: 'dns', msg: 'check SPF, DKIM signature, DMARC policy', text: 'Is the sending IP allowed for that domain? Is the signature valid? What does the domain owner want done on failure?' },
        { from: 'mx', to: 'sp', msg: 'message + auth results + sender reputation', text: 'The mail is accepted to a durable queue first (250 OK only after it is safely written).' },
        { at: 'sp', msg: 'score 0.4 → inbox (not spam)', text: 'Classifiers use content, links, attachments, authentication, sender reputation and user feedback.' },
        { from: 'sp', to: 'st', msg: 'store body once, add to mailbox, index for search', text: 'Messages are stored once per recipient mailbox (or deduplicated by content), with labels and a search index.' },
        { from: 'st', to: 'c', msg: 'push notification + sync delta', res: true, text: 'Clients sync changes since their last sync token; push wakes them.' }
      ] },
      { name: 'Spoofed', intro: 'Authentication stops impersonation.', steps: [
        { from: 's', to: 'mx', msg: 'From: ceo@ourbank.com (sent from unknown IP)', text: 'A phishing attempt.' },
        { from: 'mx', to: 'dns', msg: 'SPF fail, no DKIM, DMARC p=reject', bad: true, text: 'The bank publishes a strict DMARC policy.' },
        { at: 'mx', msg: 'reject during SMTP (550)', res: true, text: 'The message is never accepted, so no bounce is generated.' }
      ] }
    ]
  }));

  /* ================= Q&A site ================= */
  SD.register('qa-rank', box => {
    const fig = SD.frame(box, 'Ranking answers by votes', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Sort by</span><select id="m"><option value="score">Upvotes minus downvotes</option><option value="ratio">Share of upvotes</option><option value="wilson">Confidence in share of upvotes</option></select></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Answer</th><th>Up</th><th>Down</th><th>Sort value</th><th></th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const A = [{ n: 'A: long, popular, a bit outdated', u: 600, d: 400 }, { n: 'B: newer, correct', u: 90, d: 3 }, { n: 'C: one lucky vote', u: 1, d: 0 }, { n: 'D: brand new', u: 0, d: 0 }, { n: 'E: solid', u: 40, d: 5 }];
    const wil = (u, d) => { const n = u + d; if (!n) return 0; const z = 1.96, p = u / n; return (p + z * z / (2 * n) - z * Math.sqrt((p * (1 - p) + z * z / (4 * n)) / n)) / (1 + z * z / n); };
    function render() {
      const m = $('m').value, val = a => m === 'score' ? a.u - a.d : m === 'ratio' ? (a.u + a.d ? a.u / (a.u + a.d) : 0) : wil(a.u, a.d);
      const rows = A.slice().sort((x, y) => val(y) - val(x));
      $('tb').innerHTML = rows.map((a, i) => `<tr><td>${i + 1}. ${a.n}</td><td>${a.u}</td><td>${a.d}</td><td>${m === 'score' ? val(a) : val(a).toFixed(3)}</td><td><button class="vbtn" data-i="${A.indexOf(a)}" data-v="u">▲</button> <button class="vbtn" data-i="${A.indexOf(a)}" data-v="d">▼</button></td></tr>`).join('');
      $('msg').textContent = m === 'score' ? 'Raw score favours old, heavily viewed answers: A wins despite 40% downvotes.' : m === 'ratio' ? 'Pure ratio lets one lucky vote (C) beat 90 to 3.' : 'The lower bound of a confidence interval for the upvote share rewards answers that are both liked and well tested. Try voting.';
    }
    b.addEventListener('click', e => { const t = e.target.closest('button[data-i]'); if (!t) return; const a = A[+t.dataset.i]; if (t.dataset.v === 'u') a.u++; else a.d++; render(); });
    b.addEventListener('input', render); render();
  });

  SD.register('qa-flow', box => SD.stepper(box, {
    title: 'Asking, answering and voting', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Q&A service', kind: 'svc', x: 280, y: 190, w: 140, badge: 'above' },
      { id: 'db', label: 'Posts DB', sub: 'questions, answers', kind: 'db', x: 520, y: 70, w: 160 },
      { id: 'se', label: 'Search', sub: 'duplicates, browse', kind: 'svc', x: 520, y: 190, w: 150 },
      { id: 'q', label: 'Event stream', kind: 'queue', x: 520, y: 310, w: 150 },
      { id: 'w', label: 'Workers', sub: 'votes, reputation, notify', kind: 'svc', x: 770, y: 250, w: 170, badge: 'below' }
    ],
    edges: [['u', 'api'], ['api', 'db'], ['api', 'se'], ['api', 'q'], ['q', 'w'], ['w', 'db']],
    scenarios: [
      { name: 'Ask', intro: 'Find duplicates before they are posted.', steps: [
        { from: 'u', to: 'api', msg: 'title typed: "python list sort descending"', text: 'As the user types the title, the site suggests similar questions.' },
        { from: 'api', to: 'se', msg: 'similar questions (text + embeddings)', text: 'Many questions are answered already; showing them saves everyone time.' },
        { from: 'u', to: 'api', msg: 'POST question, tags [python, sorting]', text: 'Rate limits and reputation rules apply to new accounts.' },
        { from: 'api', to: 'db', msg: 'insert question #9912', text: 'The post is the source of truth.' },
        { from: 'api', to: 'q', msg: 'question.created', text: 'Search indexing, tag feeds and notifications happen asynchronously.' },
        { from: 'q', to: 'w', msg: 'index, notify tag followers', res: true, text: 'Followers of the tags see it in their feeds within seconds.' }
      ] },
      { name: 'Vote', intro: 'Votes are frequent; counters are derived.', steps: [
        { from: 'u', to: 'api', msg: 'upvote answer #44', text: 'One vote per user per post; changing a vote replaces it.' },
        { from: 'api', to: 'db', msg: 'upsert vote (user, post) → +1', text: 'The vote row is the source of truth and makes the operation idempotent.' },
        { from: 'api', to: 'q', msg: 'vote.changed', text: 'Score, reputation and ranking update from events.' },
        { from: 'w', to: 'db', msg: 'answer score +1, author reputation +10', res: true, text: 'Counters are updated in batches; a periodic job can recompute them from vote rows to fix drift.' }
      ] }
    ]
  }));
}
