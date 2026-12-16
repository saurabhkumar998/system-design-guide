/* Visuals for Arch 75 problems: Reddit-style forum, short video feed, music streaming, image processing. */
{
  /* ================= Reddit-style forum ================= */
  SD.register('rf-hot', box => {
    const fig = SD.frame(box, '"Hot" ranking: votes count, age counts more', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Ranking</span><select id="m"><option value="hot">Hot: log of votes + recency</option><option value="top">Top: most votes</option><option value="new">New: newest first</option></select></label>
      <label><span>Clock<output id="o-t"></output></span><input type="range" id="t" min="0" max="48" value="0"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 250" role="img" aria-label="Ranked posts"></svg></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const posts = [
      { t: 'Launch photos from this morning', v: 4200, age: 10 }, { t: 'Ask: best way to learn Rust?', v: 380, age: 3 }, { t: 'Breaking: city announces new metro line', v: 90, age: 0.5 },
      { t: 'My weekend woodworking project', v: 1500, age: 6 }, { t: 'Megathread: match day discussion', v: 9000, age: 26 }, { t: 'Just posted, no votes yet', v: 1, age: 0.1 }
    ];
    const hot = (v, ageH) => Math.log10(Math.max(1, v)) - ageH * 3600 / 45000;
    function draw() {
      const T = +$('t').value, m = $('m').value;
      const rows = posts.map((p, i) => { const age = p.age + T, v = Math.round(p.v * (1 + Math.min(T, 24) / (p.age + 4) * (i === 2 ? 3 : 0.4))); return { ...p, i, age, v, score: m === 'hot' ? hot(v, age) : m === 'top' ? v : -age }; }).sort((a, c) => c.score - a.score);
      let s = '';
      rows.forEach((r, k) => { const y = 10 + k * 40;
        s += `<rect x="20" y="${y}" width="780" height="34" rx="6" fill="var(--panel2)"/><text x="34" y="${y + 22}" style="font:700 14px Inter;fill:var(--ink)">${k + 1}</text>
          <text x="64" y="${y + 15}" style="font:600 12px Inter;fill:var(--ink)">${SD.esc(r.t)}</text><text x="64" y="${y + 29}" style="font:11px Inter;fill:var(--mute)">${SD.fmt(r.v)} votes · ${r.age < 1 ? Math.round(r.age * 60) + ' min' : r.age.toFixed(0) + ' h'} old</text>
          <text x="785" y="${y + 22}" text-anchor="end" style="font:600 12px Inter;fill:var(--k-db)">${m === 'hot' ? 'hot ' + r.score.toFixed(2) : m === 'top' ? SD.fmt(r.v) : ''}</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('o-t').textContent = ': +' + T + ' h';
      $('msg').textContent = m === 'hot' ? 'Hot score = log10(votes) − age ÷ 12.5 hours. Ten times the votes buys 12.5 hours of freshness, so a strong new post overtakes yesterday\'s giant. Move the clock to watch the order change.'
        : m === 'top' ? 'Top favours old, huge posts forever: the front page would never change. Useful only with a time window (top of today, this week).'
        : 'New is fair but noisy: no quality signal at all.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('rf-flow', box => SD.stepper(box, {
    title: 'A vote and a front-page read', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 180, w: 100 },
      { id: 'api', label: 'API', kind: 'svc', x: 260, y: 180, w: 110 },
      { id: 'vs', label: 'Vote service', sub: 'one vote per user', kind: 'svc', x: 470, y: 80, w: 160, badge: 'above' },
      { id: 'k', label: 'Vote stream', kind: 'queue', x: 720, y: 80, w: 140, badge: 'above' },
      { id: 'rk', label: 'Ranker', sub: 'recompute scores', kind: 'svc', x: 720, y: 290, w: 150, badge: 'below' },
      { id: 'c', label: 'Listing cache', sub: 'sorted set per community', kind: 'cache', x: 470, y: 290, w: 200, badge: 'below' }
    ],
    edges: [['u', 'api'], ['api', 'vs'], ['vs', 'k'], ['k', 'rk'], ['rk', 'c'], ['api', 'c']],
    scenarios: [
      { name: 'Upvote', intro: 'Writes are cheap and asynchronous; rankings catch up in seconds.', steps: [
        { from: 'u', to: 'api', msg: 'upvote post 9 in r/space', text: 'The client updates the arrow and count at once (optimistic UI).' },
        { from: 'api', to: 'vs', msg: 'set vote(user 42, post 9) = +1', text: 'The vote table is keyed by (user, post), so voting twice just overwrites. The change (+1, or +2 when switching from a downvote) is what matters.' },
        { from: 'vs', to: 'k', msg: 'vote delta event', text: 'Deltas go to a stream partitioned by post id. Anti-abuse checks (vote rings, new accounts) run on this stream too.' },
        { from: 'k', to: 'rk', msg: 'batch deltas per post every few seconds', text: 'The ranker adds up deltas per post and recomputes the hot score, so a viral post isn\'t rewritten thousands of times a second.' },
        { from: 'rk', to: 'c', msg: 'ZADD r/space:hot 7.81 post9', res: true, text: 'Each community has sorted sets for hot, new and top. Only the top few thousand posts are kept.' }
      ] },
      { name: 'Read the front page', intro: 'Listings are precomputed; the read is a range query.', steps: [
        { from: 'u', to: 'api', msg: 'GET /r/space/hot?after=…', text: 'A logged-out read of a popular page is the same for everyone and is served from the CDN for a few seconds.' },
        { from: 'api', to: 'c', msg: 'ZREVRANGE r/space:hot 0 24', text: 'A logged-in read takes the ranked ids from the cache.' },
        { at: 'api', msg: 'hydrate posts, hide blocked, mark my votes', res: true, text: 'Post details come from a post cache; the user\'s own votes on these 25 posts are fetched in one batch.' }
      ] }
    ]
  }));

  /* ================= Short video feed ================= */
  SD.register('sv-prefetch', box => {
    const fig = SD.frame(box, 'Prefetching the next videos so swipes never stall', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Network speed<output id="o-n"></output></span><input type="range" id="n" min="0.5" max="20" step="0.5" value="2"></label>
      <label><span>Videos prefetched ahead<output id="o-k"></output></span><input type="range" id="k" min="0" max="5" value="1"></label>
      <label><span>Seconds prefetched of each<output id="o-s"></output></span><input type="range" id="s" min="0.5" max="10" step="0.5" value="1.5"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Simulate 500 swipes</button></div>
      <div class="stage" style="padding:0"><canvas width="780" height="90" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-st"><b id="k-st">0</b><span>swipes that stalled</span></div><div class="kpi"><b id="k-w">0</b><span>data downloaded but never watched</span></div><div class="kpi"><b id="k-d">0</b><span>average start delay</span></div></div>
      <p class="note">Each video is 1.5 Mbit/s. People skip most videos within 2 seconds and watch some to the end (up to 30 s). Prefetching makes starts instant, but every prefetched second of a skipped video is wasted data. Red marks are stalled swipes.</p>`;
    const $ = id => b.querySelector('#' + id);
    function run() {
      const net = +$('n').value, K = +$('k').value, S = +$('s').value, R = 1.5, N = 500;
      let stalls = 0, wasted = 0, delay = 0, bank = K * S * R; const marks = [];
      for (let i = 0; i < N; i++) {
        const watch = Math.random() < 0.6 ? 0.5 + Math.random() * 2 : 5 + Math.random() * 25;
        const pre = K ? Math.min(S, bank / K / R) : 0; bank -= pre * R;
        const d = pre >= 1 ? 0 : (1 - pre) * R / net;
        delay += d; if (d > 0.3) { stalls++; marks.push(i); }
        wasted += Math.max(0, pre - watch) * R / 8;
        bank = Math.min(K * S * R, bank + Math.max(0, watch * (net - R)));
      }
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      x.fillStyle = '#0f8b8d'; x.fillRect(0, 40, c.width, 10); x.fillStyle = '#e8251a'; marks.forEach(i => x.fillRect(i / N * c.width, 20, 2, 50));
      $('k-st').textContent = (stalls / N * 100).toFixed(0) + '%'; $('k-w').textContent = (wasted / N).toFixed(2) + ' MB per swipe'; $('k-d').textContent = (delay / N * 1000).toFixed(0) + ' ms';
      $('kk-st').classList.toggle('hot', stalls / N > 0.05);
      $('o-n').textContent = ': ' + (+$('n').value).toFixed(1) + ' Mbit/s'; $('o-k').textContent = ': ' + K; $('o-s').textContent = ': ' + (+$('s').value).toFixed(1) + ' s';
    }
    $('go').onclick = run; b.addEventListener('change', run); b.addEventListener('input', () => { $('o-n').textContent = ': ' + (+$('n').value).toFixed(1) + ' Mbit/s'; $('o-k').textContent = ': ' + $('k').value; $('o-s').textContent = ': ' + (+$('s').value).toFixed(1) + ' s'; }); run();
  });

  SD.register('sv-flow', box => SD.stepper(box, {
    title: 'Serving and learning from a swipe feed', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'App', sub: 'player + prefetch', kind: 'client', x: 80, y: 180, w: 130 },
      { id: 'fs', label: 'Feed service', kind: 'svc', x: 290, y: 80, w: 140, badge: 'above' },
      { id: 'cg', label: 'Candidate sources', sub: 'follows, trends, similar', kind: 'svc', x: 520, y: 80, w: 190, badge: 'above' },
      { id: 'rk', label: 'Ranker', sub: 'predict watch time', kind: 'svc', x: 760, y: 80, w: 150, badge: 'above' },
      { id: 'cdn', label: 'CDN', sub: 'video segments', kind: 'cache', x: 290, y: 300, w: 130, badge: 'below' },
      { id: 'ev', label: 'Events', sub: 'watch, skip, like', kind: 'queue', x: 520, y: 300, w: 150, badge: 'below' },
      { id: 'ft', label: 'Real-time features', kind: 'cache', x: 760, y: 300, w: 170, badge: 'below' }
    ],
    edges: [['app', 'fs'], ['fs', 'cg'], ['cg', 'rk'], ['app', 'cdn'], ['app', 'ev'], ['ev', 'ft'], ['ft', 'rk']],
    scenarios: [
      { name: 'Next batch of videos', intro: 'The feed is a ranking problem, refreshed every few swipes.', steps: [
        { from: 'app', to: 'fs', msg: 'GET /feed?cursor (8 left in buffer)', text: 'The app asks for more before it runs out, so the user never waits for the feed.' },
        { from: 'fs', to: 'cg', msg: 'gather ~2,000 candidates', text: 'Candidates come from many sources: accounts followed, trending in region, embeddings similar to recently liked videos, fresh uploads needing exposure.' },
        { from: 'cg', to: 'rk', msg: 'score each candidate', text: 'A model predicts watch time, completion, likes and shares for this user right now, using features updated seconds ago.' },
        { from: 'rk', to: 'fs', msg: 'top 10 after diversity + safety rules', text: 'Re-ranking enforces variety (not 5 cooking videos in a row), filters seen videos and applies policy.' },
        { from: 'fs', to: 'app', msg: '10 video ids + manifest URLs', text: 'The response lists video ids with CDN URLs for several bitrates.' },
        { from: 'app', to: 'cdn', msg: 'prefetch first 2 s of next 2 videos', res: true, text: 'The player prefetches the start of upcoming videos at a bitrate the network can sustain, so a swipe starts instantly.' }
      ] },
      { name: 'Learning in real time', intro: 'Every swipe is a label.', steps: [
        { from: 'app', to: 'ev', msg: 'watched 14 s of 15, looped, liked', text: 'Watch time and skips are the strongest signals; they are sent in small batches.' },
        { from: 'ev', to: 'ft', msg: 'update user interests and video stats', text: 'Stream jobs update the user\'s recent interests and each video\'s live engagement within seconds.' },
        { from: 'ft', to: 'rk', msg: 'next request sees the new interest', res: true, text: 'The next feed request already reflects what the user just enjoyed. Models are also retrained continuously on the event log.' }
      ] }
    ]
  }));

  /* ================= Music streaming ================= */
  SD.register('ms-cache', box => {
    const fig = SD.frame(box, 'Popularity makes caching music very effective', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Tracks cached per CDN edge<output id="o-e"></output></span><input type="range" id="e" min="3" max="7" step="0.1" value="5"></label>
      <label><span>Tracks cached on the phone<output id="o-p"></output></span><input type="range" id="p" min="0" max="3000" step="50" value="500"></label>
      <label><span>Plays per second<output id="o-r"></output></span><input type="range" id="r" min="10000" max="500000" step="10000" value="200000"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 120" role="img" aria-label="Where plays are served"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-ph">0</b><span>plays from phone cache</span></div><div class="kpi"><b id="k-eh">0</b><span>CDN edge hit rate (other plays)</span></div><div class="kpi"><b id="k-o">0</b><span>origin egress</span></div><div class="kpi"><b id="k-st">0</b><span>edge storage</span></div></div>
      <p class="note">Catalog of 100M tracks with Zipf-like popularity; tracks average 4 MB at 160 kbit/s. A listener's own repeats (their favourites) are very concentrated, so even a small phone cache serves many plays.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = 1e8, E = Math.round(10 ** +$('e').value), P = +$('p').value, R = +$('r').value;
      const edge = Math.min(0.99, Math.log(E) / Math.log(N) * 1.05), phone = P ? Math.min(0.7, 0.12 * Math.log(1 + P / 20)) : 0;
      const fromPhone = R * phone, fromEdge = (R - fromPhone) * edge, fromOrigin = R - fromPhone - fromEdge;
      const segs = [['Phone cache', fromPhone, 'var(--k-cache)'], ['CDN edge', fromEdge, 'var(--k-edge)'], ['Origin', fromOrigin, 'var(--red)']];
      let s = '', x = 30;
      segs.forEach(([l, v, col]) => { const w = v / R * 760; if (w > 0) { s += `<rect x="${x}" y="30" width="${w}" height="34" fill="${col}"/>`; if (w > 70) s += `<text x="${x + 8}" y="52" style="font:600 12px Inter;fill:#fff">${l} ${Math.round(v / R * 100)}%</text>`; } x += w; });
      s += `<text x="30" y="95" style="font:12px Inter;fill:var(--mute)">Share of ${SD.fmt(R)} plays per second, by where the audio comes from</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-ph').textContent = Math.round(phone * 100) + '%'; $('k-eh').textContent = Math.round(edge * 100) + '%'; $('k-o').textContent = SD.bytes(fromOrigin * 4e6 * 8).replace('B', 'bit') + '/s'; $('k-st').textContent = SD.bytes(E * 4e6);
      $('o-e').textContent = ': ' + SD.fmt(E); $('o-p').textContent = ': ' + P; $('o-r').textContent = ': ' + SD.fmt(R);
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ms-flow', box => SD.stepper(box, {
    title: 'Pressing play, and paying the artist', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'App', sub: 'player + cache', kind: 'client', x: 80, y: 180, w: 120 },
      { id: 'pb', label: 'Playback API', sub: 'rights, entitlement', kind: 'svc', x: 300, y: 80, w: 170, badge: 'above' },
      { id: 'meta', label: 'Catalog + rights', kind: 'db', x: 560, y: 80, w: 160, badge: 'above' },
      { id: 'cdn', label: 'CDN', sub: 'encrypted audio files', kind: 'cache', x: 300, y: 300, w: 160, badge: 'below' },
      { id: 'ev', label: 'Play events', kind: 'queue', x: 560, y: 300, w: 140, badge: 'below' },
      { id: 'roy', label: 'Royalty reporting', sub: 'batch, auditable', kind: 'db', x: 790, y: 300, w: 170, badge: 'below' }
    ],
    edges: [['app', 'pb'], ['pb', 'meta'], ['app', 'cdn'], ['app', 'ev'], ['ev', 'roy']],
    scenarios: [
      { name: 'Play a song', intro: 'Small control call, then bytes from the CDN or the phone.', steps: [
        { from: 'app', to: 'pb', msg: 'play track 7Hk2 (premium, India)', text: 'The app asks for permission and a location. The phone cache is checked first; a cached favourite plays with no network at all.' },
        { from: 'pb', to: 'meta', msg: 'licensed in IN? user plan?', text: 'Rights differ by country and date; the plan decides quality (e.g. 160 vs 320 kbit/s) and whether offline is allowed.' },
        { from: 'pb', to: 'app', msg: 'signed CDN URL + decryption key', text: 'The audio file is encrypted; the key is delivered separately and tied to the device (DRM).' },
        { from: 'app', to: 'cdn', msg: 'GET first 256 KB, then rest', state: { cdn: 'edge hit' }, text: 'Playback starts after the first chunk; the rest streams in the background. The app also prefetches the next track in the queue.' },
        { from: 'app', to: 'ev', msg: 'play start, 30 s mark, end', res: true, text: 'Play events are batched and sent, even after offline listening (queued on the phone).' }
      ] },
      { name: 'Royalties', intro: 'Counting plays is a money problem, so it is batch and exact.', steps: [
        { from: 'ev', to: 'roy', msg: 'daily: deduplicate, apply 30 s rule', text: 'Events are de-duplicated by event id; only plays over 30 seconds count; fraud (bot farms) is filtered.' },
        { at: 'roy', msg: 'join with rights holders per country', text: 'Each play is attributed to the labels, publishers and songwriters with shares for that territory.' },
        { at: 'roy', msg: 'monthly statements', res: true, text: 'Reports must be reproducible for audits, so the pipeline keeps raw events and versioned rules.' }
      ] }
    ]
  }));

  /* ================= Image processing ================= */
  SD.register('ip-variants', box => {
    const fig = SD.frame(box, 'Eager vs on-demand image variants', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Strategy</span><select id="m"><option value="eager">Eager: all at upload</option><option value="lazy" selected>On demand + cache</option></select></label>
      <label><span>Uploads per day<output id="o-u"></output></span><input type="range" id="u" min="100000" max="100000000" step="100000" value="20000000"></label>
      <label><span>Sizes × formats<output id="o-v"></output></span><input type="range" id="v" min="2" max="40" value="12"></label>
      <label><span>Share of images ever viewed in a given size<output id="o-f"></output></span><input type="range" id="f" min="1" max="100" value="15"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-s">0</b><span>variant storage added per day</span></div><div class="kpi"><b id="k-c">0</b><span>resize CPU per day</span></div><div class="kpi" id="kk-l"><b id="k-l">0</b><span>first view of a new size</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const eager = $('m').value === 'eager', U = +$('u').value, V = +$('v').value, F = +$('f').value / 100;
      const made = eager ? U * V : U * V * F, kb = 60;
      $('k-s').textContent = SD.bytes(made * kb * 1000); $('k-c').textContent = SD.fmt(Math.round(made * 0.08 / 3600)) + ' CPU-hours'; $('k-l').textContent = eager ? 'instant' : '+100 to 300 ms';
      $('kk-l').classList.toggle('hot', !eager);
      $('o-u').textContent = ': ' + SD.fmt(U); $('o-v').textContent = ': ' + V; $('o-f').textContent = ': ' + $('f').value + '%';
      $('msg').textContent = eager ? `Every upload makes all ${V} variants whether or not anyone looks at them. Simple and fast at read time, but most of the work and storage is wasted when only ${$('f').value}% are used, and adding a new size means reprocessing billions of old images.`
        : 'Only requested variants are generated, by an image proxy behind the CDN, then cached. New sizes need no backfill. The first viewer pays a little latency; pre-generate the 2 or 3 sizes every image needs (thumbnail, feed) at upload.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  SD.register('ip-flow', box => SD.stepper(box, {
    title: 'From upload to a resized image on the CDN', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'App', kind: 'client', x: 80, y: 180, w: 100 },
      { id: 'api', label: 'Upload API', kind: 'svc', x: 260, y: 80, w: 140, badge: 'above' },
      { id: 's3', label: 'Original store', sub: 'object storage', kind: 'db', x: 480, y: 80, w: 170, badge: 'above' },
      { id: 'q', label: 'Job queue', kind: 'queue', x: 720, y: 80, w: 130, badge: 'above' },
      { id: 'w', label: 'Workers', sub: 'decode, resize, scan', kind: 'svc', x: 720, y: 280, w: 160, badge: 'below' },
      { id: 'px', label: 'Image proxy', sub: 'on-demand variants', kind: 'svc', x: 480, y: 280, w: 160, badge: 'below' },
      { id: 'cdn', label: 'CDN', kind: 'cache', x: 260, y: 280, w: 110, badge: 'below' }
    ],
    edges: [['app', 'api'], ['app', 's3'], ['s3', 'q'], ['q', 'w'], ['w', 's3'], ['cdn', 'px'], ['px', 's3'], ['app', 'cdn']],
    scenarios: [
      { name: 'Upload', intro: 'Bytes go straight to storage; processing is asynchronous.', steps: [
        { from: 'app', to: 'api', msg: 'request upload (size, type)', text: 'The API checks quotas and returns a pre-signed URL. Large files use multipart, resumable uploads.' },
        { from: 'app', to: 's3', msg: 'PUT original via pre-signed URL', text: 'The image bytes bypass the app servers entirely.' },
        { from: 's3', to: 'q', msg: 'object-created event', text: 'Storage emits an event; a job is queued with the image id. Jobs are idempotent (output keys derived from input id + settings).' },
        { from: 'q', to: 'w', msg: 'process image 5512', text: 'Workers validate (real image? size limits?), strip location metadata, fix orientation, run safety checks, and make the 2 or 3 essential sizes.' },
        { from: 'w', to: 's3', msg: 'write thumb.webp, feed.webp', res: true, state: { s3: 'original + 2 variants' }, text: 'The post becomes visible once essential variants exist. A placeholder (blurred tiny preview) is shown meanwhile.' }
      ] },
      { name: 'New size requested', intro: 'Variants on demand, cached at the edge.', steps: [
        { from: 'app', to: 'cdn', msg: 'GET /img/5512?w=640&fmt=avif', text: 'URLs describe the transformation. Allowed sizes are a fixed list (or signed URLs) so attackers can\'t ask for millions of variants.' },
        { from: 'cdn', to: 'px', msg: 'miss → image proxy', text: 'The CDN misses the first time and asks the image proxy.' },
        { from: 'px', to: 's3', msg: 'read original, resize, encode', text: 'The proxy resizes in memory (tens of milliseconds) and stores the result for next time.' },
        { from: 'px', to: 'cdn', msg: '200 image/avif, cache 1 year', res: true, text: 'The CDN caches it; every later viewer gets an edge hit. Content-addressed URLs make cache invalidation unnecessary.' }
      ] }
    ]
  }));
}
