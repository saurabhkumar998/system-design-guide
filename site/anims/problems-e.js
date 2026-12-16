/* Visuals for Arch 25 problems: chat, typeahead, search engine, news feed. */
{
  /* ================= Chat ================= */
  SD.register('chat-flow', box => SD.stepper(box, {
    title: 'Delivering a chat message', h: 380,
    nodes: [
      { id: 'a', label: 'Asha (sender)', kind: 'client', x: 80, y: 90, w: 140, badge: 'above' },
      { id: 'g1', label: 'Gateway 3', sub: 'WebSocket', kind: 'edge', x: 290, y: 90, w: 140, badge: 'above' },
      { id: 'cs', label: 'Chat service', kind: 'svc', x: 500, y: 90, w: 140, badge: 'above' },
      { id: 'db', label: 'Message store', sub: 'by conversation', kind: 'db', x: 500, y: 330, w: 170, h: 56, badge: 'below' },
      { id: 'pr', label: 'Presence / routing', sub: 'user → gateway', kind: 'cache', x: 720, y: 210, w: 170 },
      { id: 'g2', label: 'Gateway 8', sub: 'WebSocket', kind: 'edge', x: 720, y: 90, w: 140, badge: 'above' },
      { id: 'b', label: 'Ben (receiver)', kind: 'client', x: 900, y: 330, w: 140, badge: 'below' },
      { id: 'push', label: 'Push service', sub: 'APNs / FCM', kind: 'queue', x: 290, y: 330, w: 150, badge: 'below' }
    ],
    edges: [['a', 'g1'], ['g1', 'cs'], ['cs', 'db'], ['cs', 'pr'], ['cs', 'g2'], ['g2', 'b'], ['cs', 'push'], ['push', 'b']],
    scenarios: [
      { name: 'Both online', intro: 'Persist first, then route to the receiver\'s connection.', steps: [
        { from: 'a', to: 'g1', msg: 'send {client_id: c-71, conv: 12, "hi"}', text: 'Asha\'s app sends over its open WebSocket. The client-generated id makes retries safe.' },
        { from: 'g1', to: 'cs', msg: 'forward', text: 'The gateway only holds connections; it hands the message to the stateless chat service.' },
        { from: 'cs', to: 'db', msg: 'append to conv 12, seq 4031', state: { db: 'conv 12 seq 4031' }, text: 'The service assigns the next sequence number in the conversation and stores the message. Once stored, it is never lost.' },
        { from: 'cs', to: 'g1', msg: 'ack c-71 → seq 4031', state: { a: '✓ sent' }, text: 'Asha sees one tick: the server has it.' },
        { from: 'cs', to: 'pr', msg: 'where is Ben?', text: 'A presence and routing store maps each online user to the gateway holding their socket.' },
        { from: 'cs', to: 'g2', msg: 'deliver to Ben', text: 'The message goes to gateway 8 (directly or through a pub/sub channel per gateway).' },
        { from: 'g2', to: 'b', msg: 'push over socket', res: true, state: { b: 'shows "hi"', a: '✓✓ delivered' }, text: 'Ben\'s app acknowledges; a delivery receipt flows back to Asha.' }
      ] },
      { name: 'Receiver offline', intro: 'Store and notify; sync on reconnect.', steps: [
        { from: 'cs', to: 'db', msg: 'store seq 4032', state: { db: 'conv 12 seq 4032' }, text: 'The message is stored as before.' },
        { from: 'cs', to: 'pr', msg: 'Ben: offline', bad: true, text: 'No live connection for Ben.' },
        { from: 'cs', to: 'push', msg: 'notify Ben', text: 'A push notification is queued to Apple or Google\'s push service.' },
        { from: 'push', to: 'b', msg: '"Asha: hi again"', text: 'Ben\'s phone shows a notification.' },
        { from: 'b', to: 'g2', msg: 'reconnect: last seq 4030', text: 'When Ben opens the app it reconnects and says the last sequence number it has for each conversation.' },
        { from: 'db', to: 'b', msg: 'sync 4031–4032', res: true, state: { b: 'up to date' }, text: 'The server returns everything after that: the client is the one that knows what it is missing.' }
      ] },
      { name: 'Group of 500', intro: 'Store once, fan out deliveries.', steps: [
        { from: 'a', to: 'g1', msg: 'send to group 88', text: 'Asha posts in a group with 500 members.' },
        { from: 'cs', to: 'db', msg: 'store once in conv 88', text: 'The message is stored once per conversation, not once per member.' },
        { from: 'cs', to: 'pr', msg: 'look up 500 members', text: 'The service finds which members are online and on which gateways.' },
        { from: 'cs', to: 'g2', msg: 'one batch per gateway', res: true, text: 'It sends one batch per gateway rather than one call per member; offline members get pushes (often collapsed). Very large groups or channels switch to pull: clients fetch on open.' }
      ] }
    ]
  }));

  SD.register('chat-size', box => {
    const fig = SD.frame(box, 'Chat system sizing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Daily active users<output id="o-u"></output></span><input type="range" id="u" min="6" max="9.3" step=".1" value="8.7"></label>
      <label><span>Messages sent per user per day<output id="o-m"></output></span><input type="range" id="m" min="5" max="200" value="40"></label>
      <label><span>Share of daily users online at peak<output id="o-c"></output></span><input type="range" id="c" min="5" max="60" value="25"></label>
      <label><span>Years of history kept<output id="o-y"></output></span><input type="range" id="y" min="0" max="10" value="5"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-c">0</b><span>open connections at peak</span></div><div class="kpi hot"><b id="k-g">0</b><span>gateway servers (500k connections each)</span></div><div class="kpi"><b id="k-q">0</b><span>messages per second at peak (avg × 3)</span></div><div class="kpi"><b id="k-s">0</b><span>message storage (200 B each, 3 replicas)</span></div></div>
      <p class="note">Connections, not messages, usually decide the gateway fleet: each socket costs memory even when idle. Storage grows forever unless history expires or moves to cold storage.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const U = 10 ** +$('u').value, M = +$('m').value, C = +$('c').value / 100, Y = +$('y').value;
      const conns = U * C, gw = Math.ceil(conns / 500000 * 1.3), q = U * M / 86400 * 3, st = U * M * 365 * Math.max(Y, 1 / 12) * 200 * 3;
      $('k-c').textContent = SD.fmt(Math.round(conns)); $('k-g').textContent = SD.fmt(gw); $('k-q').textContent = SD.fmt(Math.round(q)); $('k-s').textContent = SD.bytes(st);
      $('o-u').textContent = ': ' + SD.fmt(Math.round(U)); $('o-m').textContent = ': ' + M; $('o-c').textContent = ': ' + $('c').value + '%'; $('o-y').textContent = ': ' + (Y || '1 month');
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= Typeahead ================= */
  SD.register('ta-trie', box => {
    const fig = SD.frame(box, 'Prefix lookup with precomputed top results', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const W = { 'system design': 950, 'system of a down': 400, 'systemctl restart': 120, 'sydney weather': 700, 'sydney opera house': 380, 'syntax error': 210, 'symphony no 9': 90, 'swiggy': 1200, 'swift tutorial': 300, 'sweater': 260, 'samsung s24': 1500, 'samsung tv': 640, 'sam altman': 520, 'salt lake city': 180, 'sale': 900, 'saree': 410 };
    b.innerHTML = `<div class="vgrid"><label><span>Type a query (try sy, sa, sw, sys)</span><input id="q" value="sy" autocomplete="off"></label><label><span>Top k<output id="o-k"></output></span><input id="k" type="range" min="1" max="8" value="5"></label></div>
      <div class="cols2"><div><div class="stage" style="padding:0"><svg viewBox="0 0 400 260" role="img" aria-label="Trie path"></svg></div></div><ol class="feed" id="out" style="align-content:start"></ol></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const q = $('q').value.toLowerCase(), k = Math.max(1, Math.min(8, +$('k').value || 5)); $('o-k').textContent = ': ' + k;
      const hits = Object.entries(W).filter(([t]) => t.startsWith(q)).sort((a, c) => c[1] - a[1]).slice(0, k);
      $('out').innerHTML = hits.length ? hits.map(([t, n]) => `<li><b>${SD.esc(q)}</b>${SD.esc(t.slice(q.length))} <span style="float:right;color:var(--mute)">${n}/day</span></li>`).join('') : '<li>No suggestions</li>';
      const path = [...q].slice(0, 9); let s = '';
      s += `<circle cx="30" cy="20" r="12" fill="var(--k-edge)"/><text x="30" y="24" text-anchor="middle" style="font:600 10px Inter;fill:#fff">root</text>`;
      path.forEach((ch, i) => { const y = 20 + (i + 1) * 26; s += `<line x1="${30 + i * 8}" y1="${y - 14}" x2="${30 + (i + 1) * 8}" y2="${y - 12}" stroke="var(--line)"/><circle cx="${30 + (i + 1) * 8}" cy="${y}" r="11" fill="${i === path.length - 1 ? 'var(--k-cache)' : 'var(--k-db)'}"/><text x="${30 + (i + 1) * 8}" y="${y + 4}" text-anchor="middle" style="font:600 11px Inter;fill:#fff">${SD.esc(ch === ' ' ? '␣' : ch)}</text>`; });
      if (path.length) { const y = 20 + path.length * 26, x = 30 + path.length * 8; s += `<rect x="${x + 22}" y="${y - 14}" width="${Math.min(330, 360 - x)}" height="${18 * Math.max(1, hits.length) + 8}" rx="6" fill="none" stroke="var(--k-cache)"/>` + hits.map(([t], i) => `<text x="${x + 30}" y="${y + 2 + i * 18}" style="font:11px Inter;fill:var(--ink)">${SD.esc(t)}</text>`).join(''); }
      b.querySelector('svg').innerHTML = s;
      $('msg').textContent = q.length < 2 ? 'Very short prefixes are served from a small cache of the most common answers, often at the CDN or even in the app.' : `The server walks ${path.length} nodes down the trie, then reads the top ${k} list stored at that node. No subtree search at query time: lookup cost depends on prefix length, not on how many queries exist.`;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ta-flow', box => SD.stepper(box, {
    title: 'Typeahead: offline build, online serve', h: 360,
    nodes: [
      { id: 'u', label: 'User typing', kind: 'client', x: 80, y: 80, w: 130, badge: 'above' },
      { id: 'cdn', label: 'CDN / browser cache', kind: 'cache', x: 300, y: 80, w: 180, badge: 'above' },
      { id: 'ts', label: 'Suggest service', sub: 'trie in memory', kind: 'svc', x: 560, y: 80, w: 170, badge: 'above' },
      { id: 'log', label: 'Query logs', kind: 'queue', x: 80, y: 280, w: 130, badge: 'below' },
      { id: 'agg', label: 'Aggregator', sub: 'counts, decay, filters', kind: 'svc', x: 300, y: 280, w: 180, badge: 'below' },
      { id: 'bld', label: 'Trie builder', kind: 'svc', x: 560, y: 280, w: 150, badge: 'below' },
      { id: 'obj', label: 'Snapshot store', kind: 'db', x: 800, y: 180, w: 150, h: 56, badge: 'above' }
    ],
    edges: [['u', 'cdn'], ['cdn', 'ts'], ['u', 'log'], ['log', 'agg'], ['agg', 'bld'], ['bld', 'obj'], ['obj', 'ts']],
    scenarios: [
      { name: 'Serve a keystroke', intro: 'Every keystroke must come back in well under 100 ms.', steps: [
        { at: 'u', msg: 'typed "sys", wait 50 ms', text: 'The client debounces: it waits briefly so fast typists don\'t send a request per key, and cancels outdated requests.' },
        { from: 'u', to: 'cdn', msg: 'GET /suggest?q=sys', text: 'Popular prefixes are cacheable for minutes: identical for everyone in a region and language.' },
        { from: 'cdn', to: 'ts', msg: 'miss → suggest service', text: 'On a miss, the request reaches a suggest server, sharded by prefix and replicated.' },
        { at: 'ts', msg: 'walk s → y → s, read top-10', text: 'The server walks the trie and returns the precomputed list at that node, optionally reranked with the user\'s own history.' },
        { from: 'ts', to: 'u', msg: '["system design", …]', res: true, text: 'Response in a few milliseconds of server time.' }
      ] },
      { name: 'Rebuild the trie', intro: 'Popularity is computed offline and shipped as snapshots.', steps: [
        { from: 'u', to: 'log', msg: 'searches logged', text: 'Completed searches (not keystrokes) stream into a log.' },
        { from: 'log', to: 'agg', msg: 'hourly batch / streaming window', text: 'The aggregator counts queries with time decay so new trends rise and old ones fade, and drops offensive or private queries.' },
        { from: 'agg', to: 'bld', msg: 'top queries with scores', text: 'The builder makes a new trie with the top-k list stored at every node.' },
        { from: 'bld', to: 'obj', msg: 'snapshot v128', text: 'The serialised trie (per shard) goes to object storage.' },
        { from: 'obj', to: 'ts', msg: 'servers load v128, swap', res: true, state: { ts: 'trie v128' }, text: 'Servers load the new snapshot alongside the old one and swap atomically. Trending topics can be patched in between full rebuilds.' }
      ] }
    ]
  }));

  /* ================= Search engine ================= */
  SD.register('se-flow', box => SD.stepper(box, {
    title: 'Web search: crawl, index, query', h: 380,
    nodes: [
      { id: 'fr', label: 'URL frontier', sub: 'priority + politeness', kind: 'queue', x: 90, y: 80, w: 170, badge: 'above' },
      { id: 'cr', label: 'Crawlers', kind: 'svc', x: 320, y: 80, w: 130, badge: 'above' },
      { id: 'doc', label: 'Document store', kind: 'db', x: 540, y: 80, w: 160, h: 56, badge: 'above' },
      { id: 'ix', label: 'Indexer', sub: 'parse, tokenize', kind: 'svc', x: 780, y: 80, w: 150, badge: 'above' },
      { id: 'u', label: 'User', kind: 'client', x: 90, y: 290, w: 110, badge: 'below' },
      { id: 'ag', label: 'Query aggregator', kind: 'svc', x: 320, y: 290, w: 170, badge: 'below' },
      { id: 's1', label: 'Index shard 1..N', sub: 'postings', kind: 'db', x: 600, y: 290, w: 170, h: 56, badge: 'below' },
      { id: 'rk', label: 'Re-ranker', sub: 'ML model', kind: 'svc', x: 820, y: 220, w: 130 }
    ],
    edges: [['fr', 'cr'], ['cr', 'doc'], ['doc', 'ix'], ['ix', 's1'], ['cr', 'fr'], ['u', 'ag'], ['ag', 's1'], ['ag', 'rk']],
    scenarios: [
      { name: 'Crawl and index', intro: 'Building the index is a giant batch-and-stream pipeline.', steps: [
        { from: 'fr', to: 'cr', msg: 'next URL for host example.com', text: 'The frontier hands out URLs by priority (page importance, change rate) while keeping at most one connection per host every few seconds.' },
        { from: 'cr', to: 'doc', msg: 'fetched HTML, checksum', text: 'Crawlers respect robots.txt, fetch, and store the page. A content fingerprint (SimHash) spots duplicates.' },
        { from: 'cr', to: 'fr', msg: 'new links (seen-filter)', text: 'Extracted links go back to the frontier after a "seen" check (a Bloom filter over billions of URLs).' },
        { from: 'doc', to: 'ix', msg: 'parse, tokenize, stem', text: 'The indexer extracts text, titles and anchors and normalises words.' },
        { from: 'ix', to: 's1', msg: 'term → [doc ids, positions]', res: true, text: 'It builds inverted-index segments, partitioned by document, and publishes them to serving shards.' }
      ] },
      { name: 'Answer a query', intro: 'Scatter to every shard, gather the best, re-rank.', steps: [
        { from: 'u', to: 'ag', msg: 'q = "cheap flights goa"', text: 'The query is normalised and spell-checked; popular results may come straight from a result cache.' },
        { from: 'ag', to: 's1', msg: 'scatter to all shards', text: 'Each shard holds a slice of documents with its own inverted index, so every shard is asked.' },
        { at: 's1', msg: 'intersect postings, BM25 top 100', text: 'Each shard intersects the posting lists for the terms and scores matches cheaply, returning its local top 100.' },
        { from: 's1', to: 'ag', msg: 'local top lists', text: 'The aggregator merges them. Shards that are slow past the deadline are skipped: a slightly worse answer beats a late one.' },
        { from: 'ag', to: 'rk', msg: 'top 1,000 candidates', text: 'An expensive model re-ranks a small candidate set using many signals (freshness, links, clicks).' },
        { from: 'ag', to: 'u', msg: '10 results + snippets', res: true, text: 'Snippets are generated from stored documents for the final 10.' }
      ] }
    ]
  }));

  SD.register('se-tail', box => {
    const fig = SD.frame(box, 'Why fan-out makes tail latency matter', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Shards each query waits for<output id="o-n"></output></span><input type="range" id="n" min="1" max="1000" value="100"></label>
      <label><span>Chance one shard is slow (over 200 ms)<output id="o-p"></output></span><input type="range" id="p" min="0" max="5" step=".05" value="1"></label>
      <label class="chk" style="align-self:end"><input type="checkbox" id="hedge"> Hedged requests to a second replica after 20 ms</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="Probability bar"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-s">0</b><span>queries that wait for a slow shard</span></div><div class="kpi"><b id="k-x">0</b><span>extra requests from hedging</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const n = +$('n').value, p0 = +$('p').value / 100, h = $('hedge').checked, p = h ? p0 * p0 : p0;
      const slow = 1 - (1 - p) ** n;
      b.querySelector('svg').innerHTML = `<rect x="30" y="25" width="760" height="36" rx="4" fill="var(--k-cache)"/><rect x="30" y="25" width="${slow * 760}" height="36" rx="4" fill="#e8251a"/><text x="38" y="80" style="font:12px Inter;fill:var(--mute)">red: share of queries slowed by at least one straggler</text>`;
      $('k-s').textContent = (slow * 100).toFixed(1) + '%'; $('k-x').textContent = h ? '≈ ' + Math.max(2, Math.round(p0 * 100 * 1.5)) + '%' : '0%';
      $('o-n').textContent = ': ' + n; $('o-p').textContent = ': ' + (+$('p').value).toFixed(2) + '%';
      $('msg').textContent = h ? 'Hedging sends a backup request only when the first is slow, so the query is slow only if both copies are. A few percent more load removes most of the tail.' : `Even if one shard in a hundred is slow, a query that waits for ${n} shards is slowed ${(slow * 100).toFixed(0)}% of the time. Fixes: hedged requests, deadlines that skip stragglers, and fewer, bigger shards.`;
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= News feed ================= */
  SD.register('nf-fanout', box => {
    const fig = SD.frame(box, 'Push, pull or hybrid fan-out', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Strategy</span><select id="s"><option value="push">Push (on write)</option><option value="pull">Pull (on read)</option><option value="hyb" selected>Hybrid (pull celebrities)</option></select></label>
      <label><span>Celebrity threshold (followers)<output id="o-t"></output></span><input type="range" id="t" min="3" max="7" step=".1" value="5"></label>
      <label><span>Accounts a user follows<output id="o-f"></output></span><input type="range" id="f" min="50" max="2000" step="50" value="300"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Cost comparison"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-w">0</b><span>feed-cache writes per second</span></div><div class="kpi"><b id="k-r">0</b><span>timelines read per feed load</span></div><div class="kpi hot"><b id="k-c">0</b><span>writes for one post by a 100M-follower star</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    // model: 500M DAU, 600 posts/s avg... use: posts/s 6,000, mean followers 200, follower distribution with a heavy tail
    function draw() {
      const s = $('s').value, T = 10 ** +$('t').value, F = +$('f').value;
      const posts = 6000, avgF = 200, celebShare = Math.min(.6, .1 + .1 * (7 - Math.log10(T))); // share of follower edges that point to celebrities
      const celebFollowed = Math.max(1, Math.round(F * .02 * (7 - Math.log10(T)) / 2));
      let w, r, star;
      if (s === 'push') { w = posts * avgF * 1.0 * 5; r = 1; star = 1e8; }
      else if (s === 'pull') { w = posts; r = F; star = 1; }
      else { w = posts * avgF * 5 * (1 - celebShare); r = 1 + celebFollowed; star = 1; }
      const max = Math.max(posts * avgF * 5, 1);
      const bar = (y, v, m, lab, col) => `<text x="30" y="${y + 16}" style="font:12px Inter;fill:var(--ink)">${lab}</text><rect x="230" y="${y}" width="${Math.max(2, Math.log10(1 + v) / Math.log10(1 + m) * 520)}" height="22" rx="3" fill="${col}"/>`;
      b.querySelector('svg').innerHTML = bar(20, w, max, 'Write cost (log scale)', 'var(--k-queue)') + bar(60, r, 2000, 'Read cost (log scale)', 'var(--k-db)') + bar(100, star, 1e8, 'Celebrity post (log scale)', '#e8251a');
      $('k-w').textContent = SD.fmt(Math.round(w)); $('k-r').textContent = SD.fmt(r); $('k-c').textContent = SD.fmt(star);
      $('o-t').textContent = ': ' + SD.fmt(Math.round(T)); $('o-f').textContent = ': ' + F;
      $('msg').textContent = s === 'push' ? 'Reads are one cache lookup, but every post is copied into every follower\'s feed, and a celebrity post means a hundred million writes.' : s === 'pull' ? 'Writes are cheap, but each feed load must fetch and merge timelines from every account followed: slow and expensive for the most common operation.' : 'Most authors push into followers\' cached feeds; posts from accounts above the threshold are pulled and merged at read time. Reads stay cheap and celebrity posts cost one write.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('nf-flow', box => SD.stepper(box, {
    title: 'Posting and reading a feed (hybrid)', h: 370,
    nodes: [
      { id: 'a', label: 'Author', kind: 'client', x: 80, y: 80, w: 110, badge: 'above' },
      { id: 'ps', label: 'Post service', kind: 'svc', x: 270, y: 80, w: 140, badge: 'above' },
      { id: 'pdb', label: 'Posts DB', kind: 'db', x: 480, y: 80, w: 130, h: 56, badge: 'above' },
      { id: 'q', label: 'Fan-out queue', kind: 'queue', x: 270, y: 210, w: 150 },
      { id: 'fw', label: 'Fan-out workers', sub: 'graph lookup', kind: 'svc', x: 480, y: 210, w: 160 },
      { id: 'fc', label: 'Feed cache', sub: 'list of post ids per user', kind: 'cache', x: 720, y: 210, w: 200 },
      { id: 'r', label: 'Reader', kind: 'client', x: 80, y: 320, w: 110, badge: 'below' },
      { id: 'fs', label: 'Feed service', sub: 'merge + rank', kind: 'svc', x: 480, y: 320, w: 160, badge: 'below' }
    ],
    edges: [['a', 'ps'], ['ps', 'pdb'], ['ps', 'q'], ['q', 'fw'], ['fw', 'fc'], ['r', 'fs'], ['fs', 'fc'], ['fs', 'pdb']],
    scenarios: [
      { name: 'Normal author posts', intro: 'Fan-out on write into followers\' cached feeds.', steps: [
        { from: 'a', to: 'ps', msg: 'POST photo + caption', text: 'Media goes to object storage first; the post references it.' },
        { from: 'ps', to: 'pdb', msg: 'store post 9001', text: 'The post is stored durably, sharded by author.' },
        { from: 'ps', to: 'q', msg: 'event: post 9001 by author 5', text: 'The write returns to the author now; fan-out happens asynchronously.' },
        { from: 'q', to: 'fw', msg: 'fetch 800 followers', text: 'Workers read the follower list from the social graph in pages.' },
        { from: 'fw', to: 'fc', msg: 'LPUSH 9001 into 800 feeds, trim to 500', res: true, state: { fc: '800 feeds updated' }, text: 'Each follower\'s feed list gets the post id (ids only, not content). Inactive users can be skipped and rebuilt on their next login.' }
      ] },
      { name: 'Reader opens app', intro: 'Merge the pushed feed with pulled celebrity posts, then rank.', steps: [
        { from: 'r', to: 'fs', msg: 'GET /feed', text: 'The reader asks for the first page.' },
        { from: 'fs', to: 'fc', msg: 'read my feed ids', text: 'One cache read gives the pushed post ids.' },
        { from: 'fs', to: 'pdb', msg: 'recent posts from 12 celebrities I follow', text: 'Posts by high-follower accounts were not pushed; they are fetched from those authors\' recent-post lists (heavily cached).' },
        { at: 'fs', msg: 'merge, rank, filter', text: 'Candidates are merged and ranked by a model (relationship, recency, engagement), with blocked or deleted posts filtered.' },
        { from: 'fs', to: 'pdb', msg: 'hydrate 20 posts', text: 'Post content, author names and counts are fetched in a batch, mostly from cache.' },
        { from: 'fs', to: 'r', msg: 'page 1 + cursor', res: true, text: 'The reader gets 20 posts and a cursor for the next page.' }
      ] }
    ]
  }));
}
