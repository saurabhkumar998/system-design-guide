/* Visuals for Arch 25 problems: load balancer, CDN, distributed cache. */
{
  /* ================= Load balancer ================= */
  SD.register('lbp-path', box => SD.stepper(box, {
    title: 'Inside a two-tier software load balancer', h: 360,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 180, w: 110 },
      { id: 'r', label: 'Edge router', sub: 'ECMP', kind: 'edge', x: 250, y: 180, w: 130 },
      { id: 'l1', label: 'L4 node A', sub: 'consistent hash', kind: 'edge', x: 440, y: 90, w: 150, badge: 'above' },
      { id: 'l2', label: 'L4 node B', sub: 'consistent hash', kind: 'edge', x: 440, y: 270, w: 150, badge: 'below' },
      { id: 'p', label: 'L7 proxy 3', sub: 'TLS, routing', kind: 'edge', x: 640, y: 180, w: 140, badge: 'above' },
      { id: 's', label: 'Backend', kind: 'svc', x: 800, y: 300, w: 110 }
    ],
    edges: [['c', 'r'], ['r', 'l1'], ['r', 'l2'], ['l1', 'p'], ['l2', 'p'], ['p', 's']],
    scenarios: [
      { name: 'New connection', intro: 'Packets of one connection must keep reaching the same proxy, even though any L4 node may receive them.', steps: [
        { from: 'c', to: 'r', msg: 'SYN to VIP 203.0.113.10', text: 'The client connects to one virtual IP. Every L4 node announces that IP to the router (BGP).' },
        { from: 'r', to: 'l1', msg: 'ECMP hash of 5-tuple', text: 'The router spreads packets across L4 nodes by hashing source and destination addresses and ports, so all packets of one connection go to the same node while the set of nodes is stable.' },
        { at: 'l1', msg: 'hash(5-tuple) → proxy 3', state: { l1: 'conn table: c → proxy 3' }, text: 'The L4 node picks a proxy with a consistent hash (Maglev hashing) of the 5-tuple and remembers the choice in a connection table.' },
        { from: 'l1', to: 'p', msg: 'encapsulated packet', text: 'It forwards the packet without terminating TCP. Replies can go straight back to the client (direct server return), so the L4 tier only carries the small inbound half.' },
        { from: 'p', to: 's', msg: 'HTTP request, least requests', res: true, text: 'The L7 proxy terminates TLS, reads the HTTP request and picks a backend per request.' }
      ] },
      { name: 'An L4 node dies', intro: 'Connections survive because every L4 node computes the same answer.', steps: [
        { at: 'l1', msg: 'node A fails', bad: true, state: { l1: 'DOWN' }, text: 'L4 node A crashes. Its BGP session drops and the router stops sending it traffic within seconds.' },
        { from: 'r', to: 'l2', msg: 'existing connection now here', text: 'Packets of connections that were on A now hash to B.' },
        { at: 'l2', msg: 'no conn entry: hash again → proxy 3', state: { l2: 'hash(5-tuple) → proxy 3' }, hot: ['l2'], text: 'B has never seen these connections, but because all nodes use the same consistent hash over the same proxy list, B picks proxy 3 too.' },
        { from: 'l2', to: 'p', msg: 'same proxy', res: true, text: 'The TCP connection continues unbroken. This is why Maglev-style balancers use consistent hashing rather than random or round robin at L4.' }
      ] },
      { name: 'Draining a proxy', intro: 'Removing a proxy for a deploy without cutting connections.', steps: [
        { at: 'p', msg: 'mark draining', state: { p: 'draining: no new conns' }, text: 'The control plane marks proxy 3 as draining.' },
        { at: 'l1', msg: 'new conns skip proxy 3', text: 'L4 nodes stop choosing it for new connections but keep existing entries in their connection tables.' },
        { at: 'p', msg: 'idle or 5 min timeout', res: true, state: { p: 'removed' }, text: 'When connections finish or a timeout passes, the proxy is removed and updated.' }
      ] }
    ]
  }));

  SD.register('lbp-capacity', box => {
    const fig = SD.frame(box, 'Load balancer fleet sizing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Peak requests per second<output id="o-q"></output></span><input type="range" id="q" min="4" max="7.5" step=".1" value="6"></label>
      <label><span>New TLS handshakes (share of requests)<output id="o-h"></output></span><input type="range" id="h" min="1" max="50" value="10"></label>
      <label><span>Average response size<output id="o-s"></output></span><input type="range" id="s" min="1" max="500" value="20"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-l7">0</b><span>L7 proxies (30k req/s, 3k handshakes/s each)</span></div><div class="kpi"><b id="k-bw">0</b><span>outbound bandwidth</span></div><div class="kpi"><b id="k-l4">0</b><span>L4 nodes (10 Gbit/s inbound each, DSR)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const Q = 10 ** +$('q').value, H = +$('h').value / 100, S = +$('s').value * 1024;
      const byReq = Q / 30000, byTls = Q * H / 3000, l7 = Math.ceil(Math.max(byReq, byTls) * 1.5);
      const bw = Q * S * 8, inb = Q * 1500 * 8, l4 = Math.max(2, Math.ceil(inb / 10e9 * 1.5));
      $('k-l7').textContent = l7; $('k-bw').textContent = SD.fmt(bw / 1e9) + ' Gbit/s'; $('k-l4').textContent = l4;
      $('o-q').textContent = ': ' + SD.fmt(Math.round(Q)); $('o-h').textContent = ': ' + $('h').value + '%'; $('o-s').textContent = ': ' + $('s').value + ' KB';
      $('msg').textContent = (byTls > byReq ? 'TLS handshakes, not request count, decide the L7 fleet size: keep connections alive and resume TLS sessions to cut them. ' : 'Request rate decides the L7 fleet size. ') + 'With direct server return, the L4 tier only carries small inbound packets, so a handful of nodes is enough. Fleet sizes include 50% headroom for a zone failure.';
    }
    b.addEventListener('input', draw); draw();
  });

  /* ================= CDN ================= */
  SD.register('cdn-hit', box => {
    const fig = SD.frame(box, 'Edge cache size vs hit ratio', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Catalogue size (objects)<output id="o-n"></output></span><input type="range" id="n" min="4" max="8" step=".1" value="7"></label>
      <label><span>Edge cache holds (objects)<output id="o-c"></output></span><input type="range" id="c" min="3" max="7" step=".1" value="5"></label>
      <label><span>Popularity skew (Zipf s)<output id="o-s"></output></span><input type="range" id="s" min="50" max="120" value="90"></label>
      <label class="chk" style="align-self:end"><input type="checkbox" id="sh" checked> Origin shield (holds 20× an edge)</label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Where requests are served"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-e">0</b><span>served by the edge</span></div><div class="kpi"><b id="k-s">0</b><span>served by the shield</span></div><div class="kpi hot"><b id="k-o">0</b><span>reach the origin</span></div></div>
      <p class="note">Requests follow a Zipf distribution: a few objects are extremely popular, with a long tail. An edge that holds the most popular objects catches most requests; an origin shield shared by many edges catches much of the tail, so the origin sees only a small share.</p>`;
    const $ = id => b.querySelector('#' + id);
    const H = (n, s) => { // generalised harmonic number approximation
      if (Math.abs(s - 1) < 1e-6) return Math.log(n) + 0.5772;
      return (n ** (1 - s) - 1) / (1 - s) + 0.5 + (s > 1 ? 0.6 : 0);
    };
    function draw() {
      const N = 10 ** +$('n').value, C = Math.min(N, 10 ** +$('c').value), s = +$('s').value / 100, sh = $('sh').checked;
      const hit = k => Math.min(1, H(Math.min(k, N), s) / H(N, s));
      const e = hit(C), sT = sh ? hit(Math.min(N, C * 20)) : e, sv = sT - e, o = 1 - sT;
      const W = 760, x0 = 30; let s2 = '';
      [[e, 'edge', 'var(--k-cache)'], [sv, 'shield', 'var(--k-db)'], [o, 'origin', '#e8251a']].reduce((x, [v, n, col]) => { const w = v * W; if (w > 0.5) s2 += `<rect x="${x}" y="60" width="${w}" height="60" fill="${col}"/>${w > 60 ? `<text x="${x + w / 2}" y="96" text-anchor="middle" style="font:600 13px Inter;fill:#fff">${n} ${(v * 100).toFixed(1)}%</text>` : ''}`; return x + w; }, x0);
      b.querySelector('svg').innerHTML = s2 + `<text x="30" y="40" style="font:12px Inter;fill:var(--mute)">Share of all requests</text>`;
      $('k-e').textContent = (e * 100).toFixed(1) + '%'; $('k-s').textContent = (sv * 100).toFixed(1) + '%'; $('k-o').textContent = (o * 100).toFixed(1) + '%';
      $('o-n').textContent = ': ' + SD.fmt(Math.round(N)); $('o-c').textContent = ': ' + SD.fmt(Math.round(C)); $('o-s').textContent = ': ' + s.toFixed(2);
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('cdn-purge', box => SD.stepper(box, {
    title: 'Routing a user and purging content', h: 340,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 170, w: 100 },
      { id: 'dns', label: 'CDN DNS', sub: 'or anycast', kind: 'edge', x: 260, y: 70, w: 140, badge: 'above' },
      { id: 'e', label: 'Edge PoP', sub: 'Chennai', kind: 'cache', x: 260, y: 270, w: 140, badge: 'below' },
      { id: 'cp', label: 'Control plane', sub: 'config + purge', kind: 'svc', x: 540, y: 70, w: 160, badge: 'above' },
      { id: 'sh', label: 'Shield', sub: 'Mumbai', kind: 'cache', x: 540, y: 270, w: 140, badge: 'below' },
      { id: 'o', label: 'Origin', kind: 'db', x: 780, y: 270, w: 120, h: 56 }
    ],
    edges: [['u', 'dns'], ['u', 'e'], ['e', 'sh'], ['sh', 'o'], ['cp', 'e'], ['cp', 'sh'], ['cp', 'dns']],
    scenarios: [
      { name: 'Pick an edge', intro: 'The CDN decides which point of presence should serve this user.', steps: [
        { from: 'u', to: 'dns', msg: 'resolve img.shop.com', text: 'The site\'s domain is a CNAME to the CDN. The CDN\'s DNS sees the resolver\'s location (or the EDNS client subnet).' },
        { at: 'dns', msg: 'nearest healthy PoP with capacity', hot: ['dns'], text: 'It combines live latency measurements, PoP health and load to pick an edge. With anycast, routing does this automatically.' },
        { from: 'dns', to: 'u', msg: 'IP of Chennai PoP, TTL 30 s', res: true, text: 'A short TTL lets the CDN move users quickly if a PoP fails.' },
        { from: 'u', to: 'e', msg: 'GET /p/123.jpg', text: 'The user connects to the edge, about 8 ms away.' }
      ] },
      { name: 'Purge a file', intro: 'A product photo was wrong and must disappear everywhere.', state: { e: 'has 123.jpg', sh: 'has 123.jpg' }, steps: [
        { from: 'o', to: 'cp', msg: 'POST /purge tag=product-123', text: 'The origin calls the purge API with a cache tag (surrogate key) instead of listing every URL and size variant.' },
        { from: 'cp', to: 'sh', msg: 'invalidate tag', state: { sh: 'purged' }, text: 'The control plane fans the purge out over its own messaging system to every shield and edge.' },
        { from: 'cp', to: 'e', msg: 'invalidate tag', state: { e: 'purged' }, text: 'Large CDNs complete global purges in seconds. Purge marks objects stale rather than deleting, so they can still be served if the origin is down.' },
        { from: 'u', to: 'e', msg: 'GET /p/123.jpg', text: 'The next request misses at the edge.' },
        { from: 'e', to: 'sh', msg: 'miss', text: 'The edge asks the shield, which also misses.' },
        { from: 'sh', to: 'o', msg: 'one fetch (collapsed)', res: true, state: { sh: 'new 123.jpg', e: 'new 123.jpg' }, text: 'The shield collapses simultaneous misses into one origin fetch, so a purge does not become an origin stampede.' }
      ] }
    ]
  }));

  /* ================= Distributed cache ================= */
  SD.register('dc-flow', box => SD.stepper(box, {
    title: 'A distributed cache cluster', h: 360,
    nodes: [
      { id: 'a', label: 'App server', sub: 'cache client', kind: 'svc', x: 100, y: 180, w: 150, badge: 'above' },
      { id: 'n1', label: 'Node 1', sub: 'primary slots 0–5460', kind: 'cache', x: 430, y: 60, w: 190, badge: 'above' },
      { id: 'n2', label: 'Node 2', sub: 'primary slots 5461–10922', kind: 'cache', x: 430, y: 180, w: 190 },
      { id: 'n3', label: 'Node 3', sub: 'primary slots 10923–16383', kind: 'cache', x: 430, y: 300, w: 190, badge: 'below' },
      { id: 'r2', label: 'Replica of node 2', kind: 'cache', x: 740, y: 180, w: 170, badge: 'above' }
    ],
    edges: [['a', 'n1'], ['a', 'n2'], ['a', 'n3'], ['n2', 'r2']],
    state: { a: 'slot map cached' },
    scenarios: [
      { name: 'Get and set', intro: 'The client routes each key straight to the node that owns it.', steps: [
        { at: 'a', msg: 'slot = CRC16("user:42") mod 16384 = 7012', text: 'The client library computes the key\'s slot and looks up the owner in its cached slot map.' },
        { from: 'a', to: 'n2', msg: 'GET user:42', text: 'One network hop to node 2, no proxy in between.' },
        { from: 'n2', to: 'a', msg: 'miss', text: 'A miss: the app reads the database (cache-aside).' },
        { from: 'a', to: 'n2', msg: 'SET user:42 … EX 3600', state: { n2: 'user:42 cached' }, text: 'It stores the value with a TTL.' },
        { from: 'n2', to: 'r2', msg: 'async replicate', state: { r2: 'user:42 cached' }, res: true, text: 'The primary streams writes to its replica asynchronously.' }
      ] },
      { name: 'Node fails', intro: 'Failover promotes a replica; clients refresh their slot map.', steps: [
        { at: 'n2', msg: 'node 2 crashes', bad: true, state: { n2: 'DOWN' }, text: 'Node 2 stops answering.' },
        { at: 'r2', msg: 'peers agree: promote', hot: ['r2'], state: { r2: 'PRIMARY slots 5461–10922' }, text: 'Other primaries notice through gossip; after a timeout a majority agrees and the replica is promoted. A few writes not yet replicated are lost, which is acceptable for a cache.' },
        { from: 'a', to: 'n2', msg: 'GET user:42 → error', bad: true, text: 'The client still has the old map and gets a connection error.' },
        { from: 'a', to: 'r2', msg: 'refresh map, retry', res: true, state: { a: 'slot map updated' }, text: 'It refreshes the slot map and retries against the new primary. Downtime for that third of the keys is a few seconds.' }
      ] },
      { name: 'Add a node', intro: 'Rebalancing moves slots, not every key.', steps: [
        { at: 'n1', msg: 'move slots 0–1364 to node 4', text: 'An operator adds node 4 and moves a quarter of each existing node\'s slots to it.' },
        { at: 'n1', msg: 'keys migrate in the background', state: { n1: 'migrating 0–1364' }, text: 'Keys in moving slots are copied in the background. A request for a key that has already moved gets an ASK redirect to the new node.' },
        { from: 'a', to: 'n1', msg: 'GET key in slot 700 → ASK node 4', res: true, text: 'Only about a quarter of keys move, unlike mod-N hashing where nearly every key would change owner and the cache would go cold.' }
      ] }
    ]
  }));

  SD.register('dc-size', box => {
    const fig = SD.frame(box, 'Distributed cache sizing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Hot items<output id="o-n"></output></span><input type="range" id="n" min="6" max="10" step=".1" value="8.3"></label>
      <label><span>Average value size<output id="o-v"></output></span><input type="range" id="v" min="100" max="20000" step="100" value="1000"></label>
      <label><span>Reads per second<output id="o-q"></output></span><input type="range" id="q" min="4" max="7.5" step=".1" value="6.3"></label>
      <label><span>Replicas per shard<output id="o-r"></output></span><input type="range" id="r" min="0" max="2" value="1"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-mem">0</b><span>memory incl. 30% overhead</span></div><div class="kpi"><b id="k-shm">0</b><span>shards for memory (64 GB usable each)</span></div><div class="kpi"><b id="k-shq">0</b><span>shards for throughput (100k ops/s each)</span></div><div class="kpi hot"><b id="k-tot">0</b><span>total nodes</span></div></div>
      <p class="note">The larger of the two shard counts wins. Replicas add availability and can serve reads, but multiply the memory bill.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = 10 ** +$('n').value, V = +$('v').value, Q = 10 ** +$('q').value, R = +$('r').value;
      const mem = N * (V + 80) * 1.3, shm = Math.ceil(mem / 64e9), shq = Math.ceil(Q / 100000 / (R ? 1 + R * .8 : 1)), sh = Math.max(shm, shq, 1);
      $('k-mem').textContent = SD.bytes(mem); $('k-shm').textContent = shm; $('k-shq').textContent = shq; $('k-tot').textContent = sh * (1 + R);
      $('o-n').textContent = ': ' + SD.fmt(Math.round(N)); $('o-v').textContent = ': ' + SD.bytes(V); $('o-q').textContent = ': ' + SD.fmt(Math.round(Q)); $('o-r').textContent = ': ' + R;
    }
    b.addEventListener('input', draw); draw();
  });
}
