/* Visuals for Arch 75 problems: CI/CD system, secrets manager and KMS, ad click prediction, ML feature store. */
{
  /* ================= CI/CD system ================= */
  SD.register('ci-dag', box => {
    const fig = SD.frame(box, 'Why pipelines are graphs, not lists', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Runners free for this pipeline<output id="o-r"></output></span><input type="range" id="r" min="1" max="6" value="1"></label>
      <label><span>Dependency and build cache</span><select id="c"><option value="0">Cold: build all</option><option value="1">Warm: reuse cache</option></select></label>
      <label><span>Tests</span><select id="s"><option value="1">One test job</option><option value="4">Tests split into 4 shards</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 250" role="img" aria-label="Pipeline timeline"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-t"><b id="k-t">0</b><span>wall time, commit to deployable</span></div><div class="kpi"><b id="k-m">0</b><span>runner minutes used</span></div></div>
      <p class="note">Each bar is a job; a job starts when the jobs it depends on have finished and a runner is free. More runners only help when the graph has parallel branches, and caching shortens every job that installs dependencies.</p>`;
    const $ = id => b.querySelector('#' + id);
    function jobs(cache, shards) {
      const k = cache ? 0.35 : 1;
      const list = [
        { id: 'checkout', d: 1, deps: [] },
        { id: 'build', d: 8 * k + 1, deps: ['checkout'] },
        { id: 'lint', d: 2 * (cache ? 0.6 : 1) + 1, deps: ['checkout'] }
      ];
      const testIds = [];
      for (let i = 0; i < shards; i++) { const id = shards > 1 ? 'test ' + (i + 1) : 'unit tests'; testIds.push(id); list.push({ id, d: 12 / shards + 1, deps: ['build'] }); }
      list.push({ id: 'integration', d: 6, deps: ['build'] });
      list.push({ id: 'package image', d: 3 * k + 1, deps: ['build'] });
      list.push({ id: 'deploy staging', d: 2, deps: [...testIds, 'lint', 'integration', 'package image'] });
      return list;
    }
    function draw() {
      const R = +$('r').value, cache = +$('c').value, shards = +$('s').value;
      const list = jobs(cache, shards), done = {}, free = new Array(R).fill(0), sched = [];
      const pending = list.slice();
      while (pending.length) {
        pending.sort((a, b2) => list.indexOf(a) - list.indexOf(b2));
        const ready = pending.filter(j => j.deps.every(d => done[d] !== undefined));
        let best = null, bestStart = Infinity, bestRunner = 0;
        ready.forEach(j => { const depEnd = Math.max(0, ...j.deps.map(d => done[d])); free.forEach((f, ri) => { const s = Math.max(depEnd, f); if (s < bestStart) { bestStart = s; best = j; bestRunner = ri; } }); });
        done[best.id] = bestStart + best.d; free[bestRunner] = done[best.id];
        sched.push({ j: best, s: bestStart, e: done[best.id], r: bestRunner });
        pending.splice(pending.indexOf(best), 1);
      }
      const T = Math.max(...sched.map(s => s.e)), mins = sched.reduce((a, s) => a + s.j.d, 0);
      const sx = 640 / Math.max(T, 20), rowH = Math.min(24, 220 / sched.length);
      let svg = '';
      sched.forEach((s, i) => {
        const y = 10 + i * rowH, col = s.j.id.startsWith('deploy') ? '#0f8b8d' : s.j.id.includes('test') || s.j.id === 'integration' ? '#7a4fd6' : '#2f5fd0';
        svg += `<text x="150" y="${y + rowH * 0.65}" text-anchor="end" font-size="11" fill="#8a96a3">${s.j.id}</text>`;
        svg += `<rect x="${160 + s.s * sx}" y="${y + 2}" width="${Math.max(2, s.j.d * sx)}" height="${rowH - 5}" rx="3" fill="${col}"/>`;
        svg += `<text x="${164 + s.s * sx}" y="${y + rowH * 0.65}" font-size="10" fill="#ffffff">${R > 1 ? 'R' + (s.r + 1) : ''}</text>`;
      });
      svg += `<line x1="160" y1="${12 + sched.length * rowH}" x2="${160 + T * sx}" y2="${12 + sched.length * rowH}" stroke="#8a96a3"/><text x="${160 + T * sx}" y="${26 + sched.length * rowH}" text-anchor="end" font-size="11" fill="#8a96a3">${T.toFixed(1)} min</text>`;
      b.querySelector('svg').innerHTML = svg; b.querySelector('svg').setAttribute('viewBox', '0 0 820 ' + (40 + sched.length * rowH));
      $('k-t').textContent = T.toFixed(1) + ' min'; $('k-m').textContent = mins.toFixed(1) + ' min';
      $('kk-t').classList.toggle('hot', T > 20);
      $('o-r').textContent = ': ' + R;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ci-flow', box => SD.stepper(box, {
    title: 'From git push to production', h: 400, w: 880,
    nodes: [
      { id: 'dev', label: 'Developer', kind: 'client', x: 80, y: 70, w: 120 },
      { id: 'git', label: 'Git host', sub: 'webhook', kind: 'edge', x: 280, y: 70, w: 130 },
      { id: 'ctl', label: 'Pipeline controller', sub: 'builds the job graph', kind: 'svc', x: 500, y: 70, w: 190, badge: 'above' },
      { id: 'q', label: 'Job queue', kind: 'queue', x: 500, y: 200, w: 140 },
      { id: 'run', label: 'Runners', sub: 'ephemeral containers', kind: 'svc', x: 300, y: 320, w: 170, badge: 'below' },
      { id: 'art', label: 'Artifact registry', sub: 'images, logs', kind: 'db', x: 560, y: 320, w: 170 },
      { id: 'cd', label: 'Deployer', sub: 'canary + rollback', kind: 'svc', x: 790, y: 200, w: 160, badge: 'above' }
    ],
    edges: [['dev', 'git'], ['git', 'ctl'], ['ctl', 'q'], ['q', 'run'], ['run', 'art'], ['run', 'ctl'], ['ctl', 'cd'], ['cd', 'art']],
    scenarios: [
      { name: 'Push to deploy', intro: 'One commit flows through build, test and a canary.', steps: [
        { from: 'dev', to: 'git', msg: 'git push, branch main, sha a1b2c3', text: 'The developer merges a change.' },
        { from: 'git', to: 'ctl', msg: 'webhook: push event (deduplicated by delivery id)', text: 'Webhooks can be repeated, so the controller keys the pipeline run on (repo, sha, pipeline) and ignores duplicates.' },
        { at: 'ctl', msg: 'read pipeline file at sha, build the job graph', state: { ctl: 'run #912' }, text: 'The pipeline definition lives in the repo, so the graph matches the code being built.' },
        { from: 'ctl', to: 'q', msg: 'enqueue jobs whose dependencies are met', text: 'Only ready jobs are queued; the rest wait for their parents.' },
        { from: 'q', to: 'run', msg: 'lease job build (lease 10 min, heartbeat)', text: 'A runner leases a job. Heartbeats extend the lease; the job runs in a fresh container with short-lived credentials.' },
        { from: 'run', to: 'art', msg: 'push image sha256:9f… + logs', text: 'Outputs are content-addressed, so the exact image that passed tests is the one deployed.' },
        { from: 'run', to: 'ctl', msg: 'job done: success', text: 'The controller records the result and queues dependent jobs (tests, packaging).' },
        { from: 'ctl', to: 'cd', msg: 'all checks green: deploy sha256:9f…', text: 'Continuous delivery takes the same artifact forward.' },
        { at: 'cd', msg: 'canary 5% → watch error rate → 100%', state: { cd: 'canary ok' }, res: true, text: 'The deployer rolls out gradually and rolls back automatically if health metrics get worse.' }
      ] },
      { name: 'Runner dies', intro: 'Machines fail mid-job; the pipeline must not hang or run twice silently.', steps: [
        { from: 'q', to: 'run', msg: 'lease integration tests', text: 'A runner picks up a job.' },
        { at: 'run', msg: 'host lost, no heartbeats', bad: true, state: { run: 'lost' }, text: 'The spot instance is reclaimed.' },
        { at: 'q', msg: 'lease expired → job back to queue (attempt 2)', text: 'Because the lease expired, another runner may take the job. Jobs must be safe to re-run: no side effects outside their workspace except idempotent uploads.' },
        { from: 'q', to: 'run', msg: 'new runner leases attempt 2', res: true, text: 'The job finishes on a healthy runner; the UI shows both attempts.' }
      ] }
    ]
  }));

  /* ================= Secrets manager and KMS ================= */
  SD.register('kms-envelope', box => {
    const fig = SD.frame(box, 'Envelope encryption: why the master key never leaves the KMS', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Objects to protect<output id="o-n"></output></span><input type="range" id="n" min="3" max="9" value="6"></label>
      <label><span>Average object size<output id="o-s"></output></span><input type="range" id="s" min="0" max="5" value="2"></label>
      <label><span>Approach</span><select id="m"><option value="env">Envelope (data key each)</option><option value="direct">All data through KMS</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="rot">Rotate master key</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 215" role="img" aria-label="Key hierarchy"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-b">0</b><span>bytes sent to the KMS</span></div><div class="kpi"><b id="k-c">0</b><span>KMS calls to encrypt</span></div><div class="kpi" id="kk-r"><b id="k-r">0</b><span>work to rotate the master key</span></div></div>
      <p class="note" id="msg">Each object gets its own random data key (DEK). The DEK encrypts the data locally; the KMS only wraps the 32-byte DEK with the master key (KEK). The wrapped DEK is stored next to the ciphertext.</p>`;
    const $ = id => b.querySelector('#' + id);
    const sizes = [1e3, 1e5, 1e7, 1e8, 1e9, 1e10]; let ver = 1, rotated = false;
    function draw() {
      const S = sizes[+$('s').value], env = $('m').value === 'env';
      const n = Math.round(10 ** (+$('n').value * 0.75));
      $('o-n').textContent = ': ' + SD.fmt(n); $('o-s').textContent = ': ' + SD.bytes(S);
      $('k-b').textContent = env ? SD.bytes(n * 32) : SD.bytes(n * S);
      $('k-c').textContent = SD.fmt(n);
      $('k-r').textContent = env ? 'rewrap ' + SD.fmt(n) + ' keys' : 're-encrypt ' + SD.bytes(n * S);
      $('kk-r').classList.toggle('hot', !env);
      let svg = `<rect x="320" y="10" width="180" height="44" rx="8" fill="#1d2329"/><text x="410" y="30" text-anchor="middle" font-size="13" fill="#fff">Master key (KEK) v${ver}</text><text x="410" y="46" text-anchor="middle" font-size="10" fill="#8a96a3">inside KMS / HSM, never exported</text>`;
      const show = Math.min(5, n);
      for (let i = 0; i < show; i++) {
        const x = 40 + i * 155;
        if (env) {
          svg += `<line x1="410" y1="54" x2="${x + 65}" y2="90" stroke="#8a96a3" stroke-dasharray="4 3"/>`;
          svg += `<rect x="${x}" y="90" width="130" height="34" rx="6" fill="#0f8b8d"/><text x="${x + 65}" y="111" text-anchor="middle" font-size="11" fill="#fff">wrapped DEK ${i + 1}${rotated ? ' (v' + ver + ')' : ''}</text>`;
          svg += `<line x1="${x + 65}" y1="124" x2="${x + 65}" y2="146" stroke="#8a96a3"/>`;
        } else {
          svg += `<line x1="410" y1="54" x2="${x + 65}" y2="146" stroke="#e8251a" stroke-dasharray="4 3"/>`;
        }
        svg += `<rect x="${x}" y="146" width="130" height="40" rx="6" fill="#2f5fd0"/><text x="${x + 65}" y="164" text-anchor="middle" font-size="11" fill="#fff">ciphertext ${i + 1}</text><text x="${x + 65}" y="179" text-anchor="middle" font-size="10" fill="#d6e0ff">${SD.bytes(S)}</text>`;
      }
      if (n > show) svg += `<text x="800" y="208" text-anchor="end" font-size="12" fill="#8a96a3">… ${SD.fmt(n - show)} more</text>`;
      b.querySelector('svg').innerHTML = svg;
    }
    $('rot').addEventListener('click', () => {
      ver++; rotated = true;
      $('msg').textContent = $('m').value === 'env'
        ? 'Rotated to v' + ver + '. Only the small wrapped DEKs are re-wrapped (or simply re-wrapped lazily on next read); the bulk data is untouched. Old KEK versions stay available for decryption until nothing uses them.'
        : 'Rotated to v' + ver + '. Without envelopes, every byte of data has to be sent back through the KMS to be re-encrypted. This is why nobody encrypts bulk data directly with a KMS key.';
      draw();
    });
    b.addEventListener('input', draw); draw();
  });

  SD.register('kms-flow', box => SD.stepper(box, {
    title: 'Fetching and rotating a database password', h: 380, w: 880,
    nodes: [
      { id: 'app', label: 'Payments service', sub: 'workload identity', kind: 'client', x: 90, y: 180, w: 160 },
      { id: 'sm', label: 'Secrets manager', sub: 'policy + versions', kind: 'svc', x: 340, y: 180, w: 170, badge: 'above' },
      { id: 'kms', label: 'KMS', sub: 'HSM-backed keys', kind: 'edge', x: 600, y: 70, w: 150, badge: 'above' },
      { id: 'st', label: 'Encrypted store', sub: 'replicated', kind: 'db', x: 600, y: 300, w: 160 },
      { id: 'db', label: 'Postgres', kind: 'db', x: 820, y: 180, w: 110 },
      { id: 'aud', label: 'Audit log', kind: 'queue', x: 340, y: 330, w: 130 }
    ],
    edges: [['app', 'sm'], ['sm', 'kms'], ['sm', 'st'], ['sm', 'aud'], ['sm', 'db']],
    scenarios: [
      { name: 'Read a secret', intro: 'The service never holds a long-lived credential to ask for its secret.', steps: [
        { from: 'app', to: 'sm', msg: 'GET secret payments/db, token from platform identity', text: 'The service proves who it is with a short-lived identity token issued by the platform (for example a Kubernetes service account token), not with a stored password.' },
        { at: 'sm', msg: 'policy: payments may read payments/* ✓', text: 'Authorisation is checked against policy; deny by default.' },
        { from: 'sm', to: 'st', msg: 'fetch ciphertext + wrapped DEK, version 7', text: 'Secrets are stored encrypted. The store alone is useless to an attacker.' },
        { from: 'sm', to: 'kms', msg: 'decrypt wrapped DEK (key id, context: secret path)', text: 'The KMS unwraps the data key inside the HSM. The encryption context binds the key to this path, so a ciphertext copied elsewhere will not decrypt.' },
        { from: 'sm', to: 'aud', msg: 'who, what, when, allowed', text: 'Every read is audited, which is how leaks are traced.' },
        { from: 'sm', to: 'app', msg: 'password (v7), cache up to 5 min', res: true, text: 'The client library caches the value briefly in memory so the secrets manager is not on every request\'s path.' }
      ] },
      { name: 'Rotate', intro: 'Change the password without downtime.', steps: [
        { at: 'sm', msg: 'create version 8 = random password, label PENDING', state: { sm: 'v8 pending' }, text: 'Rotation runs on a schedule or after a suspected leak.' },
        { from: 'sm', to: 'db', msg: 'ALTER ROLE payments PASSWORD v8 (both v7 and v8 accepted)', text: 'Use two database users or a grace period so old and new credentials work at the same time.' },
        { at: 'sm', msg: 'test login with v8 ✓, move label CURRENT to v8', text: 'Only after a successful test does v8 become current.' },
        { from: 'app', to: 'sm', msg: 'cache expires → GET returns v8', text: 'Clients pick up the new version as their caches expire.' },
        { from: 'sm', to: 'db', msg: 'after grace period, revoke v7', res: true, text: 'The old password stops working. If any client still used it, alerts fire from failed logins instead of an outage.' }
      ] }
    ]
  }));

  /* ================= Ad click prediction ================= */
  SD.register('acp-calib', box => {
    const fig = SD.frame(box, 'Downsampling negatives skews predicted CTR', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Non-clicks kept<output id="o-w"></output></span><input type="range" id="w" min="1" max="100" value="10"></label>
      <label><span>True click rate of an ad<output id="o-p"></output></span><input type="range" id="p" min="1" max="100" value="20"></label>
      <label><span>After training</span><select id="c"><option value="0">Use raw model output</option><option value="1">Apply the sampling correction</option></select></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="200" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi"><b id="k-t">0</b><span>true CTR</span></div><div class="kpi" id="kk-q"><b id="k-q">0</b><span>CTR the system uses</span></div><div class="kpi" id="kk-b"><b id="k-b">0</b><span>bid for ₹20 per click (CPM)</span></div></div>
      <p class="note">Clicks are rare (often under 1%), so training keeps every click but only a sample of non-clicks. The model then sees a higher click rate than reality. The correction q = p / (p + (1 − p) / w) maps it back, where w is the share kept. Bids multiply the CTR, so a 5x bias means 5x overpaying.</p>`;
    const $ = id => b.querySelector('#' + id);
    const skew = (p, w) => p / (p + (1 - p) * w);
    function draw() {
      const w = +$('w').value / 100, p = +$('p').value / 2000, corr = +$('c').value;
      const raw = skew(p, w), used = corr ? p : raw;
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const ym = Math.max(0.06, skew(0.05, w) * 1.05), X = v => 60 + v / 0.05 * 680, Y = v => 180 - v / ym * 165;
      x.strokeStyle = '#8a96a3'; x.lineWidth = 1; x.beginPath(); x.moveTo(60, 180); x.lineTo(740, 180); x.moveTo(60, 180); x.lineTo(60, 10); x.stroke();
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('true CTR 0% → 5%', 640, 196); x.fillText('predicted (top = ' + (ym * 100).toFixed(0) + '%)', 66, 14);
      x.setLineDash([4, 4]); x.beginPath(); x.moveTo(X(0), Y(0)); x.lineTo(X(0.05), Y(0.05)); x.stroke(); x.setLineDash([]);
      x.strokeStyle = corr ? '#0f8b8d' : '#e8251a'; x.lineWidth = 2.5; x.beginPath();
      for (let i = 0; i <= 100; i++) { const t = i / 100 * 0.05, v = corr ? t : skew(t, w); i ? x.lineTo(X(t), Y(v)) : x.moveTo(X(t), Y(v)); } x.stroke();
      x.fillStyle = '#2f5fd0'; x.beginPath(); x.arc(X(p), Y(used), 6, 0, 7); x.fill();
      x.fillStyle = '#8a96a3'; x.fillText('perfect calibration', X(0.04), Y(0.04) + 16);
      $('k-t').textContent = (p * 100).toFixed(2) + '%'; $('k-q').textContent = (used * 100).toFixed(2) + '%';
      $('k-b').textContent = '₹' + Math.round(20 * used * 1000).toLocaleString('en-IN');
      $('kk-q').classList.toggle('hot', used / p > 1.2); $('kk-b').classList.toggle('hot', used / p > 1.2);
      $('o-w').textContent = ': ' + Math.round(w * 100) + '%'; $('o-p').textContent = ': ' + (p * 100).toFixed(2) + '%';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('acp-flow', box => SD.stepper(box, {
    title: 'Serving a prediction, then learning from it', h: 400, w: 880,
    nodes: [
      { id: 'ad', label: 'Ad server', sub: 'ranks candidates', kind: 'client', x: 90, y: 90, w: 140 },
      { id: 'fs', label: 'Feature store', sub: 'online', kind: 'cache', x: 330, y: 90, w: 150 },
      { id: 'ms', label: 'Model servers', sub: 'CTR model v42', kind: 'svc', x: 580, y: 90, w: 160, badge: 'above' },
      { id: 'log', label: 'Impression + click logs', kind: 'queue', x: 180, y: 300, w: 200 },
      { id: 'join', label: 'Label joiner', sub: 'waits for clicks', kind: 'svc', x: 440, y: 300, w: 160, badge: 'below' },
      { id: 'tr', label: 'Training', sub: 'continuous', kind: 'svc', x: 720, y: 300, w: 150 }
    ],
    edges: [['ad', 'fs'], ['ad', 'ms'], ['ad', 'log'], ['log', 'join'], ['join', 'tr'], ['tr', 'ms']],
    scenarios: [
      { name: 'Predict', intro: 'Score hundreds of candidate ads in a few milliseconds.', steps: [
        { from: 'ad', to: 'fs', msg: 'features for user 81, page, 300 candidate ads', text: 'User history counts, ad history, context (page, time, device) are fetched in one batched call.' },
        { from: 'ad', to: 'ms', msg: 'score 300 feature vectors', text: 'The model returns pCTR per ad. Logistic regression with hashed features or a small deep model; both must be fast.' },
        { at: 'ms', msg: 'pCTR = 1.8%, 0.4%, 2.6% …', state: { ms: 'calibrated' }, text: 'Scores are calibrated (sampling correction plus a calibration layer) because the auction multiplies them by bids.' },
        { at: 'ad', msg: 'rank by bid × pCTR, show winner', res: true, text: 'Expected value per impression decides the order.' },
        { from: 'ad', to: 'log', msg: 'impression id, features used, model version', text: 'Log the exact features used at serving time so training sees the same values (no training-serving skew).' }
      ] },
      { name: 'Learn', intro: 'Labels arrive late; the model must keep up with fresh data.', steps: [
        { from: 'log', to: 'join', msg: 'impressions + clicks within 30 min window', text: 'A stream join waits a fixed window for a click before labelling the impression as a non-click.' },
        { at: 'join', msg: 'keep all clicks, sample 10% of non-clicks', state: { join: 'labelled' }, text: 'Downsampling keeps training affordable; it is corrected at serving.' },
        { from: 'join', to: 'tr', msg: 'labelled examples stream', text: 'The model is updated continuously or every few hours from the newest data, warm-started from the last version.' },
        { at: 'tr', msg: 'offline AUC and log loss vs current model', text: 'A candidate must beat the current model offline before it may serve.' },
        { from: 'tr', to: 'ms', msg: 'push v43 to 5% traffic (A/B)', res: true, text: 'Online metrics (CTR, revenue, calibration) decide whether v43 replaces v42.' }
      ] }
    ]
  }));

  /* ================= ML feature store ================= */
  SD.register('fs-pit', box => {
    const fig = SD.frame(box, 'Point-in-time joins stop label leakage', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How training rows get feature values</span><select id="m"><option value="pit">Point-in-time: value as of the event</option><option value="latest">Naive: latest value today</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Timeline"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-l"><b id="k-l">0</b><span>training rows using future data</span></div><div class="kpi"><b id="k-o">0</b><span>offline accuracy vs online</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const upd = [{ t: 1, v: 0 }, { t: 3, v: 2 }, { t: 5, v: 5 }, { t: 9, v: 11 }];
    const ev = [{ t: 2, y: 'no order' }, { t: 4, y: 'no order' }, { t: 6, y: 'ordered' }, { t: 8, y: 'no order' }];
    function draw() {
      const pit = $('m').value === 'pit', X = t => 40 + t * 76;
      let svg = `<text x="10" y="40" font-size="11" fill="#8a96a3">Feature:</text><text x="10" y="54" font-size="11" fill="#8a96a3">orders 30d</text>`;
      svg += `<line x1="40" y1="70" x2="800" y2="70" stroke="#8a96a3"/>`;
      upd.forEach(u => { svg += `<circle cx="${X(u.t)}" cy="70" r="6" fill="#0f8b8d"/><text x="${X(u.t)}" y="52" text-anchor="middle" font-size="12" fill="#0f8b8d">= ${u.v}</text><text x="${X(u.t)}" y="90" text-anchor="middle" font-size="10" fill="#8a96a3">day ${u.t}</text>`; });
      svg += `<text x="10" y="150" font-size="11" fill="#8a96a3">Labels</text><line x1="40" y1="140" x2="800" y2="140" stroke="#8a96a3"/>`;
      let leaks = 0;
      ev.forEach(e => {
        const asOf = upd.filter(u => u.t <= e.t).pop(), val = pit ? asOf : upd[upd.length - 1], leak = val.t > e.t;
        if (leak) leaks++;
        svg += `<line x1="${X(val.t)}" y1="76" x2="${X(e.t)}" y2="134" stroke="${leak ? '#e8251a' : '#2f5fd0'}" stroke-width="1.5" stroke-dasharray="${leak ? '5 3' : ''}"/>`;
        svg += `<rect x="${X(e.t) - 50}" y="134" width="100" height="24" rx="5" fill="${leak ? '#e8251a' : '#2f5fd0'}"/><text x="${X(e.t)}" y="150" text-anchor="middle" font-size="11" fill="#fff">day ${e.t}: ${e.y}</text>`;
        svg += `<text x="${X(e.t)}" y="176" text-anchor="middle" font-size="11" fill="${leak ? '#e8251a' : '#8a96a3'}">feature = ${val.v}${leak ? ' (from day ' + val.t + ')' : ''}</text>`;
      });
      svg += `<line x1="${X(10)}" y1="20" x2="${X(10)}" y2="220" stroke="#8a96a3" stroke-dasharray="2 3"/><text x="${X(10) - 4}" y="215" text-anchor="end" font-size="10" fill="#8a96a3">today</text>`;
      b.querySelector('svg').innerHTML = svg;
      $('k-l').textContent = leaks + ' of ' + ev.length; $('kk-l').classList.toggle('hot', leaks > 0);
      $('k-o').textContent = pit ? 'about the same' : 'great offline, poor online';
      $('msg').textContent = pit
        ? 'Each label is joined to the feature value that existed at the event time, which is exactly what the online store would have returned at that moment.'
        : 'Every row gets today\'s value, which already includes the orders the label is about. The model learns to "predict" using the answer, scores brilliantly offline, then disappoints in production.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('fs-flow', box => SD.stepper(box, {
    title: 'One feature definition, two stores', h: 400, w: 880,
    nodes: [
      { id: 'def', label: 'Feature registry', sub: 'definitions, owners', kind: 'client', x: 100, y: 70, w: 160 },
      { id: 'bat', label: 'Batch pipeline', sub: 'Spark, daily', kind: 'svc', x: 330, y: 70, w: 160, badge: 'above' },
      { id: 'str', label: 'Stream pipeline', sub: 'Flink, seconds', kind: 'svc', x: 330, y: 220, w: 160, badge: 'below' },
      { id: 'off', label: 'Offline store', sub: 'history, Parquet', kind: 'db', x: 590, y: 70, w: 160 },
      { id: 'on', label: 'Online store', sub: 'latest value, KV', kind: 'cache', x: 590, y: 220, w: 160 },
      { id: 'trn', label: 'Training job', kind: 'svc', x: 800, y: 70, w: 130 },
      { id: 'srv', label: 'Model serving', kind: 'client', x: 800, y: 330, w: 140 }
    ],
    edges: [['def', 'bat'], ['def', 'str'], ['bat', 'off'], ['bat', 'on'], ['str', 'on'], ['str', 'off'], ['off', 'trn'], ['srv', 'on']],
    scenarios: [
      { name: 'Define and materialise', intro: 'Write the feature once; the platform computes it for both worlds.', steps: [
        { at: 'def', msg: 'user_orders_30d: count(orders) by user, window 30d', text: 'A data scientist registers the feature with its source, entity key, window and freshness target.' },
        { from: 'def', to: 'bat', msg: 'backfill 2 years of history', text: 'The batch job computes historical values with timestamps.' },
        { from: 'bat', to: 'off', msg: '(user, ts, value) rows', text: 'The offline store keeps every value with its timestamp, which is what makes point-in-time joins possible.' },
        { from: 'def', to: 'str', msg: 'same definition, compiled for the stream', text: 'Using one definition for both paths prevents the classic bug where training and serving compute a feature differently.' },
        { from: 'str', to: 'on', msg: 'user 81 → 6 (updated 3 s ago)', res: true, text: 'The online store holds only the latest value per key, fast to read.' }
      ] },
      { name: 'Train and serve', intro: 'Same features, different access patterns.', steps: [
        { from: 'off', to: 'trn', msg: 'point-in-time join on 50M labelled events', text: 'For each label, fetch the feature value as of the label\'s timestamp.' },
        { at: 'trn', msg: 'model v12 records feature list + versions', state: { trn: 'v12' }, text: 'The model is tied to exact feature versions so serving asks for the same ones.' },
        { from: 'srv', to: 'on', msg: 'get features [orders_30d, avg_basket] for user 81', text: 'Online reads take a few milliseconds, batched per request.' },
        { at: 'on', msg: 'value is 2 hours stale (stream lag)', bad: true, text: 'Freshness is monitored per feature against its target; stale features alert.' },
        { at: 'srv', msg: 'predict with defaults for missing or stale', res: true, text: 'Serving falls back to defaults rather than failing the request.' }
      ] }
    ]
  }));
}
