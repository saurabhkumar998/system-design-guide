/* Visuals for more problems: mentions and tagging, thumbnail service, podcast delivery, bike sharing. */
{
  /* ================= Mentions and tagging ================= */
  SD.register('mt-parse', box => {
    const fig = SD.frame(box, 'Store mentions by id, not by name', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>Post text</span><input type="text" id="t" value="Great talk @asha and @ravi! #systemdesign #kafka" style="width:100%"></label>
      <label><span>Stored as</span><select id="m"><option value="id">Text + entities with user ids</option><option value="raw">Raw text with handles</option></select></label></div>
      <div class="inrow"><button class="vbtn" id="rn">@asha renames to @asha_codes</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="cols2"><div class="stage" style="padding:12px;align-content:start"><b>What is stored</b><pre id="st" style="font-size:12px;white-space:pre-wrap;margin:8px 0 0"></pre></div>
      <div class="stage" style="padding:12px;align-content:start"><b>What readers see</b><div id="out" style="margin-top:8px;font-size:15px;line-height:1.6"></div></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const users = { asha: 'u_1001', ravi: 'u_2002', meera: 'u_3003' };
    let names = { u_1001: 'asha', u_2002: 'ravi', u_3003: 'meera' }, renamed = false, stored = null;
    function parse(text) {
      const ents = []; const re = /([@#])([A-Za-z0-9_]+)/g; let m;
      while ((m = re.exec(text))) { if (m[1] === '@' && users[m[2]]) ents.push({ type: 'mention', start: m.index, end: m.index + m[0].length, user_id: users[m[2]] }); else if (m[1] === '#') ents.push({ type: 'hashtag', start: m.index, end: m.index + m[0].length, tag: m[2].toLowerCase() }); }
      return ents;
    }
    function render() {
      const text = $('t').value, byId = $('m').value === 'id';
      if (!stored || stored.text !== text) stored = { text, ents: parse(text) };
      $('st').textContent = 'text: ' + JSON.stringify(stored.text) + (byId ? '\nentities:\n' + stored.ents.map(e => '  ' + e.type + ' ' + e.start + '–' + e.end + ' → ' + (e.user_id || e.tag)).join('\n') : '');
      let html = '', last = 0;
      if (byId) {
        stored.ents.forEach(e => { html += SD.esc(text.slice(last, e.start)); html += e.type === 'mention' ? `<a style="color:var(--k-db);font-weight:600">@${names[e.user_id]}</a>` : `<a style="color:var(--k-queue);font-weight:600">#${e.tag}</a>`; last = e.end; });
        html += SD.esc(text.slice(last));
      } else {
        html = SD.esc(text).replace(/@([A-Za-z0-9_]+)/g, (s, h) => { const id = Object.keys(names).find(k => names[k] === h); return id ? `<a style="color:var(--k-db);font-weight:600">@${h}</a>` : `<span style="color:var(--red);text-decoration:line-through">@${h}</span>`; }).replace(/#([A-Za-z0-9_]+)/g, '<a style="color:var(--k-queue);font-weight:600">#$1</a>');
      }
      $('out').innerHTML = html;
      $('msg').textContent = !renamed ? 'Each @mention is resolved to a user id when the post is created; hashtags are normalised. Try renaming a user.' : byId ? 'The post still links to the right person and shows their new handle, because it stored the id and the position.' : 'The stored handle @asha no longer belongs to anyone (or worse, someone else could register it). Raw handles break on renames.';
    }
    $('rn').addEventListener('click', () => { names = { ...names, u_1001: 'asha_codes' }; renamed = true; render(); });
    $('reset').addEventListener('click', () => { names = { u_1001: 'asha', u_2002: 'ravi', u_3003: 'meera' }; renamed = false; render(); });
    b.addEventListener('input', render); render();
  });

  SD.register('mt-flow', box => SD.stepper(box, {
    title: 'Typing a mention, posting, notifying', h: 380, w: 880,
    nodes: [
      { id: 'c', label: 'Composer', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'ta', label: 'Mention typeahead', sub: 'people you know first', kind: 'svc', x: 300, y: 80, w: 190, badge: 'above' },
      { id: 'ps', label: 'Post service', sub: 'parse + resolve', kind: 'svc', x: 300, y: 300, w: 170, badge: 'below' },
      { id: 'db', label: 'Posts + mention index', kind: 'db', x: 580, y: 300, w: 200 },
      { id: 'q', label: 'Events', kind: 'queue', x: 580, y: 80, w: 110 },
      { id: 'n', label: 'Notifications', sub: 'privacy + limits', kind: 'svc', x: 800, y: 190, w: 160 }
    ],
    edges: [['c', 'ta'], ['c', 'ps'], ['ps', 'db'], ['ps', 'q'], ['q', 'n']],
    scenarios: [
      { name: 'Mention', intro: 'Suggest, resolve, store ids, notify.', steps: [
        { from: 'c', to: 'ta', msg: '@as (debounced)', text: 'Suggestions rank people the author interacts with first, then followees, then popular accounts matching the prefix.' },
        { from: 'ta', to: 'c', msg: 'Asha Rao @asha · Ashok @ashok_k', text: 'A per-user prefix index of contacts plus a global prefix index answer in milliseconds.' },
        { from: 'c', to: 'ps', msg: 'text + entities [{@ 12..17 → u_1001}]', text: 'The client sends the chosen user id with the position; the server re-validates.' },
        { at: 'ps', msg: 'check: can author mention u_1001? (blocked? private?)', text: 'Blocked users and users who restrict mentions are dropped from the entity list (the text stays).' },
        { from: 'ps', to: 'db', msg: 'store post + (user_id → post_id) mention rows', text: 'A mention index powers "posts mentioning me"; hashtags go to a tag index.' },
        { from: 'ps', to: 'q', msg: 'post.created with mentions', text: 'Notifications are asynchronous.' },
        { from: 'q', to: 'n', msg: 'notify u_1001 (dedupe, rate limit)', res: true, text: 'Limits stop spam (for example, at most 20 mentions per post, rate limits per author); edits notify only newly added people.' }
      ] }
    ]
  }));

  /* ================= Thumbnail service ================= */
  SD.register('th-lazy', box => {
    const fig = SD.frame(box, 'Generate every size up front, or on first request?', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Images uploaded per day<output id="o-n"></output></span><input type="range" id="n" min="5" max="8" step="0.25" value="7"></label>
      <label><span>Sizes and formats offered<output id="o-s"></output></span><input type="range" id="s" min="2" max="24" value="12"></label>
      <label><span>Share of variants ever requested<output id="o-r"></output></span><input type="range" id="r" min="5" max="100" step="5" value="25"></label>
      <label><span>Strategy</span><select id="m"><option value="eager">Eager: all variants at upload</option><option value="lazy">Lazy: on first request, then cache</option><option value="hyb">Hybrid: 3 common eagerly, rest lazily</option></select></label></div>
      <div class="kpis"><div class="kpi" id="kk-c"><b id="k-c">0</b><span>resize jobs per second</span></div><div class="kpi"><b id="k-st">0</b><span>new variant storage per day</span></div><div class="kpi" id="kk-l"><b id="k-l">0</b><span>first-view latency of a rare size</span></div></div>
      <p class="note">Most variants are never requested: an old photo might only ever be seen as a small thumbnail. Lazy generation saves compute and storage but makes the first request slower (and needs protection against floods of unusual sizes). Hybrid is common.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const N = 10 ** +$('n').value, S = +$('s').value, R = +$('r').value / 100, m = $('m').value, size = 60e3;
      let jobs, store, lat;
      if (m === 'eager') { jobs = N * S / 86400; store = N * S * size; lat = 40; }
      else if (m === 'lazy') { jobs = N * S * R / 86400; store = N * S * R * size; lat = 400; }
      else { jobs = N * (3 + (S - 3) * R) / 86400; store = N * (3 + (S - 3) * R) * size; lat = 400; }
      $('k-c').textContent = SD.fmt(Math.round(jobs)); $('kk-c').classList.toggle('hot', jobs > 5000);
      $('k-st').textContent = SD.bytes(store); $('k-l').textContent = lat + ' ms'; $('kk-l').classList.toggle('hot', lat > 200);
      $('o-n').textContent = ': ' + SD.fmt(Math.round(N)); $('o-s').textContent = ': ' + S; $('o-r').textContent = ': ' + Math.round(R * 100) + '%';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('th-flow', box => SD.stepper(box, {
    title: 'Serving /img/123?w=320&fmt=webp', h: 380, w: 880,
    nodes: [
      { id: 'c', label: 'Browser', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'cdn', label: 'CDN', kind: 'edge', x: 260, y: 190, w: 100 },
      { id: 'th', label: 'Thumbnail service', sub: 'resize workers', kind: 'svc', x: 470, y: 190, w: 180, badge: 'above' },
      { id: 'vc', label: 'Variant store', kind: 'cache', x: 720, y: 80, w: 150 },
      { id: 'orig', label: 'Originals', kind: 'db', x: 720, y: 300, w: 130 }
    ],
    edges: [['c', 'cdn'], ['cdn', 'th'], ['th', 'vc'], ['th', 'orig']],
    scenarios: [
      { name: 'First request', intro: 'A size nobody has asked for yet.', steps: [
        { from: 'c', to: 'cdn', msg: 'GET /img/123?w=320&fmt=webp', text: 'The URL fully describes the output, so it is a perfect cache key.' },
        { from: 'cdn', to: 'th', msg: 'miss → origin', text: 'Only the first request per edge (or per shield cache) reaches the service.' },
        { at: 'th', msg: 'validate: 320 is an allowed width ✓, URL signature ✓', text: 'Only a fixed set of sizes is allowed (or URLs are signed), otherwise attackers can request millions of unique sizes and burn CPU.' },
        { from: 'th', to: 'vc', msg: 'variant exists? no', text: 'Generated variants are stored so the work is done once.' },
        { from: 'th', to: 'orig', msg: 'fetch original (4 MB)', text: 'Decoding is the expensive part; large originals may have a pre-made mid-size master to resize from.' },
        { at: 'th', msg: 'decode → resize → sharpen → encode WebP (120 ms)', state: { th: 'done' }, text: 'Strip metadata, respect orientation, choose quality per format.' },
        { from: 'th', to: 'vc', msg: 'store variant', text: 'Next time the variant store answers directly.' },
        { from: 'cdn', to: 'c', msg: '200, Cache-Control: immutable, 1 year', res: true, text: 'Content never changes for a URL; a new image gets a new id.' }
      ] },
      { name: 'Viral image', intro: 'Thousands of edges miss at the same moment.', steps: [
        { from: 'cdn', to: 'th', msg: '3,000 concurrent misses for the same variant', bad: true, text: 'A post goes viral seconds after upload.' },
        { at: 'th', msg: 'single-flight: one generation, others wait on it', text: 'Request coalescing per variant key means one resize, not 3,000.' },
        { from: 'th', to: 'cdn', msg: 'same result to all waiters', res: true, text: 'An origin shield (one CDN tier in front of the origin) also collapses misses.' }
      ] }
    ]
  }));

  /* ================= Podcast delivery ================= */
  SD.register('pod-poll', box => {
    const fig = SD.frame(box, 'Keeping 4 million RSS feeds fresh', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Feeds tracked<output id="o-f"></output></span><input type="range" id="f" min="1" max="8" step="0.5" value="4"></label>
      <label><span>Poll interval<output id="o-i"></output></span><input type="range" id="i" min="0" max="5" value="2"></label>
      <label><span>Fetch method</span><select id="m"><option value="full">Full download each time</option><option value="cond">Conditional GET (ETag)</option><option value="push">Conditional GET + push</option></select></label></div>
      <div class="kpis"><div class="kpi"><b id="k-r">0</b><span>requests per second</span></div><div class="kpi" id="kk-b"><b id="k-b">0</b><span>bandwidth to download feeds</span></div><div class="kpi" id="kk-d"><b id="k-d">0</b><span>average delay before a new episode shows up</span></div></div>
      <p class="note">Feeds average 300 KB (long episode lists) and fewer than 5% change on a given day. Conditional requests return "304 Not Modified" with no body when nothing changed. Push pings let hosts announce changes, so polling can be slow for quiet feeds.</p>`;
    const $ = id => b.querySelector('#' + id), ivs = [[5, '5 min'], [15, '15 min'], [60, '1 h'], [180, '3 h'], [360, '6 h'], [1440, '1 day']];
    function draw() {
      const F = +$('f').value * 1e6, [I, lab] = ivs[+$('i').value], m = $('m').value, size = 300e3, changeShare = 0.05 / (1440 / I);
      const rps = F / (I * 60) * (m === 'push' ? 0.25 : 1);
      const bw = m === 'full' ? rps * size : rps * (changeShare * size + (1 - changeShare) * 400);
      const delay = m === 'push' ? 1 : I / 2;
      $('k-r').textContent = SD.fmt(Math.round(rps)); $('k-b').textContent = SD.bytes(bw * 8).replace('B', 'bit') + '/s';
      $('kk-b').classList.toggle('hot', bw * 8 > 5e9); $('k-d').textContent = delay < 60 ? Math.round(delay) + ' min' : (delay / 60).toFixed(1) + ' h';
      $('kk-d').classList.toggle('hot', delay > 60);
      $('o-f').textContent = ': ' + SD.fmt(F); $('o-i').textContent = ': ' + lab;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('pod-flow', box => SD.stepper(box, {
    title: 'From publish to playing on a phone', h: 400, w: 880,
    nodes: [
      { id: 'h', label: 'Podcast host', sub: 'RSS + audio', kind: 'edge', x: 100, y: 80, w: 150 },
      { id: 'cr', label: 'Feed crawler', sub: 'scheduler + fetchers', kind: 'svc', x: 340, y: 80, w: 180, badge: 'above' },
      { id: 'cat', label: 'Catalog', sub: 'shows, episodes, search', kind: 'db', x: 600, y: 80, w: 180 },
      { id: 'app', label: 'Listener app', kind: 'client', x: 340, y: 300, w: 140 },
      { id: 'cdn', label: 'Audio CDN', kind: 'edge', x: 100, y: 300, w: 130 },
      { id: 'pn', label: 'Push + sync', kind: 'svc', x: 600, y: 300, w: 150, badge: 'below' }
    ],
    edges: [['h', 'cr'], ['cr', 'cat'], ['cat', 'pn'], ['pn', 'app'], ['app', 'cdn'], ['cdn', 'h']],
    scenarios: [
      { name: 'New episode', intro: 'Open RSS: anyone can publish, we have to discover changes.', steps: [
        { from: 'h', to: 'cr', msg: 'WebSub ping: feed changed', text: 'Hosts that support push tell us immediately; others are polled on an adaptive schedule (busy feeds more often).' },
        { from: 'cr', to: 'h', msg: 'GET feed, If-None-Match: "abc"', text: 'Conditional request; a 304 costs almost nothing.' },
        { at: 'cr', msg: '200: parse, find new <item> by guid', state: { cr: 'episode 212' }, text: 'Episode identity is the guid; feeds are messy, so parsing is lenient and changes are diffed.' },
        { from: 'cr', to: 'cat', msg: 'upsert episode 212, audio URL, duration', text: 'The catalog is the searchable index of shows and episodes.' },
        { from: 'cat', to: 'pn', msg: 'subscribers of this show: 180K', text: 'Fan-out to subscribers\' devices: push a notification or a silent sync.' },
        { from: 'pn', to: 'app', msg: 'new episode, auto-download on Wi-Fi', text: 'Apps download in the background according to user settings.' },
        { from: 'app', to: 'cdn', msg: 'GET audio, Range: bytes=0-1048575', res: true, text: 'Range requests allow streaming, seeking and resuming. Audio is served from the host\'s CDN (or ours when we cache it).' }
      ] }
    ]
  }));

  /* ================= Bike sharing ================= */
  SD.register('bs-rebalance', box => {
    const fig = SD.frame(box, 'Morning commute empties some stations and fills others', 'Simulation');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Time of day<output id="o-h"></output></span><input type="range" id="h" min="6" max="11" step="0.25" value="6"></label>
      <label><span>Rebalancing trucks<output id="o-t"></output></span><input type="range" id="t" min="0" max="6" value="0"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Stations"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-e"><b id="k-e">0</b><span>empty stations (cannot rent)</span></div><div class="kpi" id="kk-f"><b id="k-f">0</b><span>full stations (cannot return)</span></div></div>
      <p class="note">Left: homes. Right: offices. Each circle is a station; the fill shows bikes out of 10 docks. Riders flow left to right in the morning. Trucks move bikes from full office stations back to empty home stations; operators also offer rider incentives for useful trips.</p>`;
    const $ = id => b.querySelector('#' + id);
    const st = Array.from({ length: 24 }, (_, i) => ({ x: 60 + (i % 8) * 100, y: 40 + Math.floor(i / 8) * 75, home: i % 8 < 4 }));
    function draw() {
      const H = +$('h').value, T = +$('t').value, flow = Math.max(0, Math.min(1, (H - 6.5) / 3)), fix = T * 0.06 * Math.min(1, (H - 6) / 2);
      let empty = 0, full = 0, svg = `<text x="200" y="225" text-anchor="middle" font-size="11" fill="#8a96a3">homes</text><text x="610" y="225" text-anchor="middle" font-size="11" fill="#8a96a3">offices</text>`;
      st.forEach((s, i) => {
        const jitter = ((i * 37) % 10) / 30, shift = Math.max(0, flow - fix) * (0.8 + jitter);
        let bikes = Math.round(s.home ? 7 - shift * 8 : 3 + shift * 8); bikes = Math.max(0, Math.min(10, bikes));
        if (bikes === 0) empty++; if (bikes === 10) full++;
        const col = bikes === 0 || bikes === 10 ? '#e8251a' : '#0f8b8d';
        svg += `<circle cx="${s.x}" cy="${s.y}" r="24" fill="none" stroke="#8a96a3" stroke-width="2"/><circle cx="${s.x}" cy="${s.y}" r="${Math.max(2, 24 * Math.sqrt(bikes / 10))}" fill="${col}" opacity="0.8"/><text x="${s.x}" y="${s.y + 4}" text-anchor="middle" font-size="11" fill="${bikes ? '#fff' : '#e8251a'}" font-weight="700">${bikes}</text>`;
      });
      for (let k = 0; k < T; k++) svg += `<text x="${410 + (k - T / 2) * 26}" y="200" text-anchor="middle" font-size="18">🚚</text>`;
      b.querySelector('svg').innerHTML = svg;
      $('k-e').textContent = empty; $('k-f').textContent = full; $('kk-e').classList.toggle('hot', empty > 2); $('kk-f').classList.toggle('hot', full > 2);
      const hh = Math.floor(H), mm = Math.round((H - hh) * 60); $('o-h').textContent = ': ' + hh + ':' + String(mm).padStart(2, '0'); $('o-t').textContent = ': ' + T;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('bs-flow', box => SD.stepper(box, {
    title: 'Unlocking a bike and ending a ride', h: 400, w: 880,
    nodes: [
      { id: 'app', label: 'Rider app', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'api', label: 'Trip service', kind: 'svc', x: 300, y: 190, w: 150, badge: 'above' },
      { id: 'geo', label: 'Station + bike index', sub: 'geo, availability', kind: 'cache', x: 560, y: 70, w: 200 },
      { id: 'iot', label: 'IoT gateway', sub: 'MQTT to locks', kind: 'edge', x: 560, y: 310, w: 160 },
      { id: 'lock', label: 'Smart lock', kind: 'client', x: 800, y: 310, w: 120 },
      { id: 'pay', label: 'Payments', kind: 'db', x: 800, y: 70, w: 120 }
    ],
    edges: [['app', 'api'], ['api', 'geo'], ['api', 'iot'], ['iot', 'lock'], ['api', 'pay'], ['app', 'lock']],
    scenarios: [
      { name: 'Ride', intro: 'A trip is a state machine: reserved, unlocking, riding, ended, paid.', steps: [
        { from: 'app', to: 'api', msg: 'bikes near me', text: 'A geo index of stations and free-floating bikes with live availability.' },
        { from: 'api', to: 'geo', msg: 'radius 500 m, available only', text: 'Availability is updated from lock events, so it is a few seconds behind.' },
        { from: 'app', to: 'api', msg: 'scan QR bike 4471 → unlock (idempotency key)', text: 'The server checks the rider (payment method, no unpaid trips) and creates the trip as "unlocking".' },
        { from: 'api', to: 'iot', msg: 'command unlock 4471, trip t_88', text: 'Commands go over a persistent connection (MQTT) to the lock\'s cellular modem.' },
        { from: 'iot', to: 'lock', msg: 'unlock', text: 'The lock opens and replies.' },
        { from: 'lock', to: 'api', msg: 'unlocked ✓ (via gateway)', text: 'Only on the lock\'s acknowledgement does the trip become "riding" and the clock start.' },
        { from: 'lock', to: 'api', msg: 'locked at station 12, GPS, battery 64%', text: 'Returning closes the trip from the lock event, even if the rider\'s phone is offline.' },
        { from: 'api', to: 'pay', msg: 'charge 23 minutes', res: true, text: 'Pricing runs on the trip record; payment retries are idempotent per trip.' }
      ] },
      { name: 'No signal', intro: 'Underground garages have no cellular coverage.', steps: [
        { from: 'api', to: 'iot', msg: 'unlock command', text: 'The lock does not answer.' },
        { at: 'iot', msg: 'timeout after 8 s', bad: true, text: 'Cellular is unavailable where the bike is parked.' },
        { from: 'api', to: 'app', msg: 'signed unlock token (bike, trip, expiry)', text: 'The server signs a short-lived token the lock can verify offline.' },
        { from: 'app', to: 'lock', msg: 'token over Bluetooth', res: true, text: 'The lock verifies the signature and opens; it uploads the trip events when it reconnects.' }
      ] }
    ]
  }));
}
