/* Visuals for more problems: Twitter timeline, photo sharing feed, stories, follower system. */
{
  /* ================= Twitter timeline ================= */
  SD.register('tt-cache', box => {
    const fig = SD.frame(box, 'Sizing the home timeline cache', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Registered users<output id="o-u"></output></span><input type="range" id="u" min="100" max="1000" step="50" value="500"></label>
      <label><span>Keep timelines for users active in the last<output id="o-a"></output></span><input type="range" id="a" min="0" max="4" value="2"></label>
      <label><span>Tweets kept per timeline<output id="o-n"></output></span><input type="range" id="n" min="100" max="1600" step="100" value="800"></label>
      <label><span>Replicas of each timeline<output id="o-r"></output></span><input type="range" id="r" min="1" max="3" value="3"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 80" role="img" aria-label="Memory bar"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-m"><b id="k-m">0</b><span>cache memory</span></div><div class="kpi"><b id="k-s">0</b><span>servers at 256 GB each</span></div><div class="kpi"><b id="k-c">0</b><span>users whose timeline is rebuilt on return</span></div></div>
      <p class="note">Each timeline entry is just a tweet id, author id and flags (about 20 bytes); the tweet itself lives elsewhere. Users who have not visited recently get no fan-out; when they come back, their timeline is rebuilt by pulling from the accounts they follow.</p>`;
    const $ = id => b.querySelector('#' + id), act = [[1, 0.25, '1 day'], [7, 0.4, '7 days'], [30, 0.55, '30 days'], [90, 0.65, '90 days'], [365, 0.8, '1 year']];
    function draw() {
      const U = +$('u').value * 1e6, [, frac, lab] = act[+$('a').value], N = +$('n').value, R = +$('r').value;
      const bytes = U * frac * N * 20 * R * 1.3, servers = Math.ceil(bytes / 256e9);
      let svg = '', w = Math.min(780, bytes / 200e12 * 780);
      svg += `<rect x="20" y="20" width="780" height="30" rx="4" fill="#8a96a3" opacity="0.15"/><rect x="20" y="20" width="${Math.max(3, w)}" height="30" rx="4" fill="${bytes > 100e12 ? '#e8251a' : '#0f8b8d'}"/>`;
      svg += `<text x="20" y="70" font-size="11" fill="#8a96a3">0</text><text x="800" y="70" text-anchor="end" font-size="11" fill="#8a96a3">200 TB</text>`;
      b.querySelector('svg').innerHTML = svg;
      $('k-m').textContent = SD.bytes(bytes); $('kk-m').classList.toggle('hot', bytes > 100e12);
      $('k-s').textContent = SD.fmt(servers); $('k-c').textContent = SD.fmt(Math.round(U * (1 - frac)));
      $('o-u').textContent = ': ' + SD.fmt(U); $('o-a').textContent = ': ' + lab; $('o-n').textContent = ': ' + N; $('o-r').textContent = ': ' + R;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('tt-flow', box => SD.stepper(box, {
    title: 'A tweet reaches home timelines', h: 400, w: 880,
    nodes: [
      { id: 'a', label: 'Author', sub: '2K followers', kind: 'client', x: 80, y: 80, w: 130 },
      { id: 'tw', label: 'Tweet service', kind: 'svc', x: 300, y: 80, w: 150, badge: 'above' },
      { id: 'st', label: 'Tweet store', kind: 'db', x: 540, y: 80, w: 140 },
      { id: 'fo', label: 'Fan-out workers', kind: 'queue', x: 300, y: 260, w: 160 },
      { id: 'tc', label: 'Timeline cache', sub: 'list of ids per user', kind: 'cache', x: 560, y: 260, w: 180, badge: 'below' },
      { id: 'r', label: 'Reader', kind: 'client', x: 800, y: 170, w: 110 }
    ],
    edges: [['a', 'tw'], ['tw', 'st'], ['tw', 'fo'], ['fo', 'tc'], ['r', 'tc'], ['r', 'st']],
    scenarios: [
      { name: 'Normal author', intro: 'Push to active followers\' timelines.', steps: [
        { from: 'a', to: 'tw', msg: 'POST tweet', text: 'The tweet gets a time-ordered id (Snowflake-style) so ids sort by time.' },
        { from: 'tw', to: 'st', msg: 'store tweet 1790…', text: 'The tweet is durable before any fan-out.' },
        { from: 'tw', to: 'fo', msg: 'fan-out job: tweet id, author', text: 'Fan-out is asynchronous; the author sees success immediately.' },
        { at: 'fo', msg: 'followers (paged) ∩ active users = 1,100', text: 'Followers who have not been active recently are skipped.' },
        { from: 'fo', to: 'tc', msg: 'LPUSH + LTRIM 800 on 1,100 timelines', text: 'Each timeline is a capped list of ids, replicated a few times.' },
        { from: 'r', to: 'tc', msg: 'read top 50 ids', text: 'Reading a timeline is one cache read…' },
        { from: 'r', to: 'st', msg: 'multi-get 50 tweets (+ authors)', res: true, text: '…plus a batched lookup of the tweet bodies, which are heavily cached.' }
      ] },
      { name: 'Celebrity', intro: 'Pull at read time instead of 100M writes.', steps: [
        { from: 'a', to: 'tw', msg: 'celebrity with 100M followers tweets', text: 'Pushing would mean 100M list writes for one tweet.' },
        { at: 'fo', msg: 'skip fan-out (above threshold)', text: 'Celebrity tweets are only stored on the author\'s own timeline.' },
        { from: 'r', to: 'tc', msg: 'read my timeline + list of celebrities I follow', text: 'The reader\'s timeline holds tweets from normal accounts.' },
        { from: 'r', to: 'st', msg: 'recent tweets of 12 followed celebrities', text: 'These are hot and cached everywhere.' },
        { at: 'r', msg: 'merge by id (time), rank, return', res: true, text: 'The merge costs a little read time and saves enormous write amplification.' }
      ] }
    ]
  }));

  /* ================= Photo sharing feed ================= */
  SD.register('ps-rank', box => {
    const fig = SD.frame(box, 'Chronological versus ranked feed', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Weight: closeness to the poster<output id="o-a"></output></span><input type="range" id="a" min="0" max="10" value="6"></label>
      <label><span>Weight: early engagement<output id="o-e"></output></span><input type="range" id="e" min="0" max="10" value="4"></label>
      <label><span>Weight: freshness<output id="o-f"></output></span><input type="range" id="f" min="0" max="10" value="5"></label></div>
      <div class="cols2"><div class="stage" style="padding:10px"><b>Chronological</b><ol id="chron" style="margin:8px 0 0;padding-left:20px;font-size:14px"></ol></div>
      <div class="stage" style="padding:10px"><b>Ranked</b><ol id="rank" style="margin:8px 0 0;padding-left:20px;font-size:14px"></ol></div></div>
      <p class="note">Each post has a predicted value from signals: how often you interact with the poster, how well the post is doing, and how new it is. The feed sorts by a weighted score. Real systems learn these weights by predicting actions (like, comment, save, share) per user.</p>`;
    const $ = id => b.querySelector('#' + id);
    const P = [
      { n: 'Brand you follow: new product', h: 0.3, a: 0.1, e: 0.5 },
      { n: 'Best friend: holiday photos', h: 5, a: 0.95, e: 0.6 },
      { n: 'Acquaintance: lunch', h: 1, a: 0.2, e: 0.1 },
      { n: 'Sister: new puppy', h: 9, a: 0.9, e: 0.9 },
      { n: 'Photographer: sunset', h: 3, a: 0.3, e: 0.95 },
      { n: 'Old classmate: wedding', h: 14, a: 0.5, e: 0.85 }
    ];
    function draw() {
      const wa = +$('a').value, we = +$('e').value, wf = +$('f').value;
      const sc = p => wa * p.a + we * p.e + wf * Math.exp(-p.h / 8);
      $('chron').innerHTML = P.slice().sort((x, y) => x.h - y.h).map(p => `<li>${p.n} <span style="color:var(--mute)">${p.h < 1 ? Math.round(p.h * 60) + ' min' : p.h + ' h'}</span></li>`).join('');
      $('rank').innerHTML = P.slice().sort((x, y) => sc(y) - sc(x)).map(p => `<li>${p.n} <span style="color:var(--mute)">${sc(p).toFixed(1)}</span></li>`).join('');
      $('o-a').textContent = ': ' + wa; $('o-e').textContent = ': ' + we; $('o-f').textContent = ': ' + wf;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ps-flow', box => SD.stepper(box, {
    title: 'Posting a photo and building a feed', h: 400, w: 880,
    nodes: [
      { id: 'app', label: 'App', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Post service', kind: 'svc', x: 280, y: 80, w: 150, badge: 'above' },
      { id: 'obj', label: 'Object storage', sub: 'originals', kind: 'db', x: 280, y: 300, w: 160 },
      { id: 'proc', label: 'Media processing', sub: 'resize, encode, scan', kind: 'svc', x: 520, y: 300, w: 180, badge: 'below' },
      { id: 'cdn', label: 'CDN', kind: 'edge', x: 780, y: 300, w: 100 },
      { id: 'feed', label: 'Feed service', sub: 'candidates + ranking', kind: 'svc', x: 560, y: 80, w: 180, badge: 'above' }
    ],
    edges: [['app', 'api'], ['app', 'obj'], ['obj', 'proc'], ['proc', 'cdn'], ['api', 'feed'], ['feed', 'app'], ['cdn', 'app']],
    scenarios: [
      { name: 'Post', intro: 'Upload bytes directly to storage, metadata to the service.', steps: [
        { from: 'app', to: 'api', msg: 'create post draft → upload URL', text: 'The service returns a pre-signed URL so large bytes skip the app servers.' },
        { from: 'app', to: 'obj', msg: 'PUT photo (resumable chunks)', text: 'On flaky mobile networks, resumable uploads continue where they stopped.' },
        { from: 'obj', to: 'proc', msg: 'object created event', text: 'Processing creates sizes (thumbnail to full screen), modern formats, strips location metadata if asked, and scans for abuse.' },
        { from: 'proc', to: 'cdn', msg: 'variants ready', text: 'Variants are immutable, cached at the edge.' },
        { from: 'app', to: 'api', msg: 'publish post (caption, tags)', text: 'The post becomes visible once media is ready.' },
        { from: 'api', to: 'feed', msg: 'post.created → push to followers\' candidate lists', res: true, text: 'Like a timeline, candidates are fanned out to active followers (pulled for very large accounts).' }
      ] },
      { name: 'Open feed', intro: 'Rank a few hundred candidates in milliseconds.', steps: [
        { from: 'app', to: 'feed', msg: 'GET feed', text: 'The feed service collects candidates: followed accounts\' recent posts plus some recommendations.' },
        { at: 'feed', msg: 'score 500 candidates, mix, dedupe seen', state: { feed: 'ranked' }, text: 'A model predicts actions per post; rules add diversity and remove posts already seen.' },
        { from: 'feed', to: 'app', msg: 'first 10 posts + next cursor', text: 'Pages are served from the ranked list; the app prefetches the next page.' },
        { from: 'cdn', to: 'app', msg: 'right-size image for this screen', res: true, text: 'The app picks the variant matching its screen and network.' }
      ] }
    ]
  }));

  /* ================= Stories ================= */
  SD.register('st-life', box => {
    const fig = SD.frame(box, 'The 24-hour life of a story', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Hours since posting<output id="o-h"></output></span><input type="range" id="h" min="0" max="30" step="0.5" value="3"></label>
      <label><span>Poster's followers<output id="o-f"></output></span><input type="range" id="f" min="2" max="7" step="0.5" value="3"></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="150" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi"><b id="k-v">0</b><span>views so far</span></div><div class="kpi"><b id="k-s">-</b><span>state</span></div><div class="kpi"><b id="k-w">0</b><span>"seen" records written</span></div></div>
      <p class="note">Most views happen in the first few hours, while followers open the app. At 24 hours the story stops being served; the media is deleted or moved to the owner's private archive. "Seen" state is per viewer and per story, which is a lot of small writes, so it also expires.</p>`;
    const $ = id => b.querySelector('#' + id);
    const cum = h => 1 - Math.exp(-h / 3.5);
    function draw() {
      const H = +$('h').value, F = 10 ** +$('f').value, reach = 0.45;
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const X = h => 40 + h / 30 * 720;
      x.fillStyle = 'rgba(15,139,141,0.15)'; x.fillRect(X(0), 10, X(24) - X(0), 120);
      x.fillStyle = 'rgba(138,150,163,0.15)'; x.fillRect(X(24), 10, X(30) - X(24), 120);
      x.strokeStyle = '#2f5fd0'; x.lineWidth = 2; x.beginPath();
      for (let h = 0; h <= 24; h += 0.25) { const r = Math.exp(-h / 3.5); h ? x.lineTo(X(h), 130 - r * 110) : x.moveTo(X(h), 130 - r * 110); } x.stroke();
      x.strokeStyle = '#e8251a'; x.beginPath(); x.moveTo(X(H), 5); x.lineTo(X(H), 135); x.stroke();
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('views per hour', 46, 22); x.fillText('0 h', 40, 146); x.fillText('24 h: expires', X(24) - 30, 146); x.fillText('30 h', 735, 146);
      const v = H >= 24 ? F * reach * cum(24) : F * reach * cum(H);
      $('k-v').textContent = SD.fmt(Math.round(v)); $('k-w').textContent = SD.fmt(Math.round(v));
      $('k-s').textContent = H < 0.05 ? 'uploading, processing' : H < 24 ? 'live, served from CDN' : 'expired: archived privately';
      $('o-h').textContent = ': ' + H + ' h'; $('o-f').textContent = ': ' + SD.fmt(Math.round(F));
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('st-flow', box => SD.stepper(box, {
    title: 'Building the stories tray', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'Viewer app', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'tray', label: 'Tray service', kind: 'svc', x: 300, y: 190, w: 140, badge: 'above' },
      { id: 'act', label: 'Active stories index', sub: 'author → story ids, TTL', kind: 'cache', x: 560, y: 70, w: 210 },
      { id: 'seen', label: 'Seen state', sub: 'viewer → seen ids, TTL', kind: 'cache', x: 560, y: 190, w: 190 },
      { id: 'rank', label: 'Ranking', kind: 'svc', x: 560, y: 310, w: 130 },
      { id: 'cdn', label: 'CDN', kind: 'edge', x: 800, y: 190, w: 100 }
    ],
    edges: [['app', 'tray'], ['tray', 'act'], ['tray', 'seen'], ['tray', 'rank'], ['app', 'cdn']],
    scenarios: [
      { name: 'Open tray', intro: 'Who has stories, which are new to me, in what order.', steps: [
        { from: 'app', to: 'tray', msg: 'GET tray', text: 'The tray at the top of the app shows people with active stories.' },
        { from: 'tray', to: 'act', msg: 'which of my 400 followees have active stories?', text: 'An index of active stories per author, entries expiring 24 h after posting; a pull model works because the set is small and short-lived.' },
        { from: 'tray', to: 'seen', msg: 'which of those have I already seen?', text: 'Seen state per viewer, expiring with the stories.' },
        { from: 'tray', to: 'rank', msg: 'order: unseen first, then closeness', text: 'People you interact with most come first.' },
        { from: 'tray', to: 'app', msg: '35 avatars with rings, first stories\' URLs', text: 'The first few stories are prefetched so tapping plays instantly.' },
        { from: 'cdn', to: 'app', msg: 'story media (short video or photo)', res: true, text: 'Media comes from the CDN; the app marks each story seen as it plays, batched to the server.' }
      ] }
    ]
  }));

  /* ================= Follower system ================= */
  SD.register('fol-shard', box => {
    const fig = SD.frame(box, 'One follow, two directions', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Storage layout</span><select id="m"><option value="one">One table, sharded by follower</option><option value="two">Two tables, one per direction</option></select></label>
      <label><span>Query</span><select id="q"><option value="following">Who does Asha follow?</option><option value="followers">Who follows Asha? (2M followers)</option><option value="check">Does Ravi follow Asha?</option><option value="write">Ravi follows Asha</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Shards"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-s"><b id="k-s">0</b><span>shards touched (of 16)</span></div><div class="kpi"><b id="k-w">0</b><span>writes per follow</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const two = $('m').value === 'two', q = $('q').value, S = 16;
      let hit = [], hit2 = [], msg = '';
      if (q === 'following') { hit = [3]; msg = 'Asha\'s outgoing edges are all on her shard: one lookup in either layout.'; }
      if (q === 'check') { hit = [9]; msg = 'Look up the edge on Ravi\'s shard: one lookup.'; }
      if (q === 'followers') { if (two) { hit2 = [3]; msg = 'The reverse table is sharded by followee, so Asha\'s followers are together (paged, since there are 2M).'; } else { hit = Array.from({ length: S }, (_, i) => i); msg = 'With only the follower-sharded table, finding Asha\'s followers means asking every shard: a scatter-gather on every profile view.'; } }
      if (q === 'write') { hit = [9]; if (two) { hit2 = [3]; msg = 'Two writes on different shards. Do them reliably: write the primary edge, then update the reverse table from an outbox or change stream, with retries.'; } else msg = 'One write, but reads of followers are expensive.'; }
      let svg = `<text x="20" y="20" font-size="11" fill="#8a96a3">following table (by follower)</text>`;
      for (let i = 0; i < S; i++) svg += `<rect x="${20 + i * 49}" y="28" width="44" height="34" rx="5" fill="${hit.includes(i) ? '#2f5fd0' : '#8a96a3'}" opacity="${hit.includes(i) ? 1 : 0.25}"/>`;
      if (two) { svg += `<text x="20" y="92" font-size="11" fill="#8a96a3">followers table (by followee)</text>`; for (let i = 0; i < S; i++) svg += `<rect x="${20 + i * 49}" y="100" width="44" height="34" rx="5" fill="${hit2.includes(i) ? '#0f8b8d' : '#8a96a3'}" opacity="${hit2.includes(i) ? 1 : 0.25}"/>`; }
      b.querySelector('svg').innerHTML = svg;
      const n = hit.length + hit2.length; $('k-s').textContent = n; $('kk-s').classList.toggle('hot', n > 2);
      $('k-w').textContent = two ? '2 (+ counters)' : '1 (+ counters)'; $('msg').textContent = msg;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('fol-flow', box => SD.stepper(box, {
    title: 'Following someone, reliably', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Ravi', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Graph service', kind: 'svc', x: 280, y: 190, w: 150, badge: 'above' },
      { id: 'fw', label: 'Following shard (Ravi)', sub: 'edge + outbox', kind: 'db', x: 520, y: 80, w: 200 },
      { id: 'cdc', label: 'Change stream', kind: 'queue', x: 520, y: 300, w: 150 },
      { id: 'fr', label: 'Followers shard (Asha)', kind: 'db', x: 780, y: 80, w: 190 },
      { id: 'side', label: 'Counters, notifications, feed', kind: 'svc', x: 780, y: 300, w: 200, badge: 'below' }
    ],
    edges: [['u', 'api'], ['api', 'fw'], ['fw', 'cdc'], ['cdc', 'fr'], ['cdc', 'side']],
    scenarios: [
      { name: 'Follow', intro: 'Primary write, then derived writes from a stream.', steps: [
        { from: 'u', to: 'api', msg: 'POST follow asha', text: 'Idempotent: following twice is the same as once.' },
        { from: 'api', to: 'fw', msg: 'INSERT (ravi → asha) IF NOT EXISTS + outbox row, one transaction', text: 'The source-of-truth edge and an outbox record commit together on Ravi\'s shard.' },
        { from: 'api', to: 'u', msg: '200 following', text: 'Ravi sees the change immediately (read-your-writes from his shard).' },
        { from: 'fw', to: 'cdc', msg: 'follow event (ravi, asha, ts)', text: 'A relay or change data capture publishes the event.' },
        { from: 'cdc', to: 'fr', msg: 'upsert (asha ← ravi)', text: 'The reverse edge is applied idempotently; it may lag by a second.' },
        { from: 'cdc', to: 'side', msg: 'asha.followers +1, notify asha, backfill Ravi\'s feed', res: true, text: 'Counters are approximate in real time and reconciled periodically; notifications are batched for popular users.' }
      ] },
      { name: 'Follow then unfollow fast', intro: 'Order matters for the derived table.', steps: [
        { from: 'u', to: 'api', msg: 'follow, then unfollow 1 s later', text: 'Two events for the same edge.' },
        { at: 'cdc', msg: 'events partitioned by (follower, followee)', text: 'Same-edge events stay in order in one partition.' },
        { from: 'cdc', to: 'fr', msg: 'apply only if event ts > stored ts', res: true, text: 'Version checks make replays and reordering safe: the final state is "not following".' }
      ] }
    ]
  }));
}
