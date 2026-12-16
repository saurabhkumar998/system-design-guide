/* Visuals for Arch 50 problems: OAuth/SSO, content moderation, fraud detection, A/B testing, LLM chat app. */
{
  /* ================= Auth, OAuth, SSO ================= */
  SD.register('sso-flow', box => SD.stepper(box, {
    title: 'Sign in with SSO: OAuth 2.0 authorisation code + PKCE + OpenID Connect', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Browser', kind: 'client', x: 90, y: 190, w: 120 },
      { id: 'app', label: 'Payroll app', sub: 'client', kind: 'svc', x: 330, y: 80, w: 150, badge: 'above' },
      { id: 'idp', label: 'Identity provider', sub: 'login, MFA, tokens', kind: 'edge', x: 600, y: 190, w: 190 },
      { id: 'api', label: 'Payroll API', sub: 'resource server', kind: 'svc', x: 330, y: 300, w: 160, badge: 'below' },
      { id: 'jwks', label: 'Signing keys', sub: 'JWKS, cached', kind: 'cache', x: 790, y: 330, w: 150, badge: 'below' }
    ],
    edges: [['u', 'app'], ['u', 'idp'], ['app', 'idp'], ['app', 'api'], ['api', 'jwks']],
    scenarios: [
      { name: 'First sign-in', intro: 'The app never sees the password.', steps: [
        { from: 'u', to: 'app', msg: 'open payroll.example', text: 'No session yet. The app creates a random state value and a PKCE code verifier, keeping a hash of it (the challenge).' },
        { from: 'app', to: 'u', msg: '302 to IdP /authorize (challenge, state)', text: 'The browser is redirected to the identity provider with client id, scopes, redirect URI, state and code challenge.' },
        { from: 'u', to: 'idp', msg: 'password + MFA', state: { idp: 'IdP session cookie set' }, text: 'The user signs in at the IdP only. The IdP sets its own session cookie: this is what makes single sign-on work later.' },
        { from: 'idp', to: 'u', msg: '302 back with one-time code', text: 'The IdP redirects back to the registered redirect URI with a short-lived authorisation code and the same state.' },
        { from: 'app', to: 'idp', msg: 'POST /token (code + verifier)', text: 'Server to server, the app swaps the code for tokens, proving with the PKCE verifier that it started the flow. A stolen code is useless.' },
        { from: 'idp', to: 'app', msg: 'ID token, access token (10 min), refresh token', state: { app: 'session for Asha' }, text: 'The ID token (a signed JWT) says who the user is; the access token lets the app call APIs; the refresh token gets new access tokens.' },
        { from: 'app', to: 'api', msg: 'GET /payslips  Bearer access token', text: 'The API validates the token locally: signature, issuer, audience, expiry, scopes.' },
        { from: 'api', to: 'jwks', msg: 'public key for kid 2026-12', res: true, text: 'Keys are fetched once and cached, so validation needs no call to the IdP on each request.' }
      ] },
      { name: 'Second app, no password', intro: 'Single sign-on comes from the IdP session.', steps: [
        { from: 'u', to: 'idp', msg: '/authorize for Expenses app', text: 'The user opens another company app, which redirects to the same IdP.' },
        { at: 'idp', msg: 'IdP session cookie valid', state: { idp: 'session reused' }, text: 'The IdP already knows the user, so it skips the login page (unless policy requires fresh MFA).' },
        { from: 'idp', to: 'u', msg: 'code for Expenses app', res: true, text: 'The new app gets its own code and tokens. The user saw only a quick redirect.' }
      ] },
      { name: 'Revoke access', intro: 'Short access tokens, revocable refresh tokens.', steps: [
        { at: 'idp', msg: 'admin disables Asha\'s account', bad: true, text: 'An employee leaves. Sessions and refresh tokens are revoked at the IdP immediately.' },
        { from: 'app', to: 'api', msg: 'old access token still valid for up to 10 min', text: 'Self-contained JWTs can\'t be recalled. Keep their lifetime short, or have high-risk APIs check a revocation list.' },
        { from: 'app', to: 'idp', msg: 'refresh → 400 invalid_grant', res: true, text: 'The next refresh fails, so access ends within one access-token lifetime. Back-channel logout tells apps to end their sessions too.' }
      ] }
    ]
  }));

  SD.register('sso-tokens', box => {
    const fig = SD.frame(box, 'Self-contained JWTs vs opaque tokens', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Token type</span><select id="t"><option value="jwt">JWT, validated locally</option><option value="opaque">Opaque, checked at IdP</option><option value="cache">Opaque + 30 s cache</option></select></label>
      <label><span>Access token lifetime<output id="o-l"></output></span><input type="range" id="l" min="1" max="60" value="10"></label>
      <label><span>API requests per second<output id="o-r"></output></span><input type="range" id="r" min="1000" max="200000" step="1000" value="50000"></label></div>
      <div class="kpis"><div class="kpi" id="kk-c"><b id="k-c">0</b><span>calls to the IdP per second</span></div><div class="kpi"><b id="k-lat">0</b><span>added latency per request</span></div><div class="kpi" id="kk-rev"><b id="k-rev">0</b><span>worst case a revoked user keeps access</span></div><div class="kpi"><b id="k-ref">0</b><span>refresh calls per second (100K users)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const t = $('t').value, L = +$('l').value, R = +$('r').value;
      const calls = t === 'jwt' ? 0 : t === 'opaque' ? R : Math.min(R, 100000 / 30 * 1.0);
      $('k-c').textContent = SD.fmt(Math.round(calls)); $('k-lat').textContent = t === 'jwt' ? '~0.05 ms' : t === 'opaque' ? '1 to 5 ms' : '~0 ms (cache hit)';
      $('k-rev').textContent = t === 'jwt' ? L + ' min' : t === 'opaque' ? 'immediate' : '30 s';
      $('k-ref').textContent = SD.fmt(Math.round(100000 / (L * 60)));
      $('kk-c').classList.toggle('hot', calls > 20000); $('kk-rev').classList.toggle('hot', t === 'jwt' && L > 15);
      $('o-l').textContent = ': ' + L + ' min'; $('o-r').textContent = ': ' + SD.fmt(R);
      $('msg').textContent = t === 'jwt' ? 'No call to the IdP per request, so APIs scale and keep working if the IdP blips. The cost: a token can\'t be recalled before it expires. Shorter lifetimes shrink that window but mean more refresh calls.'
        : t === 'opaque' ? 'Every request asks the IdP (introspection) whether the token is still valid. Instant revocation, but the IdP becomes a hot, latency-critical dependency of every API.'
        : 'A short cache in a gateway gives near-instant revocation at a fraction of the introspection load. A common middle ground.';
    }
    b.addEventListener('input', draw); b.addEventListener('change', draw); draw();
  });

  /* ================= Content moderation ================= */
  SD.register('cm-thresholds', box => {
    const fig = SD.frame(box, 'Two thresholds: auto-remove, human review, allow', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Auto-remove when score above<output id="o-hi"></output></span><input type="range" id="hi" min="50" max="99" value="92"></label>
      <label><span>Send to human review when score above<output id="o-lo"></output></span><input type="range" id="lo" min="5" max="95" value="45"></label>
      <label><span>Posts per day<output id="o-n"></output></span><input type="range" id="n" min="1" max="500" value="100"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 200" role="img" aria-label="Score distribution"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-fp"><b id="k-fp">0</b><span>good posts removed automatically</span></div><div class="kpi"><b id="k-q">0</b><span>reviews per day (reviewers needed)</span></div><div class="kpi" id="kk-miss"><b id="k-miss">0</b><span>harmful posts left up</span></div></div>
      <p class="note">Bars show how many posts get each classifier score: grey for acceptable posts, red for harmful ones (2% of posts). The model is good but not perfect, so the two groups overlap. A reviewer handles about 1,000 items a day.</p>`;
    const $ = id => b.querySelector('#' + id);
    const bins = 50, good = [], bad = [];
    const gauss = (x, m, s) => Math.exp(-((x - m) ** 2) / (2 * s * s));
    for (let i = 0; i < bins; i++) { const x = (i + 0.5) / bins; good.push(gauss(x, 0.15, 0.13) + 0.04 * gauss(x, 0.6, 0.15)); bad.push(gauss(x, 0.88, 0.1) + 0.15 * gauss(x, 0.5, 0.12)); }
    const sg = good.reduce((a, c) => a + c, 0), sb = bad.reduce((a, c) => a + c, 0);
    function draw() {
      let hi = +$('hi').value / 100, lo = +$('lo').value / 100; if (lo > hi) { lo = hi; $('lo').value = Math.round(hi * 100); }
      const N = +$('n').value * 1e6, G = N * 0.98, B = N * 0.02;
      let fp = 0, q = 0, miss = 0, s = '';
      const maxv = Math.max(...good.map(v => v / sg * G), ...bad.map(v => v / sb * B));
      for (let i = 0; i < bins; i++) {
        const x = (i + 0.5) / bins, g = good[i] / sg * G, bd = bad[i] / sb * B;
        if (x >= hi) fp += g; else if (x >= lo) q += g + bd; else miss += bd;
        const px = 30 + i * 15.2, hg = Math.sqrt(g / maxv) * 150, hb = Math.sqrt(bd / maxv) * 150;
        s += `<rect x="${px}" y="${170 - hg}" width="7" height="${hg}" fill="var(--k-edge)" opacity=".6"/><rect x="${px + 7}" y="${170 - hb}" width="7" height="${hb}" fill="var(--red)"/>`;
      }
      const xh = 30 + hi * 760, xl = 30 + lo * 760;
      s += `<rect x="${xl}" y="10" width="${xh - xl}" height="160" fill="var(--k-queue)" opacity=".08"/><line x1="${xl}" x2="${xl}" y1="10" y2="175" stroke="var(--k-queue)" stroke-width="2"/><line x1="${xh}" x2="${xh}" y1="10" y2="175" stroke="var(--red)" stroke-width="2"/>
        <text x="${(xl + xh) / 2}" y="190" text-anchor="middle" style="font:11px Inter;fill:var(--k-queue)">review</text><text x="${xh + 4}" y="190" style="font:11px Inter;fill:var(--red)">remove</text><text x="34" y="190" style="font:11px Inter;fill:var(--mute)">allow</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-fp').textContent = SD.fmt(Math.round(fp)); $('k-q').textContent = SD.fmt(Math.round(q)) + ' (' + SD.fmt(Math.ceil(q / 1000)) + ')'; $('k-miss').textContent = SD.fmt(Math.round(miss));
      $('kk-fp').classList.toggle('hot', fp > N * 0.001); $('kk-miss').classList.toggle('hot', miss > B * 0.1);
      $('o-hi').textContent = ': ' + Math.round(hi * 100); $('o-lo').textContent = ': ' + Math.round(lo * 100); $('o-n').textContent = ': ' + $('n').value + 'M';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('cm-flow', box => SD.stepper(box, {
    title: 'A photo upload through moderation', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Uploader', kind: 'client', x: 80, y: 90, w: 110, badge: 'above' },
      { id: 'up', label: 'Upload service', kind: 'svc', x: 260, y: 90, w: 150, badge: 'above' },
      { id: 'hm', label: 'Hash match', sub: 'known bad media', kind: 'cache', x: 480, y: 90, w: 160, badge: 'above' },
      { id: 'ml', label: 'Classifiers', sub: 'nudity, violence, spam', kind: 'svc', x: 720, y: 90, w: 180, badge: 'above' },
      { id: 'de', label: 'Decision engine', sub: 'policy per region', kind: 'svc', x: 720, y: 270, w: 180, badge: 'below' },
      { id: 'rq', label: 'Review queue', sub: 'prioritised', kind: 'queue', x: 470, y: 270, w: 160, badge: 'below' },
      { id: 'hr', label: 'Reviewers', kind: 'client', x: 250, y: 270, w: 120, badge: 'below' }
    ],
    edges: [['u', 'up'], ['up', 'hm'], ['hm', 'ml'], ['ml', 'de'], ['de', 'rq'], ['rq', 'hr'], ['de', 'up']],
    scenarios: [
      { name: 'Borderline post', intro: 'Cheap checks first, expensive ones later, humans last.', steps: [
        { from: 'u', to: 'up', msg: 'upload photo + caption', text: 'The post is stored but visible only to its author until checks finish (usually under a second).' },
        { from: 'up', to: 'hm', msg: 'perceptual hash', text: 'A perceptual hash is compared against databases of known illegal or previously removed media. A match is removed at once and reported where the law requires it.' },
        { from: 'hm', to: 'ml', msg: 'no match → classify', text: 'Image and text models score the post for each policy area.' },
        { from: 'ml', to: 'de', msg: 'violence 0.71, spam 0.05', text: 'The decision engine applies policy: thresholds per category and region, the account\'s history, and how many people the post could reach.' },
        { from: 'de', to: 'rq', msg: 'publish, but queue for review (priority 2)', state: { rq: '1 item, SLA 4 h' }, text: 'Between thresholds: publish with reduced distribution, or hold, and send to human review, ranked by severity and expected reach.' },
        { from: 'rq', to: 'hr', msg: 'reviewer decides: remove', res: true, text: 'The decision is applied, the uploader is notified with the rule broken, and the label goes back to training data.' }
      ] },
      { name: 'Viral spread and appeal', intro: 'Reach changes the risk.', steps: [
        { at: 'de', msg: 'post shared 50K times in 1 hour', bad: true, text: 'Reports and shares spike. Each report raises the post\'s priority; a viral, uncertain post jumps the queue.' },
        { from: 'de', to: 'rq', msg: 'priority 0', text: 'High-reach content is reviewed first. Copies are found by hash and handled together.' },
        { from: 'u', to: 'up', msg: 'appeal removal', text: 'The author appeals. A different reviewer looks at it, with policy context.' },
        { from: 'hr', to: 'de', msg: 'appeal upheld: restore', res: true, text: 'Overturned decisions are tracked per policy and per model; a high overturn rate means a threshold is too aggressive.' }
      ] }
    ]
  }));

  /* ================= Fraud detection ================= */
  SD.register('fr-threshold', box => {
    const fig = SD.frame(box, 'Where to set the fraud score threshold', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Block when risk score above<output id="o-t"></output></span><input type="range" id="t" min="1" max="99" value="80"></label>
      <label><span>Challenge (OTP / 3-D Secure) above<output id="o-c"></output></span><input type="range" id="c" min="1" max="99" value="50"></label>
      <label><span>Average order value<output id="o-v"></output></span><input type="range" id="v" min="200" max="20000" step="200" value="2000"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 170" role="img" aria-label="Score distributions"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-caught">0</b><span>fraud stopped (blocked or failed challenge)</span></div><div class="kpi" id="kk-good"><b id="k-good">0</b><span>good customers blocked</span></div><div class="kpi"><b id="k-ch">0</b><span>good customers challenged</span></div><div class="kpi" id="kk-cost"><b id="k-cost">0</b><span>total cost per 1M orders</span></div></div>
      <p class="note">Per 1M orders, 0.5% are fraud. Cost counts fraud losses (order value plus a ₹500 chargeback fee), lost sales from blocked good customers, and 10% of challenged good customers abandoning. 85% of fraudsters fail a challenge.</p>`;
    const $ = id => b.querySelector('#' + id);
    const bins = 50, good = [], bad = [];
    const gauss = (x, m, s) => Math.exp(-((x - m) ** 2) / (2 * s * s));
    for (let i = 0; i < bins; i++) { const x = (i + 0.5) / bins; good.push(gauss(x, 0.12, 0.12) + 0.03 * gauss(x, 0.55, 0.15)); bad.push(gauss(x, 0.82, 0.12) + 0.3 * gauss(x, 0.45, 0.15)); }
    const sg = good.reduce((a, c) => a + c, 0), sb = bad.reduce((a, c) => a + c, 0);
    const rs = v => '₹' + SD.fmt(Math.round(v));
    function draw() {
      let T = +$('t').value / 100, C = +$('c').value / 100; if (C > T) { C = T; $('c').value = Math.round(T * 100); }
      const V = +$('v').value, N = 1e6, G = N * 0.995, F = N * 0.005;
      let caught = 0, gb = 0, gc = 0, missed = 0, s = '';
      const maxv = Math.max(...good.map(v => v / sg * G));
      for (let i = 0; i < bins; i++) {
        const x = (i + 0.5) / bins, g = good[i] / sg * G, f = bad[i] / sb * F;
        if (x >= T) { caught += f; gb += g; } else if (x >= C) { caught += f * 0.85; missed += f * 0.15; gc += g; } else missed += f;
        const px = 30 + i * 15.2, hg = Math.sqrt(g / maxv) * 130, hf = Math.sqrt(f / maxv) * 130;
        s += `<rect x="${px}" y="${140 - hg}" width="7" height="${hg}" fill="var(--k-cache)" opacity=".7"/><rect x="${px + 7}" y="${140 - hf}" width="7" height="${hf}" fill="var(--red)"/>`;
      }
      const xt = 30 + T * 760, xc = 30 + C * 760;
      s += `<line x1="${xc}" x2="${xc}" y1="5" y2="145" stroke="var(--k-queue)" stroke-width="2"/><line x1="${xt}" x2="${xt}" y1="5" y2="145" stroke="var(--red)" stroke-width="2"/>
        <text x="34" y="162" style="font:11px Inter;fill:var(--mute)">allow</text><text x="${(xc + xt) / 2}" y="162" text-anchor="middle" style="font:11px Inter;fill:var(--k-queue)">challenge</text><text x="${xt + 4}" y="162" style="font:11px Inter;fill:var(--red)">block</text>`;
      b.querySelector('svg').innerHTML = s;
      const cost = missed * (V + 500) + gb * V * 0.3 + gc * 0.1 * V * 0.3;
      $('k-caught').textContent = Math.round(caught / F * 100) + '%'; $('k-good').textContent = SD.fmt(Math.round(gb)); $('k-ch').textContent = SD.fmt(Math.round(gc)); $('k-cost').textContent = rs(cost);
      $('kk-good').classList.toggle('hot', gb > 2000);
      $('o-t').textContent = ': ' + Math.round(T * 100); $('o-c').textContent = ': ' + Math.round(C * 100); $('o-v').textContent = ': ₹' + SD.fmt(V);
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('fr-flow', box => SD.stepper(box, {
    title: 'Scoring a payment in under 100 ms', h: 380, w: 880,
    nodes: [
      { id: 'co', label: 'Checkout', kind: 'client', x: 80, y: 90, w: 120, badge: 'above' },
      { id: 'rs', label: 'Risk service', sub: 'budget 100 ms', kind: 'svc', x: 300, y: 90, w: 160, badge: 'above' },
      { id: 'fs', label: 'Feature store', sub: 'online, Redis', kind: 'cache', x: 560, y: 90, w: 160, badge: 'above' },
      { id: 'm', label: 'Model + rules', kind: 'svc', x: 300, y: 270, w: 150, badge: 'below' },
      { id: 'sp', label: 'Stream processor', sub: 'velocity counters', kind: 'queue', x: 780, y: 90, w: 170, badge: 'above' },
      { id: 'lb', label: 'Labels', sub: 'chargebacks, reviews', kind: 'db', x: 560, y: 270, w: 170, badge: 'below' },
      { id: 'tr', label: 'Training', sub: 'offline store', kind: 'db', x: 790, y: 270, w: 140, badge: 'below' }
    ],
    edges: [['co', 'rs'], ['rs', 'fs'], ['rs', 'm'], ['sp', 'fs'], ['lb', 'tr'], ['tr', 'm'], ['co', 'sp']],
    scenarios: [
      { name: 'Score a payment', intro: 'Features are pre-computed; scoring only looks them up.', steps: [
        { from: 'co', to: 'rs', msg: 'pay ₹18,400, card …4242, device d9, IP', text: 'The checkout calls the risk service synchronously, with a strict timeout.' },
        { from: 'rs', to: 'fs', msg: 'get features for card, user, device, IP', text: 'Velocity features (payments from this card in the last hour, distinct cards on this device today) and profile features are read in one batch.' },
        { from: 'rs', to: 'm', msg: 'score with 240 features', text: 'A gradient-boosted model scores the payment; hard rules (blocklists, sanctioned regions, impossible travel) run alongside.' },
        { at: 'm', msg: 'risk 0.67 → challenge', state: { m: 'decision: 3-D Secure' }, text: 'Middle scores trigger a step-up challenge rather than a block: good customers pass, most fraudsters drop out.' },
        { from: 'rs', to: 'co', msg: 'challenge (reason codes)', res: true, text: 'The decision and the features used are logged for audit and training. If the risk service times out, a fallback rule set decides.' }
      ] },
      { name: 'Learning from outcomes', intro: 'Labels arrive weeks later.', steps: [
        { from: 'co', to: 'sp', msg: 'payment events stream', text: 'Every attempt updates streaming counters, which feed back into the online feature store within seconds.' },
        { at: 'lb', msg: 'chargeback received 35 days later', bad: true, text: 'A fraud label arrives long after the payment. Labels are joined to the features as they were at decision time (no peeking at later data).' },
        { from: 'lb', to: 'tr', msg: 'point-in-time training set', text: 'Training uses the offline copy of the same feature definitions, so online and offline features match.' },
        { from: 'tr', to: 'm', msg: 'new model, shadow mode first', res: true, text: 'A new model scores live traffic in shadow mode, then takes a small percentage, before it replaces the old one. Fraudsters adapt, so this cycle never stops.' }
      ] }
    ]
  }));

  /* ================= A/B testing ================= */
  SD.register('ab-calc', box => {
    const fig = SD.frame(box, 'How long must the experiment run?', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Baseline conversion<output id="o-p"></output></span><input type="range" id="p" min="0.5" max="30" step="0.5" value="4"></label>
      <label><span>Smallest lift worth detecting (relative)<output id="o-m"></output></span><input type="range" id="m" min="1" max="30" value="5"></label>
      <label><span>Eligible users per day<output id="o-u"></output></span><input type="range" id="u" min="1000" max="2000000" step="1000" value="100000"></label>
      <label><span>Times you look at results and may stop early<output id="o-k"></output></span><input type="range" id="k" min="1" max="30" value="1"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-n">0</b><span>users needed per variant</span></div><div class="kpi"><b id="k-d">0</b><span>days to run (50/50 split, at least one full week)</span></div><div class="kpi" id="kk-fp"><b id="k-fp">0</b><span>real false-positive rate</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const fpr = k => [5, 8.3, 10.7, 12.6, 14.2, 15.5, 16.6, 17.6, 18.4, 19.3][Math.min(k, 10) - 1] + (k > 10 ? Math.log(k / 10) * 9 : 0);
    function draw() {
      const p = +$('p').value / 100, m = +$('m').value / 100, U = +$('u').value, k = +$('k').value;
      const d = p * m, n = Math.ceil(2 * (1.96 + 0.84) ** 2 * p * (1 - p) / (d * d));
      const days = Math.max(7, Math.ceil(n * 2 / U));
      $('k-n').textContent = SD.fmt(n); $('k-d').textContent = days; $('k-fp').textContent = fpr(k).toFixed(0) + '%';
      $('kk-fp').classList.toggle('hot', k > 1);
      $('o-p').textContent = ': ' + (+$('p').value).toFixed(1) + '%'; $('o-m').textContent = ': ' + $('m').value + '%'; $('o-u').textContent = ': ' + SD.fmt(U); $('o-k').textContent = ': ' + k;
      $('msg').textContent = k > 1 ? `Checking ${k} times and stopping at the first "significant" result raises false positives from 5% to about ${fpr(k).toFixed(0)}%. Fix the sample size up front, or use sequential testing methods built for peeking.`
        : 'Sample size for 5% significance and 80% power. Small lifts on small baselines need a lot of users: halving the lift you want to detect needs four times the users.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ab-flow', box => SD.stepper(box, {
    title: 'From assignment to scorecard', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 90, w: 100, badge: 'above' },
      { id: 'app', label: 'App + SDK', sub: 'assignment by hash', kind: 'svc', x: 280, y: 90, w: 170, badge: 'above' },
      { id: 'cfg', label: 'Experiment config', kind: 'db', x: 280, y: 270, w: 170, badge: 'below' },
      { id: 'ev', label: 'Event pipeline', sub: 'exposures + metrics', kind: 'queue', x: 520, y: 90, w: 170, badge: 'above' },
      { id: 'wh', label: 'Warehouse', kind: 'db', x: 760, y: 90, w: 130, badge: 'above' },
      { id: 'st', label: 'Stats engine', sub: 'daily jobs', kind: 'svc', x: 760, y: 270, w: 150, badge: 'below' },
      { id: 'sc', label: 'Scorecard', kind: 'client', x: 520, y: 270, w: 130, badge: 'below' }
    ],
    edges: [['u', 'app'], ['cfg', 'app'], ['app', 'ev'], ['ev', 'wh'], ['wh', 'st'], ['st', 'sc']],
    scenarios: [
      { name: 'Run an experiment', intro: 'Assignment is cheap and deterministic; analysis is batch.', steps: [
        { from: 'cfg', to: 'app', msg: 'exp "one-page-checkout": 50/50, India, app ≥ 8.2', text: 'Experiments are configs: eligibility, variants, traffic split, metrics, owner, planned duration.' },
        { from: 'u', to: 'app', msg: 'opens checkout', text: 'The SDK computes hash(experiment salt + user id) mod 1000 to pick a variant. No network call; the same user always gets the same variant.' },
        { from: 'app', to: 'ev', msg: 'exposure: user 42 saw B', text: 'An exposure event is logged only when the user actually reaches the changed screen, so analysis compares people who could be affected.' },
        { from: 'ev', to: 'wh', msg: 'purchases, sessions, errors', text: 'Ordinary product events flow in as usual. Metrics are defined once (in SQL) and reused by every experiment.' },
        { from: 'wh', to: 'st', msg: 'join exposures to metrics per user', text: 'Daily jobs compute each metric per user, per variant, with variance reduction (CUPED) using pre-experiment behaviour.' },
        { from: 'st', to: 'sc', msg: 'conversion +3.1% (CI 1.2 to 5.0), latency +40 ms', res: true, text: 'The scorecard shows the goal metric, guardrails (latency, crashes, revenue) and confidence intervals.' }
      ] },
      { name: 'Sample ratio mismatch', intro: 'Check the plumbing before reading results.', steps: [
        { at: 'st', msg: 'A: 500,912 users · B: 489,301', bad: true, text: 'A 50/50 split should not be this far off. A chi-squared test says the gap is almost impossible by chance.' },
        { at: 'app', msg: 'variant B crashes on old Android, loses exposure events', text: 'A common cause: one variant drops or duplicates events, or a redirect loses users.' },
        { from: 'st', to: 'sc', msg: 'results hidden: SRM detected', res: true, state: { sc: 'investigate first' }, text: 'Results with sample ratio mismatch are untrustworthy, so the platform blocks the scorecard until it is explained.' }
      ] }
    ]
  }));

  /* ================= LLM chat app ================= */
  SD.register('llm-capacity', box => {
    const fig = SD.frame(box, 'How many GPUs to serve a chat model?', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Messages per second at peak<output id="o-r"></output></span><input type="range" id="r" min="10" max="5000" step="10" value="500"></label>
      <label><span>Output tokens per reply<output id="o-o"></output></span><input type="range" id="o" min="50" max="2000" step="50" value="400"></label>
      <label><span>Prompt tokens (history + system + documents)<output id="o-i"></output></span><input type="range" id="i" min="500" max="100000" step="500" value="4000"></label>
      <label><span>Concurrent requests batched per replica<output id="o-b"></output></span><input type="range" id="b" min="1" max="128" value="32"></label>
      <label><span>Prompt cache hit rate<output id="o-c"></output></span><input type="range" id="c" min="0" max="90" step="5" value="50"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-tok">0</b><span>output tokens per second</span></div><div class="kpi hot"><b id="k-rep">0</b><span>model replicas needed</span></div><div class="kpi"><b id="k-t">0</b><span>reply time per message</span></div><div class="kpi"><b id="k-ttft">0</b><span>time to first token (approx.)</span></div></div>
      <p class="note">A rough model: a replica decodes about 40 tokens per second per request when batching 32 requests, a bit slower as batches grow; prefill processes about 10,000 prompt tokens per second. Batching raises throughput per GPU but each user's stream gets slower. Prompt caching skips prefill for repeated prefixes (system prompt, earlier turns).</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const R = +$('r').value, O = +$('o').value, I = +$('i').value, B = +$('b').value, C = +$('c').value / 100;
      const perReq = 60 * Math.pow(32 / Math.max(B, 1), 0.12) / (1 + B / 96), decode = Math.max(5, perReq);
      const prefill = I * (1 - C) / 10000, tReply = prefill + O / decode;
      const concurrent = R * tReply, replicas = Math.ceil(concurrent / B);
      $('k-tok').textContent = SD.fmt(R * O); $('k-rep').textContent = SD.fmt(replicas); $('k-t').textContent = tReply.toFixed(1) + ' s'; $('k-ttft').textContent = (prefill + 0.15).toFixed(2) + ' s';
      $('o-r').textContent = ': ' + SD.fmt(R); $('o-o').textContent = ': ' + O; $('o-i').textContent = ': ' + SD.fmt(I); $('o-b').textContent = ': ' + B; $('o-c').textContent = ': ' + $('c').value + '%';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('llm-flow', box => SD.stepper(box, {
    title: 'One chat message, streamed back', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Chat UI', kind: 'client', x: 80, y: 90, w: 110, badge: 'above' },
      { id: 'api', label: 'Chat service', sub: 'auth, limits, SSE', kind: 'svc', x: 280, y: 90, w: 170, badge: 'above' },
      { id: 'db', label: 'Conversations', sub: 'messages store', kind: 'db', x: 280, y: 280, w: 160, badge: 'below' },
      { id: 'rag', label: 'Retrieval', sub: 'vector search', kind: 'cache', x: 520, y: 280, w: 150, badge: 'below' },
      { id: 'gw', label: 'Model gateway', sub: 'routing, quotas', kind: 'edge', x: 540, y: 90, w: 160, badge: 'above' },
      { id: 'gpu', label: 'Inference pool', sub: 'GPUs, batching', kind: 'svc', x: 780, y: 180, w: 160 }
    ],
    edges: [['u', 'api'], ['api', 'db'], ['api', 'rag'], ['api', 'gw'], ['gw', 'gpu']],
    scenarios: [
      { name: 'Ask a question', intro: 'Build the prompt, then stream tokens as they are generated.', steps: [
        { from: 'u', to: 'api', msg: 'POST message (conversation 77)', text: 'The service authenticates, checks the user\'s rate limit and plan, and runs a quick input safety check.' },
        { from: 'api', to: 'db', msg: 'save user message, load last turns', text: 'The conversation history is loaded. Long histories are trimmed or summarised to fit the model\'s context window.' },
        { from: 'api', to: 'rag', msg: 'top 5 passages for the question', text: 'If the app answers from documents, relevant chunks are retrieved by embedding similarity and added to the prompt.' },
        { from: 'api', to: 'gw', msg: 'prompt: system + history + passages + question', text: 'The gateway picks a model and region, applies per-tenant quotas, and reuses cached prompt prefixes where possible.' },
        { from: 'gw', to: 'gpu', msg: 'generate (stream)', state: { gpu: 'batched with 31 others' }, text: 'The inference server adds the request to a running batch (continuous batching). Prefill reads the prompt; decode then produces one token at a time.' },
        { from: 'gpu', to: 'u', msg: 'tokens over SSE as generated', text: 'Tokens stream back through the gateway and the chat service to the browser, so the user starts reading in under a second.' },
        { from: 'api', to: 'db', msg: 'save assistant reply + token usage', res: true, text: 'When generation ends, the full reply and token counts are stored for history, billing and evaluation.' }
      ] },
      { name: 'Overloaded', intro: 'GPUs are the scarce resource.', steps: [
        { at: 'gpu', msg: 'all replicas at max batch, queue growing', bad: true, text: 'A traffic spike. GPU capacity can\'t be added in seconds.' },
        { at: 'gw', msg: 'prioritise paid tier, shed free tier', text: 'The gateway queues briefly, applies priority by plan, and returns "busy, retry" to lower tiers instead of timing out.' },
        { from: 'gw', to: 'gpu', msg: 'route some traffic to a smaller model or other region', res: true, text: 'Fallbacks keep the product usable: a smaller, faster model or spare capacity elsewhere. The user may see a note that a lighter model answered.' }
      ] }
    ]
  }));
}
