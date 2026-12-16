/* Visuals for Module 1: Foundations and interview method. */
{
  const human = ns => {
    const s = ns; // 1 ns becomes 1 s
    if (s < 60) return Math.round(s) + ' s';
    if (s < 3600) return Math.round(s / 60) + ' min';
    if (s < 86400) return Math.round(s / 3600) + ' hours';
    if (s < 86400 * 365) return Math.round(s / 86400) + ' days';
    return (s / 86400 / 365).toFixed(1) + ' years';
  };
  const real = ns => ns < 1e3 ? ns + ' ns' : ns < 1e6 ? +(ns / 1e3).toFixed(1) + ' µs' : +(ns / 1e6).toFixed(1) + ' ms';

  /* ---------- Estimation ---------- */
  SD.register('latency-ladder', box => {
    const fig = SD.frame(box, 'Latency ladder', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const rows = [
      ['L1 cache reference', 1, ''], ['Main memory reference', 100, ''], ['Compress 1 KB (fast codec)', 2000, ''],
      ['Read 1 MB sequentially from memory', 3000, ''], ['Random read from local NVMe SSD', 16000, 'disk'],
      ['Read 1 MB sequentially from SSD', 50000, 'disk'], ['Round trip inside one data centre', 500000, 'net'],
      ['Read 1 MB sequentially from spinning disk', 1000000, 'disk'], ['Spinning disk seek', 5000000, 'disk'],
      ['Round trip between continents', 150000000, 'far']
    ];
    b.innerHTML = `<div class="inrow"><label class="chk"><input type="checkbox" id="hs" style="width:20px;height:20px;accent-color:var(--red)"> Human scale: pretend 1 ns is 1 second</label></div><div class="ladder"></div>
      <div class="legend"><span><i style="background:var(--ink)"></i>CPU and memory</span><span><i style="background:var(--k-queue)"></i>Disk</span><span><i style="background:var(--blue)"></i>Network, same region</span><span><i style="background:var(--red)"></i>Network, far away</span><span>Bars use a log scale: each extra eighth of the width is about 10 times slower.</span></div>`;
    const lad = b.querySelector('.ladder'), max = Math.log10(150000000);
    function draw() {
      const hs = b.querySelector('#hs').checked;
      lad.innerHTML = rows.map(([l, ns, c]) => `<div class="r ${c}"><span>${l}</span><div class="b"><i style="width:${Math.max(2, Math.log10(ns) / max * 100)}%"></i></div><span class="v">${hs ? human(ns) : '~' + real(ns)}</span></div>`).join('');
    }
    b.addEventListener('change', draw); draw();
  });

  SD.register('est-calc', box => {
    const fig = SD.frame(box, 'Estimation calculator', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const f = [['dau', 'Daily active users', 10e6], ['wpu', 'Writes per user per day', 2], ['rpw', 'Reads per write', 50], ['obj', 'Bytes per write (stored)', 300000], ['ret', 'Years kept', 5], ['pk', 'Peak to average', 3], ['cap', 'Requests per second one server handles', 2000]];
    b.innerHTML = `<div class="vgrid">${f.map(([id, l, v]) => `<label>${l}<input id="${id}" type="number" min="0" value="${v}"></label>`).join('')}</div>
      <div class="kpis"><div class="kpi"><b id="o-w"></b><span>writes per second, peak</span></div><div class="kpi hot"><b id="o-r"></b><span>reads per second, peak</span></div><div class="kpi"><b id="o-sy"></b><span>new storage per year</span></div><div class="kpi"><b id="o-st"></b><span>total, with 3 replicas</span></div><div class="kpi"><b id="o-bw"></b><span>read bandwidth, peak</span></div><div class="kpi"><b id="o-sv"></b><span>app servers at peak (+30% headroom)</span></div></div>
      <div class="work" id="work"></div>`;
    const $ = id => b.querySelector('#' + id);
    function calc() {
      const v = Object.fromEntries(f.map(([id]) => [id, Math.max(0, +$(id).value || 0)]));
      const wd = v.dau * v.wpu, w = wd / 86400, r = w * v.rpw, sy = wd * 365 * v.obj, st = sy * v.ret * 3, bw = r * v.pk * v.obj;
      const sv = Math.ceil((w + r) * v.pk / Math.max(1, v.cap) * 1.3);
      $('o-w').textContent = SD.fmt(w * v.pk); $('o-r').textContent = SD.fmt(r * v.pk);
      $('o-sy').textContent = SD.bytes(sy); $('o-st').textContent = SD.bytes(st);
      $('o-bw').textContent = SD.bytes(bw) + '/s'; $('o-sv').textContent = sv;
      $('work').textContent =
        `writes/day = ${SD.fmt(v.dau)} users × ${v.wpu} = ${SD.fmt(wd)}\n` +
        `write QPS  = ${SD.fmt(wd)} / 86,400 ≈ ${SD.fmt(w)} avg → ×${v.pk} ≈ ${SD.fmt(w * v.pk)} peak\n` +
        `read QPS   = ${SD.fmt(w)} × ${v.rpw} ≈ ${SD.fmt(r)} avg → ≈ ${SD.fmt(r * v.pk)} peak\n` +
        `storage/yr = ${SD.fmt(wd)} × 365 × ${SD.bytes(v.obj)} ≈ ${SD.bytes(sy)}\n` +
        `total      = ${SD.bytes(sy)} × ${v.ret} years × 3 replicas ≈ ${SD.bytes(st)}\n` +
        `bandwidth  = ${SD.fmt(r * v.pk)} reads/s × ${SD.bytes(v.obj)} ≈ ${SD.bytes(bw)}/s (before CDN offload)\n` +
        `servers    = ${SD.fmt((w + r) * v.pk)} req/s / ${SD.fmt(v.cap)} per server × 1.3 ≈ ${sv}`;
    }
    b.addEventListener('input', calc); calc();
  });

  SD.register('est-funnel', box => SD.stepper(box, {
    title: 'Worked estimate: a photo-sharing app', h: 330,
    nodes: [
      { id: 'u', label: 'Users', sub: 'daily active', kind: 'client', x: 85, y: 90, w: 120 },
      { id: 'a', label: 'Uploads', sub: 'per day', kind: 'svc', x: 260, y: 90, w: 120 },
      { id: 'q', label: 'Write QPS', kind: 'svc', x: 435, y: 90, w: 120 },
      { id: 'r', label: 'Read QPS', kind: 'svc', x: 620, y: 90, w: 130 },
      { id: 's', label: 'Storage', sub: '5 years', kind: 'db', x: 260, y: 250, w: 130, h: 60 },
      { id: 'n', label: 'Bandwidth', sub: 'egress', kind: 'edge', x: 620, y: 250, w: 130 }
    ],
    edges: [['u', 'a'], ['a', 'q'], ['q', 'r'], ['a', 's'], ['r', 'n']],
    scenarios: [{ name: 'Walk through', intro: 'State each assumption, round hard, and say what each number means for the design.', steps: [
      { at: 'u', msg: '10M DAU', state: { u: '10M users/day' }, text: 'Assume 10 million daily active users. Say it out loud and ask if that is the right scale.' },
      { from: 'u', to: 'a', msg: '× 0.2 uploads', state: { a: '2M photos/day' }, text: 'One in five users uploads one photo a day: 2 million uploads a day.' },
      { from: 'a', to: 'q', msg: '÷ 10⁵ s', state: { q: '≈ 20/s avg\n≈ 60/s peak' }, text: 'A day is about 100,000 seconds (86,400 rounded up). 2M / 10⁵ ≈ 20 writes per second, about 60 at a 3x peak. Tiny: one database primary copes.' },
      { from: 'q', to: 'r', msg: '× 100 reads', state: { r: '≈ 2K/s avg\n≈ 6K/s peak' }, text: 'Each photo is viewed about 100 times: 2,000 reads per second, 6,000 at peak. Read-heavy, so caching and a CDN matter more than write throughput.' },
      { from: 'a', to: 's', msg: '× 2 MB × 365 × 5', state: { s: '2M × 2 MB ≈ 4 TB/day\n≈ 7 PB in 5 years' }, hot: ['s'], text: '2 million × 2 MB = 4 TB a day, about 1.5 PB a year and 7 PB over five years. That rules out a database for the images: they go to object storage, with only metadata in the database.' },
      { from: 'r', to: 'n', msg: '× 2 MB (thumbs 200 KB)', state: { n: '6K × 200 KB ≈ 1.2 GB/s' }, hot: ['n'], text: 'Most views load a 200 KB resized copy: 6,000 × 200 KB ≈ 1.2 GB/s at peak. That is the case for a CDN serving the images from the edge.' }
    ] }]
  }));

  /* ---------- Interview method ---------- */
  const PH = [
    ['Clarify', 5, ['Who are the users and what are the 3 to 5 core features?', 'Scale: daily users, reads vs writes, data size', 'Latency, availability and consistency needs', 'Say what is out of scope']],
    ['Estimate', 5, ['QPS: average and peak', 'Storage over the retention period', 'Bandwidth, if media is involved', 'Say what each number implies']],
    ['API and data', 5, ['3 to 6 endpoints with request and response', 'Core entities and keys', 'Pick the store from the access pattern']],
    ['High-level design', 10, ['Draw the boxes for the main write path', 'Then the main read path', 'Walk one request end to end', 'Check it against the requirements']],
    ['Deep dives', 15, ['Pick the 2 hardest parts, or follow the interviewer', 'Compare 2 options with trade-offs', 'Cover a failure path in each']],
    ['Wrap up', 5, ['Bottlenecks at 10x and 100x', 'Monitoring and alerts', 'Summarise the trade-offs you made']]
  ];
  SD.register('interview-flow', box => SD.stepper(box, {
    title: 'The 45-minute shape of a system design round', h: 260,
    nodes: PH.map(([n, m], k) => ({ id: 'p' + k, label: ['Clarify', 'Estimate', 'API, data', 'Design', 'Deep dives', 'Wrap up'][k], sub: m + ' min', kind: k === 4 ? 'cache' : k === 3 ? 'db' : 'svc', x: 70 + k * 136, y: 110, w: 124, h: 58 })),
    edges: PH.slice(1).map((_, k) => ['p' + k, 'p' + (k + 1)]),
    scenarios: [
      { name: 'Strong round', intro: 'Each phase hands the next one something concrete.', steps: [
        { at: 'p0', msg: 'requirements list', state: { p0: 'scope agreed' }, text: 'Clarify: you write a short list of functional and non-functional requirements on the board and the interviewer agrees.' },
        { from: 'p0', to: 'p1', msg: 'scale numbers', state: { p1: 'read-heavy, 7 PB' }, text: 'Estimate: you turn the scale into QPS and storage, and say what they imply ("read-heavy, so cache and CDN").' },
        { from: 'p1', to: 'p2', msg: 'access patterns', state: { p2: 'key lookups → KV' }, text: 'API and data: the endpoints show the access patterns, which pick the database.' },
        { from: 'p2', to: 'p3', msg: 'components', state: { p3: 'write + read path' }, text: 'High-level design: a simple diagram that satisfies every requirement, walked through one request at a time.' },
        { from: 'p3', to: 'p4', msg: 'hard parts', state: { p4: '2 deep dives' }, hot: ['p4'], text: 'Deep dives: the most time goes here, on the parts that are hard for this specific problem. This is where seniority shows.' },
        { from: 'p4', to: 'p5', msg: 'trade-offs', state: { p5: '10x plan' }, text: 'Wrap up: what breaks at 10x, how you would monitor it, and the trade-offs you made.' }
      ] },
      { name: 'Weak round', intro: 'The common way to fail: no scope, a premature deep dive, and no time left.', steps: [
        { at: 'p0', msg: 'skipped', bad: true, state: { p0: '1 min' }, text: 'Clarify is skipped. The candidate starts drawing at minute one.' },
        { at: 'p3', msg: '20 boxes', bad: true, state: { p3: 'Kafka, K8s, …' }, text: 'The diagram fills with technologies (Kafka, Kubernetes, three databases) with no reason given for any of them.' },
        { at: 'p4', msg: 'hash function, 20 min', bad: true, state: { p4: 'wrong deep dive' }, hot: ['p4'], text: 'The candidate spends 20 minutes on a detail the interviewer did not care about.' },
        { at: 'p5', msg: 'out of time', bad: true, state: { p5: 'no summary' }, text: 'Time runs out before the read path, failures or scaling were discussed. The interviewer has no evidence of senior judgement.' }
      ] }
    ]
  }));

  SD.register('interview-timer', box => {
    const fig = SD.frame(box, 'Practice pacer', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Practice problem<select id="pb"><option>Design a URL shortener</option><option>Design a rate limiter</option><option>Design a news feed</option><option>Design a chat app</option><option>Design a ride-hailing app</option><option>Design a video streaming service</option></select></label><label>Round length<select id="len"><option value="45" selected>45 minutes</option><option value="60">60 minutes</option></select></label><label>Speed<select id="sp"><option value="1">Real time</option><option value="60">Demo: 1 minute per second</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Start</button><button class="vbtn" id="skip">Next phase</button><button class="vbtn" id="rs">Reset</button></div>
      <div class="clock" id="clk">0:00</div><div class="phases"></div><b id="ph"></b><ul class="feed" id="pr"></ul>`;
    const $ = id => b.querySelector('#' + id);
    let t = 0, timer = null, off = 0;
    const plan = () => { const k = +$('len').value / 45; return PH.map(([n, m, q]) => [n, m * k, q]); };
    function phaseAt(sec) { let acc = 0; const p = plan(); for (let k = 0; k < p.length; k++) { acc += p[k][1] * 60; if (sec < acc) return k; } return p.length - 1; }
    function start(k) { let acc = 0; const p = plan(); for (let j = 0; j < k; j++) acc += p[j][1] * 60; return acc; }
    function draw() {
      const p = plan(), k = phaseAt(t), total = +$('len').value * 60;
      $('clk').textContent = `${Math.floor(t / 60)}:${String(Math.floor(t % 60)).padStart(2, '0')} / ${total / 60}:00`;
      b.querySelector('.phases').innerHTML = p.map(([n, m], j) => `<div class="${j === k ? 'on' : j < k ? 'past' : ''}" style="flex:${m}" title="${n}">${n}</div>`).join('');
      $('ph').textContent = `Now: ${p[k][0]} (until ${Math.round(start(k + 1) / 60)}:00) · ${$('pb').value}`;
      $('pr').innerHTML = p[k][2].map(q => `<li>${q}</li>`).join('');
      if (t >= total) stop();
    }
    function stop() { clearInterval(timer); timer = null; $('go').textContent = 'Start'; }
    $('go').onclick = () => {
      if (timer) { stop(); return; }
      $('go').textContent = 'Pause';
      timer = setInterval(() => { t += +$('sp').value / 4; draw(); }, 250);
    };
    $('skip').onclick = () => { t = Math.min(+$('len').value * 60, start(phaseAt(t) + 1)); draw(); };
    $('rs').onclick = () => { stop(); t = 0; draw(); };
    b.addEventListener('change', draw);
    const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } });
    mo.observe(document.body, { childList: true, subtree: true });
    draw();
  });

  /* ---------- Client-server vs peer-to-peer ---------- */
  const peers = [
    { id: 's', label: 'Server', sub: 'has the file', kind: 'db', x: 410, y: 60, w: 140, h: 58, badge: 'above' },
    { id: 'a', label: 'Peer A', kind: 'client', x: 110, y: 250, w: 110 },
    { id: 'b', label: 'Peer B', kind: 'client', x: 310, y: 250, w: 110 },
    { id: 'c', label: 'Peer C', kind: 'client', x: 510, y: 250, w: 110 },
    { id: 'd', label: 'Peer D', kind: 'client', x: 710, y: 250, w: 110 }
  ];
  SD.register('p2p-distribution', box => SD.stepper(box, {
    title: 'Sending one file to four machines', h: 330, nodes: peers,
    edges: [['s', 'a'], ['s', 'b'], ['s', 'c'], ['s', 'd'], ['a', 'b'], ['b', 'c'], ['c', 'd']],
    scenarios: [
      { name: 'Client-server', intro: 'The server sends the whole file to each client. Its upload link does all the work.', steps: [
        { from: 's', to: 'a', msg: 'whole file', state: { a: '✓ file' }, text: 'The server uploads the full file to A.' },
        { from: 's', to: 'b', msg: 'whole file', state: { b: '✓ file' }, text: 'Then to B. The server\'s upload bandwidth is shared by every client.' },
        { from: 's', to: 'c', msg: 'whole file', state: { c: '✓ file' }, text: 'Then C.' },
        { from: 's', to: 'd', msg: 'whole file', state: { d: '✓ file', s: 'sent 4 × file' }, hot: ['s'], text: 'Then D. The server sent the file 4 times. With a million clients it would send it a million times: time grows in line with the number of clients.' }
      ] },
      { name: 'Peer-to-peer', intro: 'The file is split into chunks. The server seeds different chunks to different peers, and peers trade with each other.', steps: [
        { from: 's', to: 'a', msg: 'chunk 1', state: { a: 'has 1' }, text: 'The server sends chunk 1 to A.' },
        { from: 's', to: 'b', msg: 'chunk 2', state: { b: 'has 2' }, text: 'And chunk 2 to B.' },
        { from: 'a', to: 'b', msg: 'chunk 1', state: { b: 'has 1, 2 ✓' }, text: 'A uploads chunk 1 to B. Peers now add their own upload bandwidth.' },
        { from: 'b', to: 'c', msg: 'chunks 1, 2', state: { c: 'has 1, 2 ✓' }, text: 'B passes both chunks on to C.' },
        { from: 'c', to: 'd', msg: 'chunks 1, 2', state: { d: 'has 1, 2 ✓' }, text: 'C passes them to D.' },
        { from: 'b', to: 'a', msg: 'chunk 2', state: { a: 'has 1, 2 ✓', s: 'sent 1 × file' }, hot: ['s'], text: 'B gives chunk 2 to A. The server sent the file once in total. More peers means more upload capacity, so the system scales with its users.' }
      ] }
    ]
  }));

  SD.register('p2p-calc', box => {
    const fig = SD.frame(box, 'Distribution time: client-server vs peer-to-peer', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>File size (GB)<input id="F" type="number" value="1" min="0.01" step="0.1"></label><label>Number of peers (N)<input id="N" type="number" value="1000" min="1"></label><label>Server upload (Gbit/s)<input id="us" type="number" value="10" min="0.01"></label><label>Peer upload (Mbit/s)<input id="u" type="number" value="20" min="0"></label><label>Peer download (Mbit/s)<input id="dl" type="number" value="200" min="0.1"></label></div>
      <div class="kpis"><div class="kpi hot"><b id="cs"></b><span>client-server</span></div><div class="kpi"><b id="pp"></b><span>peer-to-peer</span></div></div><div class="work" id="work"></div>`;
    const $ = id => b.querySelector('#' + id);
    const dur = s => s < 120 ? s.toFixed(0) + ' s' : s < 7200 ? (s / 60).toFixed(1) + ' min' : (s / 3600).toFixed(1) + ' h';
    function calc() {
      const F = +$('F').value * 8e9, N = Math.max(1, +$('N').value), us = +$('us').value * 1e9, u = +$('u').value * 1e6, d = +$('dl').value * 1e6;
      const cs = Math.max(N * F / us, F / d), pp = Math.max(F / us, F / d, N * F / (us + N * u));
      $('cs').textContent = dur(cs); $('pp').textContent = dur(pp);
      $('work').textContent = `client-server ≥ max(N·F / server_up, F / download)\n             = max(${dur(N * F / us)}, ${dur(F / d)}) = ${dur(cs)}\npeer-to-peer  ≥ max(F / server_up, F / download, N·F / (server_up + N·peer_up))\n             = max(${dur(F / us)}, ${dur(F / d)}, ${dur(N * F / (us + N * u))}) = ${dur(pp)}`;
    }
    b.addEventListener('input', calc); calc();
  });

  /* ---------- Network protocols ---------- */
  const net = [
    { id: 'b', label: 'Browser', kind: 'client', x: 90, y: 160, w: 120, badge: 'above' },
    { id: 'r', label: 'DNS resolver', sub: 'ISP or 8.8.8.8', kind: 'edge', x: 410, y: 60, w: 150 },
    { id: 's', label: 'Web server', sub: '80 ms away', kind: 'svc', x: 700, y: 200, w: 140 }
  ];
  SD.register('request-life', box => SD.stepper(box, {
    title: 'What happens before the first byte arrives', h: 300, nodes: net,
    edges: [['b', 'r'], ['b', 's']],
    scenarios: [
      { name: 'First visit: HTTPS over TCP', intro: 'Every round trip to a server 80 ms away costs 80 ms. Count them.', steps: [
        { from: 'b', to: 'r', msg: 'A? api.shop.com', text: 'The browser has no cached address, so it asks a DNS resolver.' },
        { from: 'r', to: 'b', msg: '203.0.113.7 (TTL 300)', res: true, state: { b: 'DNS: 1 trip (~20 ms)' }, text: 'The resolver answers (from its cache, or after asking root, TLD and authoritative servers). The answer is cached for its TTL.' },
        { from: 'b', to: 's', msg: 'TCP SYN', text: 'TCP handshake: the browser sends SYN.' },
        { from: 's', to: 'b', msg: 'SYN-ACK', res: true, state: { b: 'DNS + 1 RTT' }, text: 'The server replies SYN-ACK. The browser can send its ACK together with the next message. One round trip.' },
        { from: 'b', to: 's', msg: 'TLS ClientHello', text: 'TLS 1.3: the browser sends its hello with key shares.' },
        { from: 's', to: 'b', msg: 'ServerHello + cert', res: true, state: { b: 'DNS + 2 RTT' }, text: 'The server answers with its certificate and key share. Encryption is set up after one more round trip (TLS 1.2 needed two).' },
        { from: 'b', to: 's', msg: 'GET /products', text: 'Only now does the real request go out.' },
        { from: 's', to: 'b', msg: '200 OK + body', res: true, state: { b: 'DNS + 3 RTT ≈ 260 ms' }, hot: ['b'], text: 'The response arrives after three round trips plus DNS, about 260 ms, before the server did any work. This is why connection reuse and CDNs matter.' }
      ] },
      { name: 'Reused connection', intro: 'With keep-alive (HTTP/1.1) or one multiplexed connection (HTTP/2), later requests skip DNS, TCP and TLS.', steps: [
        { from: 'b', to: 's', msg: 'GET /cart', text: 'The connection from the first visit is still open, so the request goes straight out.' },
        { from: 's', to: 'b', msg: '200 OK', res: true, state: { b: '1 RTT ≈ 80 ms' }, hot: ['b'], text: 'One round trip. This is why services keep connection pools to their databases and to each other.' }
      ] },
      { name: 'HTTP/3 over QUIC', intro: 'QUIC runs over UDP and merges the transport and TLS handshakes.', steps: [
        { from: 'b', to: 's', msg: 'QUIC Initial (+TLS hello)', text: 'The first packet carries both the connection setup and the TLS hello.' },
        { from: 's', to: 'b', msg: 'handshake done', res: true, state: { b: '1 RTT' }, text: 'One round trip sets up an encrypted connection.' },
        { from: 'b', to: 's', msg: 'GET /products', text: 'The request follows. On a repeat visit, 0-RTT resumption can send it in the very first packet.' },
        { from: 's', to: 'b', msg: '200 OK', res: true, state: { b: '2 RTT ≈ 160 ms' }, hot: ['b'], text: 'Two round trips instead of three. QUIC also avoids head-of-line blocking: one lost packet only stalls its own stream.' }
      ] }
    ]
  }));

  /* ---------- Scaling from 0 to 1M ---------- */
  const U = { id: 'u', label: 'Users', kind: 'client', x: 70, y: 180, w: 100 };
  const n = (id, label, kind, x, y, extra) => Object.assign({ id, label, kind, x, y }, extra || {});
  SD.register('scale-journey', box => SD.stages(box, {
    title: 'From one server to a million users', h: 360,
    stages: [
      { name: '1. One box', nodes: [U, n('w', 'Web + DB', 'svc', 400, 180, { sub: 'one server', w: 150 })], edges: [['u', 'w']],
        text: '<p><b>Up to a few hundred users.</b> The app and its database run on one machine. Cheap and simple, but any failure or deploy takes everything down, and the app and database fight for CPU and memory.</p>' },
      { name: '2. Separate DB', nodes: [U, n('w', 'Web server', 'svc', 340, 180), n('d', 'Database', 'db', 620, 180, { h: 60 })], edges: [['u', 'w'], ['w', 'd']],
        text: '<p><b>Thousands of users.</b> The database moves to its own machine so each tier can be sized and tuned on its own. Still one of each, so still no redundancy.</p>' },
      { name: '3. Load balancer', nodes: [U, n('lb', 'Load balancer', 'edge', 240, 180), n('w', 'Web 1', 'svc', 440, 110), n('w2', 'Web 2', 'svc', 440, 250), n('d', 'Database', 'db', 680, 180, { h: 60 })], edges: [['u', 'lb'], ['lb', 'w'], ['lb', 'w2'], ['w', 'd'], ['w2', 'd']],
        text: '<p><b>Tens of thousands.</b> Several stateless web servers behind a load balancer. A server can fail or be deployed without downtime. Sessions move out of server memory into a shared store or a signed cookie, so any server can take any request.</p>' },
      { name: '4. Cache and CDN', nodes: [U, n('cdn', 'CDN', 'edge', 160, 60), n('lb', 'Load balancer', 'edge', 240, 180), n('w', 'Web 1', 'svc', 440, 110), n('w2', 'Web 2', 'svc', 440, 250), n('c', 'Cache', 'cache', 680, 70), n('d', 'Database', 'db', 680, 250, { h: 60 })], edges: [['u', 'cdn'], ['u', 'lb'], ['lb', 'w'], ['lb', 'w2'], ['w', 'c'], ['w2', 'c'], ['w', 'd'], ['w2', 'd']],
        text: '<p><b>Hundreds of thousands.</b> A CDN serves images, scripts and video from the edge, so most bytes never reach you. A cache (Redis) absorbs repeated reads, cutting database load by 10 times or more.</p>' },
      { name: '5. Replicas', nodes: [U, n('cdn', 'CDN', 'edge', 160, 60), n('lb', 'Load balancer', 'edge', 240, 180), n('w', 'Web 1', 'svc', 440, 110), n('w2', 'Web 2', 'svc', 440, 250), n('c', 'Cache', 'cache', 680, 50), n('d', 'Primary DB', 'db', 680, 170, { h: 56 }), n('r', 'Read replicas', 'db', 680, 290, { h: 56 })], edges: [['u', 'cdn'], ['u', 'lb'], ['lb', 'w'], ['lb', 'w2'], ['w', 'c'], ['w2', 'c'], ['w', 'd'], ['w2', 'r'], ['d', 'r']],
        text: '<p><b>About a million.</b> Writes go to the primary; reads spread across replicas. A replica can be promoted if the primary fails. Replicas lag by milliseconds to seconds, so read-your-own-writes needs care.</p>' },
      { name: '6. Async work', nodes: [U, n('cdn', 'CDN', 'edge', 160, 60), n('lb', 'Load balancer', 'edge', 240, 180), n('w', 'Web 1', 'svc', 410, 110), n('w2', 'Web 2', 'svc', 410, 250), n('q', 'Queue', 'queue', 560, 330, { w: 110 }), n('k', 'Workers', 'svc', 740, 330, { w: 110 }), n('c', 'Cache', 'cache', 690, 50), n('d', 'Primary DB', 'db', 690, 170, { h: 56 })], edges: [['u', 'cdn'], ['u', 'lb'], ['lb', 'w'], ['lb', 'w2'], ['w', 'c'], ['w2', 'c'], ['w', 'd'], ['w2', 'q'], ['q', 'k'], ['k', 'd']],
        text: '<p><b>Slow work leaves the request path.</b> Sending email, resizing images and building feeds go onto a queue, handled by workers that scale on their own. The user gets a fast reply, and traffic spikes are absorbed by the queue.</p>' },
      { name: '7. Shards and regions', nodes: [U, n('cdn', 'CDN', 'edge', 160, 60), n('lb', 'GeoDNS + LB', 'edge', 240, 180), n('w', 'Services', 'svc', 410, 180, { sub: 'autoscaled' }), n('q', 'Queue', 'queue', 410, 320, { w: 110 }), n('c', 'Cache cluster', 'cache', 660, 50, { w: 150 }), n('s1', 'Shard A–M', 'db', 610, 190, { h: 56, w: 120 }), n('s2', 'Shard N–Z', 'db', 750, 190, { h: 56, w: 120 }), n('x', 'Region 2', 'edge', 680, 320, { sub: 'full copy', w: 150 })], edges: [['u', 'cdn'], ['u', 'lb'], ['lb', 'w'], ['w', 'c'], ['w', 's1'], ['w', 's2'], ['w', 'q'], ['s1', 'x'], ['s2', 'x']],
        text: '<p><b>Millions and beyond.</b> When one primary cannot take the writes or hold the data, the data is sharded by key. A second region serves nearby users and takes over if the first fails. Each step adds operational cost, so take it only when the numbers say you must.</p>' }
    ]
  }));

  /* ---------- API design ---------- */
  SD.register('idempotent-retry', box => SD.stepper(box, {
    title: 'A retry after a timeout', h: 300,
    nodes: [
      { id: 'c', label: 'Mobile app', kind: 'client', x: 90, y: 150, w: 120 },
      { id: 'a', label: 'Payments API', kind: 'svc', x: 400, y: 150, w: 150, badge: 'above' },
      { id: 'd', label: 'Database', kind: 'db', x: 700, y: 150, w: 140, h: 60 }
    ],
    edges: [['c', 'a'], ['a', 'd']],
    scenarios: [
      { name: 'No idempotency key', intro: 'The network drops the response, so the app cannot tell whether the charge happened.', steps: [
        { from: 'c', to: 'a', msg: 'POST /charges $50', text: 'The app asks to charge $50.' },
        { from: 'a', to: 'd', msg: 'INSERT charge', state: { d: 'charges: $50' }, text: 'The charge is recorded.' },
        { from: 'a', to: 'c', msg: '201 (lost)', res: true, bad: true, text: 'The response is lost on a bad mobile connection. The app times out.' },
        { from: 'c', to: 'a', msg: 'POST /charges $50 (retry)', text: 'The app retries, as it should for a timeout.' },
        { from: 'a', to: 'd', msg: 'INSERT charge', bad: true, state: { d: 'charges: $50, $50' }, hot: ['d'], text: 'The server cannot tell this is a retry, so the customer is charged twice.' }
      ] },
      { name: 'With Idempotency-Key', intro: 'The client generates a unique key per logical operation and sends it with every attempt.', steps: [
        { from: 'c', to: 'a', msg: 'POST key=7f3a', text: 'The app creates key 7f3a for this payment and sends it.' },
        { from: 'a', to: 'd', msg: 'INSERT charge + key', state: { d: 'charges: $50\nkey 7f3a → 201' }, text: 'In one transaction, the charge and the key with its response are stored. The key column is unique.' },
        { from: 'a', to: 'c', msg: '201 (lost)', res: true, bad: true, text: 'The response is lost again.' },
        { from: 'c', to: 'a', msg: 'POST key=7f3a (retry)', text: 'The app retries with the same key.' },
        { from: 'a', to: 'd', msg: 'lookup 7f3a', text: 'The API finds the key already stored.' },
        { from: 'a', to: 'c', msg: '201 (stored reply)', res: true, state: { a: 'replayed, not re-run' }, hot: ['a'], text: 'It returns the stored response. One charge, and the app gets its answer.' }
      ] }
    ]
  }));

  SD.register('pagination-demo', box => {
    const fig = SD.frame(box, 'Offset vs cursor pagination on a live feed', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<p class="note" style="margin-top:0">The feed is sorted newest first, 3 items a page. Load page 1, add new posts, then load page 2 and compare.</p>
      <div class="inrow"><button class="vbtn primary" id="nx">Load next page</button><button class="vbtn danger" id="np">2 new posts arrive</button><button class="vbtn" id="rs">Reset</button></div>
      <div class="cols2"><div><h4 style="margin:.8em 0 .2em">Offset: <code id="oq"></code></h4><ul class="feed" id="of"></ul></div><div><h4 style="margin:.8em 0 .2em">Cursor: <code id="cq"></code></h4><ul class="feed" id="cf"></ul></div></div>`;
    const $ = id => b.querySelector('#' + id);
    let posts, next, offset, cursor, seenO, seenC, oItems, cItems;
    function reset() { posts = []; for (let k = 1; k <= 12; k++) posts.unshift(k); next = 13; offset = 0; cursor = null; seenO = new Set(); seenC = new Set(); oItems = []; cItems = []; draw(); }
    function draw() {
      $('oq').textContent = `?limit=3&offset=${offset}`;
      $('cq').textContent = cursor ? `?limit=3&after=post_${cursor}` : '?limit=3';
      const li = (arr) => arr.map(([p, dup]) => `<li class="${dup ? 'dup' : ''}">Post #${p}${dup ? ' (duplicate: already shown)' : ''}</li>`).join('');
      $('of').innerHTML = li(oItems) || '<li>Nothing loaded yet</li>';
      $('cf').innerHTML = li(cItems) || '<li>Nothing loaded yet</li>';
    }
    $('nx').onclick = () => {
      posts.slice(offset, offset + 3).forEach(p => { oItems.push([p, seenO.has(p)]); seenO.add(p); });
      offset += 3;
      const start = cursor ? posts.indexOf(cursor) + 1 : 0;
      const page = posts.slice(start, start + 3);
      page.forEach(p => { cItems.push([p, seenC.has(p)]); seenC.add(p); });
      if (page.length) cursor = page[page.length - 1];
      draw();
    };
    $('np').onclick = () => { posts.unshift(next++); posts.unshift(next++); b.querySelector('.note').textContent = `Posts #${next - 2} and #${next - 1} were added at the top. Now load the next page.`; draw(); };
    $('rs').onclick = () => { b.querySelector('.note').textContent = 'The feed is sorted newest first, 3 items a page. Load page 1, add new posts, then load page 2 and compare.'; reset(); };
    reset();
  });
}
