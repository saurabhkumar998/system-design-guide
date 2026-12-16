/* Visuals for Arch 50 problems: banking ledger, web crawler, top-k rankings, stream processing engine. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Banking ledger ================= */
  SD.register('bl-entries', box => {
    const fig = SD.frame(box, 'Double-entry: every movement is lines that sum to zero', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn" id="top">Asha tops up ₹1,000</button><button class="vbtn" id="pay">Asha pays Kirana Store ₹400 (1% fee)</button><button class="vbtn" id="ref">Store refunds Asha ₹100</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="crash"> Write lines one by one without a transaction, and crash after the first line</label></div>
      <div class="kpis" id="bal"></div>
      <div class="cols2"><ol class="feed" id="j" style="align-content:start;max-height:260px;overflow:auto"></ol><div><div class="kpis"><div class="kpi" id="sumk"><b id="sum">₹0</b><span>sum of every balance (must be 0)</span></div></div><p class="note" id="msg">Balances are never edited directly. A movement is a journal entry with two or more lines that add up to zero, written in one database transaction.</p></div></div>`;
    const $ = id => b.querySelector('#' + id);
    const names = { bank: 'Bank settlement', asha: 'Asha wallet', store: 'Kirana Store', fees: 'Fee revenue' };
    let bal, n;
    const rupees = v => (v < 0 ? '−₹' : '₹') + Math.abs(v).toLocaleString('en-IN');
    function draw() {
      $('bal').innerHTML = Object.keys(names).map(k => `<div class="kpi${bal[k] < 0 && k !== 'bank' ? ' hot' : ''}"><b>${rupees(bal[k])}</b><span>${names[k]}</span></div>`).join('');
      const s = Object.values(bal).reduce((a, c) => a + c, 0);
      $('sum').textContent = rupees(s); $('sumk').classList.toggle('hot', s !== 0);
    }
    function post(label, lines) {
      const crash = $('crash').checked, applied = crash ? lines.slice(0, 1) : lines;
      if (!crash) { const a = lines.find(([k, v]) => k === 'asha' && v < 0); if (a && bal.asha + a[1] < 0) { $('msg').textContent = 'Rejected: Asha\'s balance is too low. The balance check and the insert run in the same transaction, with the account row locked, so two payments can\'t both pass the check.'; return; } }
      applied.forEach(([k, v]) => { bal[k] += v; });
      n++;
      const li = applied.map(([k, v]) => `${names[k]} ${v > 0 ? '+' : ''}${rupees(v)}`).join(' · ');
      $('j').innerHTML = `<li class="${crash ? 'dup' : 'new'}"><b>Entry ${n}: ${label}</b><br>${li}${crash ? '<br>CRASHED: remaining lines lost' : ''}</li>` + $('j').innerHTML;
      $('msg').textContent = crash ? 'The first line was written and the rest were lost. Money appeared out of nowhere, or vanished. The total is no longer zero, and nobody can say who owns the difference. This is why all lines go in one ACID transaction.' : 'Posted atomically. Each line is an immutable row; a balance is the sum of an account\'s lines (cached on the account row, updated in the same transaction).';
      draw();
    }
    function reset() { bal = { bank: 0, asha: 0, store: 0, fees: 0 }; n = 0; $('j').innerHTML = ''; $('msg').textContent = 'Balances are never edited directly. A movement is a journal entry with two or more lines that add up to zero, written in one database transaction.'; draw(); }
    $('top').onclick = () => post('top-up', [['bank', -1000], ['asha', 1000]]);
    $('pay').onclick = () => post('payment', [['asha', -400], ['store', 396], ['fees', 4]]);
    $('ref').onclick = () => post('refund', [['store', -100], ['asha', 100]]);
    $('reset').onclick = reset; reset();
  });

  SD.register('bl-flow', box => SD.stepper(box, {
    title: 'A transfer through the ledger', h: 380,
    nodes: [
      { id: 'app', label: 'Mobile app', kind: 'client', x: 80, y: 90, w: 120, badge: 'above' },
      { id: 'api', label: 'Payments API', sub: 'idempotency keys', kind: 'svc', x: 290, y: 90, w: 170, badge: 'above' },
      { id: 'led', label: 'Ledger service', kind: 'svc', x: 520, y: 90, w: 160, badge: 'above' },
      { id: 'db', label: 'Ledger DB', sub: 'journal + balances', kind: 'db', x: 520, y: 260, w: 170, badge: 'below' },
      { id: 'k', label: 'Event stream', sub: 'from outbox', kind: 'queue', x: 740, y: 260, w: 150, badge: 'below' },
      { id: 'rec', label: 'Reconciliation', sub: 'vs bank files', kind: 'svc', x: 290, y: 260, w: 160, badge: 'below' }
    ],
    edges: [['app', 'api'], ['api', 'led'], ['led', 'db'], ['db', 'k'], ['rec', 'db']],
    scenarios: [
      { name: 'Transfer', intro: 'One request, one transaction, one event.', steps: [
        { from: 'app', to: 'api', msg: 'POST /transfers  key 7f3a', text: 'The app generates an idempotency key per user action and sends it with the request.' },
        { from: 'api', to: 'led', msg: 'post entry: Asha −400, Store +396, Fees +4', text: 'The API records the key as "in progress" and asks the ledger to post a journal entry.' },
        { from: 'led', to: 'db', msg: 'BEGIN · lock Asha · check · insert lines · outbox · COMMIT', state: { db: 'entry 9,182,330 committed' }, text: 'In one transaction: lock the debited account row, check the balance, insert the immutable lines, update cached balances, write an outbox row.' },
        { from: 'db', to: 'k', msg: 'outbox relay publishes TransferPosted', text: 'A relay reads the outbox and publishes the event. Statements, notifications and analytics consume it, never the other way round.' },
        { from: 'led', to: 'app', msg: '201 transfer posted', res: true, text: 'The key now stores the response, so any retry gets the same answer.' }
      ] },
      { name: 'Retry after timeout', intro: 'The client didn\'t hear back. Did the money move?', steps: [
        { from: 'app', to: 'api', msg: 'POST /transfers  key 7f3a (again)', bad: true, text: 'The network dropped the response. The app retries with the same key.' },
        { at: 'api', msg: 'key 7f3a found: completed', state: { api: 'replay stored response' }, text: 'The idempotency table says this key already completed, with the stored result.' },
        { from: 'api', to: 'app', msg: '201 same transfer id', res: true, text: 'No second entry is posted. Without the key, the user would pay twice.' }
      ] },
      { name: 'Nightly reconciliation', intro: 'Trust, then verify against the outside world.', steps: [
        { from: 'rec', to: 'db', msg: 'sum settlement lines for 15 Dec', text: 'Each night the bank\'s statement file is matched, line by line, with the ledger\'s settlement account.' },
        { at: 'rec', msg: '1 bank line has no ledger match', bad: true, state: { rec: '1 break' }, text: 'Breaks happen: a card network settled a charge the ledger saw as failed, or a fee changed.' },
        { from: 'rec', to: 'db', msg: 'post adjusting entry (with reason)', res: true, text: 'Nothing is edited. A new, reviewed adjusting entry fixes the difference, leaving a complete audit trail.' }
      ] }
    ]
  }));

  /* ================= Web crawler ================= */
  SD.register('wc-frontier', box => {
    const fig = SD.frame(box, 'Polite crawling: per-host queues and fetch workers', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Fetch workers<output id="o-w"></output></span><input type="range" id="w" min="1" max="16" value="6"></label>
      <label><span>Delay between requests to the same host<output id="o-d"></output></span><input type="range" id="d" min="0" max="3000" step="250" value="1000"></label></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="rude"> Ignore politeness (many parallel requests per host)</label><label class="chk"><input type="checkbox" id="seen" checked> URL-seen filter</label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Start</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Host queues"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-f">0</b><span>pages fetched</span></div><div class="kpi"><b id="k-r">0</b><span>pages per second (simulated)</span></div><div class="kpi" id="kk-dup"><b id="k-dup">0</b><span>duplicate URLs dropped</span></div><div class="kpi" id="kk-max"><b id="k-max">0</b><span>most parallel requests to one host</span></div></div>
      <p class="note" id="msg">Each host has its own queue. A worker may fetch from a host only when that host isn't busy and its delay has passed, so big sites are never hammered.</p>`;
    const $ = id => b.querySelector('#' + id);
    const HOSTS = ['news.example', 'shop.example', 'blog.example', 'wiki.example', 'forum.example', 'docs.example'];
    let st, timer = null;
    function reset() {
      stop();
      st = { t: 0, fetched: 0, dup: 0, maxPar: 0, hosts: HOSTS.map((h, i) => ({ h, q: [40, 12, 8, 25, 15, 6][i], next: 0, inflight: 0 })), workers: Array.from({ length: 16 }, () => ({ host: -1, until: 0 })) };
      draw();
    }
    function tick() {
      const W = +$('w').value, D = +$('d').value, rude = $('rude').checked, dt = 100, FETCH = 400;
      st.t += dt;
      st.workers.slice(0, W).forEach(wk => {
        if (wk.host >= 0 && st.t >= wk.until) {
          const h = st.hosts[wk.host]; h.inflight--; h.next = st.t + (rude ? 0 : D); st.fetched++;
          const links = Math.floor(Math.random() * 3);
          for (let i = 0; i < links; i++) { if ($('seen').checked && Math.random() < 0.6) st.dup++; else st.hosts[Math.floor(Math.random() * st.hosts.length)].q++; }
          wk.host = -1;
        }
      });
      st.workers.slice(0, W).forEach(wk => {
        if (wk.host >= 0) return;
        const ready = st.hosts.map((h, i) => [h, i]).filter(([h]) => h.q > 0 && (rude || (h.inflight === 0 && st.t >= h.next)));
        if (!ready.length) return;
        const [h, i] = rude ? ready.sort((a, c) => c[0].q - a[0].q)[0] : ready[Math.floor(Math.random() * ready.length)];
        h.q--; h.inflight++; wk.host = i; wk.until = st.t + FETCH;
        st.maxPar = Math.max(st.maxPar, h.inflight);
      });
      if (st.hosts.every(h => h.q === 0 && h.inflight === 0)) stop();
      draw();
    }
    function draw() {
      const max = Math.max(40, ...st.hosts.map(h => h.q)); let s = '';
      st.hosts.forEach((h, i) => {
        const y = 12 + i * 36, w = h.q / max * 420;
        const wait = !$('rude').checked && h.inflight === 0 && st.t < h.next;
        s += `<text x="20" y="${y + 18}" style="font:600 12px Inter;fill:var(--ink)">${h.h}</text>
          <rect x="150" y="${y + 4}" width="${Math.max(2, w)}" height="18" rx="3" fill="var(--k-queue)"/><text x="${158 + w}" y="${y + 18}" style="font:11px Inter;fill:var(--mute)">${h.q} queued</text>
          <text x="660" y="${y + 18}" style="font:600 11px Inter;fill:${h.inflight > 1 ? 'var(--red)' : h.inflight ? 'var(--k-cache)' : 'var(--mute)'}">${h.inflight > 1 ? h.inflight + ' fetching at once!' : h.inflight ? 'fetching' : wait ? 'waiting (polite delay)' : h.q ? 'ready' : 'done'}</text>`;
      });
      b.querySelector('svg').innerHTML = s;
      $('k-f').textContent = SD.fmt(st.fetched); $('k-r').textContent = st.t ? (st.fetched / (st.t / 1000)).toFixed(1) : '0'; $('k-dup').textContent = SD.fmt(st.dup); $('k-max').textContent = st.maxPar;
      $('kk-max').classList.toggle('hot', st.maxPar > 1);
      $('o-w').textContent = ': ' + $('w').value; $('o-d').textContent = ': ' + (+$('d').value / 1000).toFixed(2) + ' s';
      $('msg').textContent = $('rude').checked ? 'Without politeness, workers pile onto the host with the longest queue. Throughput looks great, but you are a denial-of-service attack: sites block you, and robots.txt is violated.'
        : +$('w').value > 6 ? 'More workers than hosts: the extra workers sit idle, because each host allows one request at a time. Real crawlers have millions of hosts, so workers stay busy across them.'
        : 'Each host has its own queue. A worker may fetch from a host only when that host isn\'t busy and its delay has passed, so big sites are never hammered.';
    }
    function stop() { if (timer) { clearInterval(timer); timer = null; } if ($('go')) $('go').textContent = 'Start'; }
    $('go').onclick = () => { if (timer) { stop(); return; } timer = setInterval(tick, 60); $('go').textContent = 'Pause'; };
    $('reset').onclick = reset; b.addEventListener('input', draw); b.addEventListener('change', draw);
    autostop(fig, stop); reset();
  });

  SD.register('wc-flow', box => SD.stepper(box, {
    title: 'One URL through the crawler', h: 380,
    nodes: [
      { id: 'fr', label: 'URL frontier', sub: 'priority + per-host queues', kind: 'queue', x: 110, y: 90, w: 190, badge: 'above' },
      { id: 'fe', label: 'Fetcher', kind: 'svc', x: 360, y: 90, w: 130, badge: 'above' },
      { id: 'dns', label: 'DNS + robots.txt cache', kind: 'cache', x: 620, y: 90, w: 200, badge: 'above' },
      { id: 'web', label: 'Website', kind: 'client', x: 620, y: 200, w: 130 },
      { id: 'pa', label: 'Parser', sub: 'links + text', kind: 'svc', x: 360, y: 290, w: 130, badge: 'below' },
      { id: 'dd', label: 'Dedupe', sub: 'URL seen + content hash', kind: 'cache', x: 110, y: 290, w: 190, badge: 'below' },
      { id: 'st', label: 'Page store', sub: 'object storage', kind: 'db', x: 620, y: 310, w: 160, badge: 'below' }
    ],
    edges: [['fr', 'fe'], ['fe', 'dns'], ['fe', 'web'], ['fe', 'pa'], ['pa', 'st'], ['pa', 'dd'], ['dd', 'fr']],
    scenarios: [
      { name: 'Crawl a page', intro: 'Fetch, store, extract links, feed new links back.', steps: [
        { from: 'fr', to: 'fe', msg: 'next: news.example/world/42', text: 'The frontier hands out a URL from a host whose politeness delay has passed, highest priority first.' },
        { from: 'fe', to: 'dns', msg: 'resolve + robots rules (cached)', text: 'DNS lookups and robots.txt are cached per host; a slow DNS resolver can become the crawler\'s bottleneck.' },
        { from: 'fe', to: 'web', msg: 'GET (If-Modified-Since)', text: 'A conditional GET saves bandwidth on re-crawls: 304 Not Modified means nothing changed.' },
        { from: 'fe', to: 'pa', msg: '200 HTML, 84 KB', text: 'The fetcher hands the body to a parser pool.' },
        { from: 'pa', to: 'st', msg: 'store raw page + metadata', text: 'Raw pages go to object storage for the indexer and later re-processing.' },
        { from: 'pa', to: 'dd', msg: '120 links found', text: 'Links are normalised (lower-case host, drop fragments, sort query parameters) before the duplicate check.' },
        { from: 'dd', to: 'fr', msg: '31 new URLs (89 already seen)', res: true, text: 'Only unseen URLs enter the frontier. A Bloom filter answers "seen?" for billions of URLs in a few GB of memory.' }
      ] },
      { name: 'Duplicate content and traps', intro: 'The web is full of copies and infinite spaces.', steps: [
        { from: 'pa', to: 'dd', msg: 'page fingerprint (SimHash)', text: 'Mirrors and syndicated copies have different URLs but the same text. A content fingerprint catches near-duplicates.' },
        { at: 'dd', msg: 'near-duplicate of a stored page', bad: true, state: { dd: 'skip links' }, text: 'Duplicates aren\'t indexed again and their links aren\'t followed.' },
        { at: 'fr', msg: 'calendar.example/2026/12/17/... /2099', bad: true, text: 'A crawler trap: an endless calendar or session ids in URLs generate infinite unique URLs.' },
        { at: 'fr', msg: 'cap depth and pages per host', res: true, state: { fr: 'host budget hit' }, text: 'Limits on URL length, path depth and pages per host per crawl, plus pattern detection, keep traps from eating the crawl.' }
      ] }
    ]
  }));

  /* ================= Top-k rankings ================= */
  SD.register('topk-cms', box => {
    const fig = SD.frame(box, 'Count-min sketch: approximate counts in fixed memory', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Sketch width (counters per row)<output id="o-w"></output></span><input type="range" id="w" min="20" max="2000" step="20" value="200"></label>
      <label><span>Sketch depth (hash rows)<output id="o-d"></output></span><input type="range" id="d" min="1" max="6" value="4"></label></div>
      <div class="inrow"><button class="vbtn" id="new">New stream (200,000 plays of 5,000 songs)</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 260" role="img" aria-label="True vs estimated counts"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-mem">0</b><span>sketch memory</span></div><div class="kpi"><b id="k-ex">0</b><span>exact hash map (approx.)</span></div><div class="kpi" id="kk-err"><b id="k-err">0</b><span>average overcount on top 10</span></div><div class="kpi"><b id="k-ok">0</b><span>top 10 identified correctly</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const V = 5000, N = 200000; let stream, truth;
    const A = [0x9e3779b1, 0x85ebca6b, 0xc2b2ae35, 0x27d4eb2f, 0x165667b1, 0xd3a2646c];
    const hash = (i, x) => { let h = Math.imul(x + 1, A[i]) ^ (x >>> 3); h = Math.imul(h ^ (h >>> 15), 0x2c1b3c6d); return ((h ^ (h >>> 12)) >>> 0); };
    function gen() {
      const w = Array.from({ length: V }, (_, k) => 1 / Math.pow(k + 1, 1.05)), tot = w.reduce((a, c) => a + c, 0), cdf = []; let acc = 0; w.forEach(x => { acc += x / tot; cdf.push(acc); });
      const perm = Array.from({ length: V }, (_, i) => i).sort(() => Math.random() - 0.5);
      stream = new Uint16Array(N); truth = new Uint32Array(V);
      for (let i = 0; i < N; i++) { const r = Math.random(); let lo = 0, hi = V - 1; while (lo < hi) { const m = (lo + hi) >> 1; if (cdf[m] < r) lo = m + 1; else hi = m; } stream[i] = perm[lo]; truth[perm[lo]]++; }
      draw();
    }
    function draw() {
      const W = +$('w').value, D = +$('d').value, rows = Array.from({ length: D }, () => new Uint32Array(W));
      for (let i = 0; i < N; i++) { const x = stream[i]; for (let r = 0; r < D; r++) rows[r][hash(r, x) % W]++; }
      const est = x => { let m = Infinity; for (let r = 0; r < D; r++) m = Math.min(m, rows[r][hash(r, x) % W]); return m; };
      const ids = Array.from({ length: V }, (_, i) => i), top = ids.slice().sort((a, c) => truth[c] - truth[a]).slice(0, 10);
      const estTop = ids.map(i => [i, est(i)]).sort((a, c) => c[1] - a[1]).slice(0, 10).map(x => x[0]);
      const ok = top.filter(i => estTop.includes(i)).length;
      const max = est(top[0]); let s = '', errSum = 0;
      top.forEach((id, k) => {
        const t = truth[id], e = est(id), y = 10 + k * 24; errSum += (e - t) / t;
        s += `<text x="20" y="${y + 14}" style="font:12px Inter;fill:var(--ink)">song ${id}</text>
          <rect x="110" y="${y + 2}" width="${e / max * 520}" height="16" rx="3" fill="var(--red)" opacity=".35"/>
          <rect x="110" y="${y + 2}" width="${t / max * 520}" height="16" rx="3" fill="var(--k-cache)"/>
          <text x="${118 + e / max * 520}" y="${y + 14}" style="font:11px Inter;fill:var(--mute)">${SD.fmt(t)} true · ${SD.fmt(e)} est.</text>`;
      });
      b.querySelector('svg').innerHTML = s;
      const avg = errSum / 10 * 100;
      $('k-mem').textContent = SD.bytes(W * D * 4); $('k-ex').textContent = SD.bytes(V * 48); $('k-err').textContent = '+' + avg.toFixed(1) + '%'; $('k-ok').textContent = ok + ' of 10';
      $('kk-err').classList.toggle('hot', avg > 10);
      $('o-w').textContent = ': ' + W; $('o-d').textContent = ': ' + D;
      $('msg').textContent = `Teal is the true count, the pale red bar is the estimate. Every play adds 1 to one counter in each of ${D} row(s); the estimate is the smallest of those counters. Collisions only ever add, so the sketch never undercounts. Wider rows mean fewer collisions; more rows mean less chance that all of them collided. With millions of distinct items the memory saving is what matters: the sketch stays at ${SD.bytes(W * D * 4)} however many songs exist.`;
    }
    $('new').onclick = gen; b.addEventListener('input', draw); gen();
  });

  SD.register('topk-flow', box => SD.stepper(box, {
    title: 'Counting plays and serving the top 10', h: 380,
    nodes: [
      { id: 'cl', label: 'Players', kind: 'client', x: 80, y: 90, w: 110, badge: 'above' },
      { id: 'in', label: 'Ingest API', kind: 'svc', x: 260, y: 90, w: 130, badge: 'above' },
      { id: 'k', label: 'Kafka', sub: 'plays, keyed by song', kind: 'queue', x: 460, y: 90, w: 160, badge: 'above' },
      { id: 'ag', label: 'Aggregators', sub: 'counts per minute', kind: 'svc', x: 690, y: 90, w: 160, badge: 'above' },
      { id: 'mg', label: 'Top-k merger', sub: 'per window', kind: 'svc', x: 690, y: 280, w: 160, badge: 'below' },
      { id: 'rs', label: 'Rankings store', sub: 'Redis sorted sets', kind: 'cache', x: 440, y: 280, w: 180, badge: 'below' },
      { id: 'api', label: 'Charts API', kind: 'svc', x: 200, y: 280, w: 130, badge: 'below' }
    ],
    edges: [['cl', 'in'], ['in', 'k'], ['k', 'ag'], ['ag', 'mg'], ['mg', 'rs'], ['api', 'rs'], ['cl', 'api']],
    scenarios: [
      { name: 'Count a play', intro: 'Pre-aggregate early, so the hot path never touches a global counter.', steps: [
        { from: 'cl', to: 'in', msg: 'play song 17 (≥ 30 s listened)', text: 'Clients send a play event once it counts by business rules. Events are batched from the client.' },
        { from: 'in', to: 'k', msg: 'append, key = song id', text: 'Partitioning by song id sends all plays of one song to one partition, so one aggregator owns its count.' },
        { from: 'k', to: 'ag', msg: 'consume', state: { ag: 'song 17: 48,211 this minute' }, text: 'Each aggregator keeps an in-memory count per song for the current minute and checkpoints its offsets with the counts.' },
        { from: 'ag', to: 'mg', msg: 'minute closed: local top 200', text: 'At the end of the minute (after the watermark passes) each aggregator sends only its local top candidates plus totals.' },
        { from: 'mg', to: 'rs', msg: 'write top 100 for 12:41', res: true, text: 'The merger combines partial results into one ranking per window and stores it.' }
      ] },
      { name: 'Top 10 for the last hour', intro: 'Combine small windows instead of recounting.', steps: [
        { from: 'cl', to: 'api', msg: 'GET /charts?window=1h&region=IN', text: 'A chart request.' },
        { from: 'api', to: 'rs', msg: 'read cached ranking (refreshed every minute)', text: 'Hourly and daily rankings are pre-computed by merging the minute rankings, so a read is a single key lookup.' },
        { at: 'rs', msg: 'ZUNIONSTORE of 60 minute sets', state: { rs: '1h ranking ready' }, text: 'Merging per-minute candidate sets is approximate: a song that was 201st in every minute could be missed. Keep more candidates per minute than you show to make this rare.' },
        { from: 'rs', to: 'api', msg: 'top 10 + counts', res: true, text: 'Exact all-time counts come from a slower batch job over the raw events and replace the approximate numbers later.' }
      ] }
    ]
  }));

  /* ================= Stream processing engine ================= */
  SD.register('spe-skew', box => {
    const fig = SD.frame(box, 'Keyed parallelism and the hot-key problem', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Parallel tasks<output id="o-p"></output></span><input type="range" id="p" min="2" max="32" value="8"></label>
      <label><span>Share of events for the hottest key<output id="o-h"></output></span><input type="range" id="h" min="0" max="60" value="25"></label>
      <label><span>Input rate<output id="o-r"></output></span><input type="range" id="r" min="50" max="2000" step="50" value="400"></label></div>
      <div class="inrow"><label class="chk"><input type="checkbox" id="salt"> Two-stage aggregation (split the hot key across tasks, then combine)</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Load per task"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-hot"><b id="k-hot">0</b><span>busiest task (capacity 100K/s)</span></div><div class="kpi"><b id="k-max">0</b><span>max input the job can sustain</span></div><div class="kpi" id="kk-lag"><b id="k-lag">0</b><span>lag growth per second</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const P = +$('p').value, H = +$('h').value / 100, R = +$('r').value * 1000, salt = $('salt').checked, CAP = 100000;
      const loads = Array.from({ length: P }, (_, i) => salt ? R / P * 1.02 : (1 - H) * R / P + (i === 0 ? H * R : 0));
      const hot = Math.max(...loads), share = hot / R, maxIn = CAP / share, lag = Math.max(0, R - maxIn);
      let s = '', bw = Math.min(60, 760 / P - 4);
      loads.forEach((l, i) => { const h = Math.min(1, l / (CAP * 1.6)) * 160, x = 30 + i * (bw + 4); s += `<rect x="${x}" y="${180 - h}" width="${bw}" height="${h}" rx="2" fill="${l > CAP ? 'var(--red)' : 'var(--k-svc)'}"/>`; });
      const cy = 180 - CAP / (CAP * 1.6) * 160; s += `<line x1="20" x2="800" y1="${cy}" y2="${cy}" stroke="var(--red)" stroke-dasharray="5 4"/><text x="800" y="${cy - 5}" text-anchor="end" style="font:11px Inter;fill:var(--red)">task capacity</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-hot').textContent = SD.fmt(Math.round(hot / 1000)) + 'K/s'; $('k-max').textContent = SD.fmt(Math.round(maxIn / 1000)) + 'K/s'; $('k-lag').textContent = lag ? '+' + SD.fmt(Math.round(lag / 1000)) + 'K events' : 'none';
      $('kk-hot').classList.toggle('hot', hot > CAP); $('kk-lag').classList.toggle('hot', lag > 0);
      $('o-p').textContent = ': ' + P; $('o-h').textContent = ': ' + $('h').value + '%'; $('o-r').textContent = ': ' + SD.fmt(+$('r').value) + 'K events/s';
      $('msg').textContent = salt ? 'Stage one adds a random suffix to the key (song17#0 ... song17#7), so partial counts spread over all tasks. Stage two combines the few partial results per key. Load is even, at the cost of one more shuffle.'
        : H > 1 / P ? `Hashing by key sends every event for the hot key to one task. Adding tasks doesn't help: that task carries ${Math.round(share * 100)}% of the input whatever the parallelism, so the job is capped at ${SD.fmt(Math.round(maxIn / 1000))}K events per second.`
        : 'Keys are spread evenly, so throughput grows with parallel tasks.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('spe-flow', box => SD.stepper(box, {
    title: 'Checkpoints: how a stream job survives a crash', h: 380,
    nodes: [
      { id: 'jm', label: 'Job manager', sub: 'coordinates checkpoints', kind: 'svc', x: 410, y: 60, w: 200, badge: 'above' },
      { id: 'src', label: 'Kafka source', sub: 'offsets', kind: 'queue', x: 100, y: 200, w: 150, badge: 'below' },
      { id: 'op', label: 'Window aggregate', sub: 'keyed state (RocksDB)', kind: 'svc', x: 410, y: 200, w: 200, badge: 'below' },
      { id: 'snk', label: 'Sink', sub: 'transactional writes', kind: 'db', x: 720, y: 200, w: 160, badge: 'below' },
      { id: 'cs', label: 'Checkpoint store', sub: 'S3 / HDFS', kind: 'db', x: 410, y: 330, w: 190, badge: 'below' }
    ],
    edges: [['jm', 'src'], ['src', 'op'], ['op', 'snk'], ['op', 'cs'], ['src', 'cs'], ['jm', 'snk']],
    scenarios: [
      { name: 'Take a checkpoint', intro: 'A barrier flows with the data and splits the stream into before and after.', steps: [
        { from: 'jm', to: 'src', msg: 'start checkpoint 41', text: 'Every few seconds the job manager asks the sources to inject a barrier into the stream.' },
        { from: 'src', to: 'cs', msg: 'save offsets (partition 3 at 9,001,442)', text: 'The source records exactly where it is in each Kafka partition, then sends the barrier downstream after the last record.' },
        { from: 'src', to: 'op', msg: 'records … barrier 41 … records', text: 'The barrier travels in-band. Everything before it belongs to checkpoint 41.' },
        { from: 'op', to: 'cs', msg: 'snapshot window state (incremental)', state: { op: 'state saved async' }, text: 'When the barrier arrives on all inputs, the operator snapshots its state. Only changed files are uploaded, and processing continues meanwhile.' },
        { from: 'op', to: 'snk', msg: 'barrier 41', text: 'The sink pre-commits the transaction holding all output since checkpoint 40.' },
        { from: 'jm', to: 'snk', msg: 'checkpoint 41 complete: commit', res: true, text: 'Once every task has acknowledged, the checkpoint is complete and sinks commit. Output becomes visible exactly once.' }
      ] },
      { name: 'Crash and recover', intro: 'Rewind input and state together.', steps: [
        { at: 'op', msg: 'task manager dies', bad: true, state: { op: 'DOWN' }, text: 'A machine is lost halfway between checkpoints 41 and 42. In-memory progress since 41 is gone.' },
        { from: 'jm', to: 'snk', msg: 'abort open transaction', text: 'Uncommitted sink output since checkpoint 41 is discarded, so downstream readers never saw it.' },
        { from: 'cs', to: 'op', msg: 'restore state of checkpoint 41', state: { op: 'restored' }, text: 'The task restarts on another machine and loads state from the checkpoint store.' },
        { from: 'cs', to: 'src', msg: 'rewind to saved offsets', text: 'Sources seek back to the offsets recorded in checkpoint 41.' },
        { from: 'src', to: 'op', msg: 'replay records since checkpoint 41', res: true, text: 'Records are processed again, but state and output were rolled back to the same point, so each record affects the result exactly once.' }
      ] }
    ]
  }));
}
