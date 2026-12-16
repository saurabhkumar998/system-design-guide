/* Visuals for Arch 25 problems: job scheduler, worker queue, message broker. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };

  /* ================= Job scheduler ================= */
  SD.register('js-flow', box => SD.stepper(box, {
    title: 'A distributed job scheduler', h: 360,
    nodes: [
      { id: 'u', label: 'Client', sub: 'API caller', kind: 'client', x: 80, y: 70, w: 120, badge: 'above' },
      { id: 'api', label: 'Job API', kind: 'svc', x: 260, y: 70, w: 120, badge: 'above' },
      { id: 'db', label: 'Jobs DB', sub: 'partitioned by time bucket', kind: 'db', x: 470, y: 70, w: 200, h: 56, badge: 'above' },
      { id: 'sc', label: 'Scheduler shard 3', sub: 'owns buckets via lease', kind: 'svc', x: 470, y: 210, w: 200 },
      { id: 'q', label: 'Ready queue', kind: 'queue', x: 470, y: 320, w: 160, badge: 'below' },
      { id: 'w', label: 'Worker', kind: 'svc', x: 760, y: 320, w: 120, badge: 'below' },
      { id: 'zk', label: 'Coordinator', sub: 'etcd / ZooKeeper', kind: 'edge', x: 760, y: 210, w: 170, badge: 'above' }
    ],
    edges: [['u', 'api'], ['api', 'db'], ['db', 'sc'], ['sc', 'q'], ['q', 'w'], ['w', 'db'], ['sc', 'zk']],
    scenarios: [
      { name: 'Schedule and run', intro: 'A job is saved with its next run time and picked up when that time arrives.', steps: [
        { from: 'u', to: 'api', msg: 'POST /jobs cron="0 9 * * *"', text: 'The client registers a daily report job. The API validates the cron expression and computes the next run time, 09:00 tomorrow.' },
        { from: 'api', to: 'db', msg: 'INSERT next_run=09:00, bucket=09:00', state: { db: 'job 77 due 09:00' }, text: 'The job row is stored with an index on next_run_at (here, in a one-minute time bucket) so due jobs can be found cheaply.' },
        { from: 'db', to: 'sc', msg: '09:00: SELECT due in my buckets', text: 'Each scheduler shard polls only the buckets it owns, every second, a little ahead of time.' },
        { at: 'sc', msg: 'claim: status=QUEUED, version+1', state: { sc: 'claimed job 77' }, text: 'It claims the run with a conditional update (compare-and-set on a version), so two schedulers can never both enqueue the same run.' },
        { from: 'sc', to: 'q', msg: 'enqueue run 77@09:00', text: 'It pushes a run record onto the ready queue and computes the next run time for tomorrow.' },
        { from: 'q', to: 'w', msg: 'lease 5 min', text: 'A worker takes the run with a lease, sends heartbeats while it works, and executes it.' },
        { from: 'w', to: 'db', msg: 'run 77: SUCCEEDED', res: true, state: { db: 'job 77 next 09:00 +1d' }, text: 'The worker records the result. The run id (job + scheduled time) makes retries idempotent.' }
      ] },
      { name: 'Scheduler shard dies', intro: 'Leases make ownership move to a healthy shard.', steps: [
        { at: 'sc', msg: 'crash', bad: true, state: { sc: 'DOWN' }, text: 'Scheduler shard 3 crashes and stops renewing its lease on its buckets.' },
        { at: 'zk', msg: 'lease expires after 10 s', hot: ['zk'], text: 'The coordinator lets the lease expire and gives the buckets to another shard, with a higher fencing token.' },
        { from: 'db', to: 'sc', msg: 'new owner scans from last checkpoint', state: { sc: 'shard 5 now owns' }, text: 'The new owner scans from the last checkpoint, so jobs due during the outage run late, not never.' },
        { at: 'sc', msg: 'stale owner writes rejected', res: true, text: 'If the old shard comes back confused, its writes carry an old fencing token and the database rejects them.' }
      ] },
      { name: 'Worker dies mid-run', intro: 'The run is retried with backoff, but only after the lease runs out.', steps: [
        { from: 'q', to: 'w', msg: 'run 81 leased', text: 'A worker takes run 81 and starts working.' },
        { at: 'w', msg: 'worker killed', bad: true, state: { w: 'DOWN' }, text: 'The machine dies; heartbeats stop.' },
        { at: 'q', msg: 'lease expires → visible again', state: { q: 'run 81 attempt 2' }, text: 'After the lease times out the run becomes available again, with attempt = 2 and an exponential backoff delay.' },
        { from: 'q', to: 'w', msg: 'another worker retries', res: true, state: { w: 'retrying run 81' }, text: 'Delivery is at least once, so the job handler must be idempotent. After max attempts it goes to a dead-letter list and someone is alerted.' }
      ] }
    ]
  }));

  SD.register('js-buckets', box => {
    const fig = SD.frame(box, 'Time buckets: how due jobs are found', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="go">Run clock</button><button class="vbtn" id="add">Add 50 jobs in the next 10 min</button><button class="vbtn" id="burst">Add 400 jobs at :05 (top of a cron hour)</button><button class="vbtn danger" id="kill">Kill scheduler for 2 min</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 230" role="img" aria-label="Jobs per minute bucket"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-t">09:00</b><span>clock</span></div><div class="kpi"><b id="k-r">0</b><span>runs dispatched</span></div><div class="kpi hot"><b id="k-l">0 s</b><span>worst lateness</span></div><div class="kpi"><b id="k-c">0</b><span>dispatch rate cap (runs/min)</span></div></div>
      <p class="note" id="msg">Each bar is a one-minute bucket. The scheduler only reads the bucket at the clock hand, so the cost per poll does not grow with the total number of jobs.</p>`;
    const $ = id => b.querySelector('#' + id);
    const CAP = 150; let t = 0, buckets = new Array(12).fill(0).map(() => Math.floor(Math.random() * 40)), done = 0, late = 0, backlog = 0, killed = 0, timer = null;
    $('k-c').textContent = CAP;
    function draw() {
      const W = 60, max = Math.max(200, ...buckets, backlog);
      let s = '';
      buckets.forEach((n, i) => {
        const x = 40 + i * W, h = n / max * 160, cur = i === 0;
        s += `<rect x="${x}" y="${190 - h}" width="${W - 10}" height="${h}" rx="3" fill="${cur ? 'var(--k-cache)' : 'var(--k-db)'}" opacity="${cur ? 1 : .75}"/>`;
        s += `<text x="${x + (W - 10) / 2}" y="208" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">${clock(t + i)}</text>`;
        if (n) s += `<text x="${x + (W - 10) / 2}" y="${184 - h}" text-anchor="middle" style="font:600 11px Inter;fill:var(--ink)">${n}</text>`;
      });
      if (backlog) s += `<rect x="770" y="${190 - backlog / max * 160}" width="34" height="${backlog / max * 160}" rx="3" fill="#e8251a"/><text x="787" y="208" text-anchor="middle" style="font:11px Inter;fill:#e8251a">late</text><text x="787" y="${184 - backlog / max * 160}" text-anchor="middle" style="font:600 11px Inter;fill:#e8251a">${backlog}</text>`;
      s += `<path d="M40 22 L90 22" stroke="var(--k-cache)" stroke-width="3"/><text x="96" y="26" style="font:12px Inter;fill:var(--mute)">bucket being read now</text>`;
      if (killed) s += `<text x="420" y="26" style="font:600 12px Inter;fill:#e8251a">scheduler down: lease expires, another shard takes over</text>`;
      b.querySelector('svg').innerHTML = s;
      $('k-t').textContent = clock(t); $('k-r').textContent = SD.fmt(done); $('k-l').textContent = late ? (late >= 60 ? Math.round(late / 60) + ' min' : late + ' s') : '0 s';
    }
    function clock(m) { const h = 9 + Math.floor(m / 60), mm = m % 60; return h + ':' + String(mm).padStart(2, '0'); }
    function step() {
      if (killed) { killed--; backlog += buckets.shift(); buckets.push(Math.floor(Math.random() * 40)); t++; late = Math.max(late, 60 * (killed + 1)); draw(); return; }
      let todo = backlog + buckets[0];
      const n = Math.min(CAP, todo); done += n; todo -= n;
      if (todo > 0) late = Math.max(late, 60);
      backlog = todo; buckets.shift(); buckets.push(Math.floor(Math.random() * 40)); t++;
      $('msg').textContent = backlog ? 'The bucket held more runs than the dispatch cap, so the rest spill into the next minute and run late. Spread cron jobs with jitter, or add scheduler shards.' : 'Each bar is a one-minute bucket. The scheduler only reads the bucket at the clock hand, so the cost per poll does not grow with the total number of jobs.';
      draw();
    }
    $('go').onclick = () => { if (timer) { clearInterval(timer); timer = null; $('go').textContent = 'Run clock'; return; } timer = setInterval(step, 700); $('go').textContent = 'Pause'; };
    $('add').onclick = () => { for (let i = 0; i < 50; i++) buckets[Math.floor(Math.random() * 10)]++; draw(); };
    $('burst').onclick = () => { buckets[5] += 400; draw(); };
    $('kill').onclick = () => { killed = 2; draw(); };
    draw();
    autostop(fig, () => clearInterval(timer));
  });

  /* ================= Worker queue ================= */
  SD.register('wq-flow', box => SD.stepper(box, {
    title: 'Life of a task in a worker queue', h: 340,
    nodes: [
      { id: 'p', label: 'Producer', sub: 'web app', kind: 'svc', x: 90, y: 170, w: 130 },
      { id: 'q', label: 'Task queue', sub: 'visible / in flight', kind: 'queue', x: 330, y: 170, w: 170, badge: 'above' },
      { id: 'w1', label: 'Worker A', kind: 'svc', x: 580, y: 80, w: 130, badge: 'above' },
      { id: 'w2', label: 'Worker B', kind: 'svc', x: 580, y: 260, w: 130, badge: 'below' },
      { id: 'dlq', label: 'Dead-letter queue', kind: 'bad', x: 330, y: 300, w: 190, badge: 'below' },
      { id: 'st', label: 'Result store', kind: 'db', x: 800, y: 170, w: 130, h: 56, badge: 'above' }
    ],
    edges: [['p', 'q'], ['q', 'w1'], ['q', 'w2'], ['w1', 'st'], ['w2', 'st'], ['q', 'dlq']],
    scenarios: [
      { name: 'Happy path', intro: 'Pull, process, acknowledge.', steps: [
        { from: 'p', to: 'q', msg: 'resize image 9 (id t-9)', state: { q: 't-9 visible' }, text: 'The web request enqueues a task and returns 202 to the user immediately.' },
        { from: 'q', to: 'w1', msg: 'receive, visibility 60 s', state: { q: 't-9 in flight until 12:01' }, text: 'Worker A pulls the task. The queue hides it from other workers for 60 seconds instead of deleting it.' },
        { from: 'w1', to: 'st', msg: 'write result for t-9', text: 'The worker does the work and stores the result, keyed by task id.' },
        { from: 'w1', to: 'q', msg: 'ACK t-9', res: true, state: { q: 'empty' }, text: 'Only now is the task deleted. If the worker had died before this, the task would reappear.' }
      ] },
      { name: 'Worker crashes', intro: 'The visibility timeout gives at-least-once delivery.', steps: [
        { from: 'q', to: 'w1', msg: 'receive t-9', state: { q: 't-9 in flight' }, text: 'Worker A takes the task.' },
        { at: 'w1', msg: 'out of memory', bad: true, state: { w1: 'DOWN' }, text: 'Worker A dies without acknowledging.' },
        { at: 'q', msg: 'timeout: t-9 visible again', state: { q: 't-9 visible, attempt 2' }, text: 'After 60 seconds the task becomes visible again with a higher receive count.' },
        { from: 'q', to: 'w2', msg: 'receive t-9', text: 'Worker B gets it.' },
        { from: 'w2', to: 'st', msg: 'upsert result t-9', res: true, text: 'Because the result is keyed by task id, running the task twice does no harm. Long tasks extend their visibility with heartbeats.' }
      ] },
      { name: 'Poison message', intro: 'A task that always fails must not block the queue forever.', steps: [
        { from: 'q', to: 'w1', msg: 'receive t-13 (corrupt file)', text: 'This task crashes every worker that tries it.' },
        { at: 'w1', msg: 'fails, retry in 2 s, 4 s, 8 s …', bad: true, text: 'The task is retried with exponential backoff and jitter, so a broken dependency is not hammered.' },
        { at: 'q', msg: 'receive count = 5 = max', state: { q: 't-13 moved' }, text: 'After the maximum attempts the queue stops retrying.' },
        { from: 'q', to: 'dlq', msg: 'move t-13 + last error', res: true, state: { dlq: '1 task, alert fired' }, text: 'It goes to the dead-letter queue with the error, an alert fires, and someone can fix and replay it.' }
      ] }
    ]
  }));

  SD.register('wq-fair', box => {
    const fig = SD.frame(box, 'Multi-tenant fairness', 'Simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="go">Run</button><button class="vbtn" id="reset">Reset</button>
      <label class="chk"><input type="checkbox" id="fair"> Per-tenant queues, round robin</label></div>
      <div class="vgrid"><label><span>Big tenant dumps tasks<output id="o-big"></output></span><input type="range" id="big" min="0" max="5000" step="100" value="3000"></label>
      <label><span>Workers (10 tasks/s each)<output id="o-w"></output></span><input type="range" id="w" min="1" max="40" value="10"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 170" role="img" aria-label="Queue contents by tenant"></svg></div>
      <div class="kpis"><div class="kpi hot"><b id="k-small">0 s</b><span>wait for small tenants' tasks</span></div><div class="kpi"><b id="k-big">0 s</b><span>wait for big tenant's tasks</span></div><div class="kpi"><b id="k-q">0</b><span>tasks waiting</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    const T = ['#e8251a', '#2f5fd0', '#0f8b8d', '#7a4fd6', '#59636e'];
    let queue = [], now = 0, timer = null, waitS = 0, waitB = 0;
    function reset() { queue = []; now = 0; for (let i = 0; i < +$('big').value; i++) queue.push({ t: 0, at: 0 }); waitS = waitB = 0; draw(); }
    function tick() {
      now += 1;
      for (let k = 1; k < 5; k++) for (let i = 0; i < 4; i++) queue.push({ t: k, at: now });
      for (let i = 0; i < 30; i++) queue.push({ t: 0, at: now });
      let cap = +$('w').value * 10;
      if ($('fair').checked) {
        const by = [[], [], [], [], []]; queue.forEach(x => by[x.t].push(x));
        let served = true; const out = [];
        while (cap > 0 && served) { served = false; for (const l of by) if (l.length && cap > 0) { out.push(l.shift()); cap--; served = true; } }
        out.forEach(x => x.t ? (waitS = now - x.at) : (waitB = now - x.at));
        queue = by.flat().sort((a, c) => a.at - c.at);
      } else {
        const out = queue.splice(0, cap);
        out.forEach(x => x.t ? (waitS = now - x.at) : (waitB = now - x.at));
        const firstSmall = queue.find(x => x.t); if (firstSmall) waitS = Math.max(waitS, now - firstSmall.at + Math.floor(queue.indexOf(firstSmall) / Math.max(1, +$('w').value * 10)));
      }
      draw();
    }
    function draw() {
      const cnt = [0, 0, 0, 0, 0]; queue.forEach(x => cnt[x.t]++);
      const max = Math.max(200, ...cnt), names = ['Big tenant', 'Tenant B', 'Tenant C', 'Tenant D', 'Tenant E'];
      let s = `<text x="30" y="20" style="font:12px Inter;fill:var(--mute)">Tasks waiting, by tenant</text>`;
      cnt.forEach((c, i) => { const y = 32 + i * 26, w = c / max * 600;
        s += `<text x="30" y="${y + 14}" style="font:12px Inter;fill:var(--ink)">${names[i]}</text><rect x="130" y="${y}" width="${Math.max(2, w)}" height="18" rx="3" fill="${T[i]}"/><text x="${136 + w}" y="${y + 14}" style="font:600 12px Inter;fill:var(--ink)">${SD.fmt(c)}</text>`; });
      b.querySelector('svg').innerHTML = s;
      $('k-small').textContent = waitS + ' s'; $('k-big').textContent = waitB + ' s'; $('k-q').textContent = SD.fmt(queue.length);
      $('o-big').textContent = ': ' + SD.fmt(+$('big').value) + ' tasks'; $('o-w').textContent = ': ' + $('w').value;
      $('msg').textContent = $('fair').checked ? 'Each tenant has its own queue and workers take from them in turn, so small tenants keep a short wait while the big tenant drains at the leftover rate. Add per-tenant rate limits or weights on top.' : 'One shared FIFO queue: every small tenant waits behind the big tenant\'s backlog. Tick the box to give each tenant its own queue.';
    }
    $('go').onclick = () => { if (timer) { clearInterval(timer); timer = null; $('go').textContent = 'Run'; return; } timer = setInterval(tick, 400); $('go').textContent = 'Pause'; };
    $('reset').onclick = reset; $('big').oninput = () => { $('o-big').textContent = ': ' + SD.fmt(+$('big').value) + ' tasks'; };
    $('w').oninput = draw; $('fair').onchange = draw;
    reset();
    autostop(fig, () => clearInterval(timer));
  });

  /* ================= Message broker ================= */
  SD.register('mb-flow', box => SD.stepper(box, {
    title: 'Inside a log-based message broker', h: 360,
    nodes: [
      { id: 'p', label: 'Producer', sub: 'batches + key', kind: 'svc', x: 90, y: 180, w: 130 },
      { id: 'l', label: 'Broker 1', sub: 'leader of orders-2', kind: 'queue', x: 340, y: 180, w: 170, badge: 'above' },
      { id: 'f1', label: 'Broker 2', sub: 'follower', kind: 'queue', x: 340, y: 60, w: 150, badge: 'above' },
      { id: 'f2', label: 'Broker 3', sub: 'follower', kind: 'queue', x: 340, y: 300, w: 150, badge: 'below' },
      { id: 'c', label: 'Consumer group', sub: 'billing', kind: 'svc', x: 640, y: 180, w: 160, badge: 'above' },
      { id: 'meta', label: 'Controller', sub: 'Raft metadata quorum', kind: 'edge', x: 640, y: 60, w: 190, badge: 'above' }
    ],
    edges: [['p', 'l'], ['l', 'f1'], ['l', 'f2'], ['l', 'c'], ['meta', 'l'], ['meta', 'f1']],
    scenarios: [
      { name: 'Publish and consume', intro: 'Writes are appends; reads are sequential scans from an offset.', steps: [
        { at: 'p', msg: 'partition = hash("order-55") mod 12 = 2', text: 'The producer picks the partition from the key so all events of one order stay in order. It batches and compresses messages for throughput.' },
        { from: 'p', to: 'l', msg: 'produce batch, acks=all', state: { l: 'append @ offset 1042' }, text: 'The leader appends the batch to the end of the partition\'s active segment file. Appends are sequential disk writes, very fast.' },
        { from: 'l', to: 'f1', msg: 'follower fetches 1042', state: { f1: 'has 1042' }, text: 'Followers pull new data from the leader, just like consumers.' },
        { from: 'l', to: 'f2', msg: 'follower fetches 1042', state: { f2: 'has 1042', l: 'high watermark 1042' }, text: 'When all in-sync replicas have it, the high watermark advances. Only then is the write acknowledged and visible to consumers.' },
        { from: 'l', to: 'p', msg: 'ack offset 1042', text: 'The producer gets its acknowledgement. With idempotent producers, a retried batch is de-duplicated by producer id and sequence number.' },
        { from: 'c', to: 'l', msg: 'fetch from offset 1040', text: 'The consumer pulls from its own position. The broker serves it from page cache with zero-copy sendfile.' },
        { from: 'l', to: 'c', msg: 'records 1040–1042', res: true, state: { c: 'commit offset 1043' }, text: 'After processing, the consumer commits its next offset. Messages are not deleted on read; retention deletes old segments later.' }
      ] },
      { name: 'Leader fails', intro: 'The controller promotes an in-sync follower.', steps: [
        { at: 'l', msg: 'broker 1 dies', bad: true, state: { l: 'DOWN' }, text: 'Broker 1, leader for orders-2, stops heartbeating to the controller.' },
        { at: 'meta', msg: 'pick leader from in-sync set', hot: ['meta'], state: { f1: 'LEADER epoch 8' }, text: 'The controller picks broker 2, which is in the in-sync replica set, and bumps the leader epoch. No acknowledged write is lost, because acknowledged writes are on every in-sync replica.' },
        { from: 'meta', to: 'f1', msg: 'new metadata', text: 'Producers and consumers refresh metadata and reconnect to broker 2.' },
        { at: 'f1', msg: 'old leader rejoins, truncates', res: true, text: 'When broker 1 returns it truncates any unacknowledged tail to the new leader\'s log (using the leader epoch), then catches up as a follower.' }
      ] }
    ]
  }));

  SD.register('mb-log', box => {
    const fig = SD.frame(box, 'A partition is a log of segments', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn primary" id="pub">Publish 5</button><button class="vbtn" id="ca">Consumer A reads 3</button><button class="vbtn" id="cb">Consumer B reads 3</button><button class="vbtn danger" id="ret">Run retention (keep 3 segments)</button></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 220" role="img" aria-label="Partition log"></svg></div>
      <p class="note" id="msg">Each segment holds 8 messages. New messages append to the active (last) segment. Each consumer group keeps its own offset; reading does not delete anything.</p>`;
    const $ = id => b.querySelector('#' + id);
    let start = 0, end = 12, a = 4, bb = 0; const SEG = 8;
    function draw(msg) {
      const first = Math.floor(start / SEG) * SEG, cells = end - first, W = Math.min(22, 760 / Math.max(cells, 1)); let s = '';
      for (let o = first; o < end; o++) {
        const x = 30 + (o - first) * W, gone = o < start;
        s += `<rect x="${x}" y="80" width="${W - 2}" height="40" rx="2" fill="${gone ? 'none' : 'var(--k-queue)'}" stroke="var(--line)" opacity="${gone ? .3 : 1}"/>`;
        if (o % SEG === 0) s += `<line x1="${x - 1}" y1="68" x2="${x - 1}" y2="130" stroke="var(--ink)" stroke-width="2"/><text x="${x + 2}" y="64" style="font:11px Inter;fill:var(--mute)">segment ${o / SEG}${o + SEG > end ? ' (active)' : ''}</text>`;
        if (W > 18 || o % 5 === 0) s += `<text x="${x + W / 2 - 1}" y="105" text-anchor="middle" style="font:10px Inter;fill:#fff">${o}</text>`;
      }
      const mark = (off, lab, y, col) => { const x = 30 + (off - first) * W; s += `<path d="M${x} ${y} L${x} 126" stroke="${col}" stroke-width="2"/><text x="${x + 4}" y="${y + 4}" style="font:600 12px Inter;fill:${col}">${lab} @ ${off}</text>`; };
      mark(a, 'Consumer A', 160, 'var(--k-cache)'); mark(bb, 'Consumer B', 190, 'var(--k-db)');
      s += `<text x="30" y="30" style="font:12px Inter;fill:var(--mute)">log start offset ${start} · end offset ${end} · lag A ${end - a} · lag B ${end - bb}</text>`;
      b.querySelector('svg').innerHTML = s;
      if (msg) $('msg').textContent = msg;
    }
    $('pub').onclick = () => { end += 5; draw('Appended 5 messages to the active segment. When it fills, the broker rolls a new segment file.'); };
    $('ca').onclick = () => { a = Math.min(end, a + 3); draw('Consumer A fetched 3 messages and committed its new offset.'); };
    $('cb').onclick = () => { bb = Math.min(end, bb + 3); draw('Consumer B moves independently: a slow consumer does not slow the producer or other groups.'); };
    $('ret').onclick = () => {
      const segs = Math.ceil(end / SEG) - Math.floor(start / SEG); if (segs <= 3) { draw('Only 3 segments exist, nothing to delete.'); return; }
      start = (Math.ceil(end / SEG) - 3) * SEG; let m = 'Retention deleted whole old segment files (cheap: one file delete, no per-message work).';
      if (a < start || bb < start) { m += ' A consumer was behind the new log start: its offset is now invalid and it resets to the earliest message, skipping data. Alert on lag before retention bites.'; a = Math.max(a, start); bb = Math.max(bb, start); }
      draw(m);
    };
    draw();
  });

  SD.register('mb-size', box => {
    const fig = SD.frame(box, 'Broker cluster sizing', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Messages per second<output id="o-q"></output></span><input type="range" id="q" min="3" max="7" step=".1" value="6"></label>
      <label><span>Average message size<output id="o-s"></output></span><input type="range" id="s" min="100" max="10000" step="100" value="1000"></label>
      <label><span>Retention<output id="o-r"></output></span><input type="range" id="r" min="1" max="30" value="7"></label>
      <label><span>Consumer groups reading everything<output id="o-g"></output></span><input type="range" id="g" min="1" max="10" value="3"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-in">0</b><span>ingress</span></div><div class="kpi"><b id="k-st">0</b><span>disk incl. 3 replicas</span></div><div class="kpi"><b id="k-net">0</b><span>cluster egress (replication + consumers)</span></div><div class="kpi hot"><b id="k-b">0</b><span>brokers (12 TB disk, 300 MB/s net each)</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const Q = 10 ** +$('q').value, S = +$('s').value, R = +$('r').value, G = +$('g').value;
      const inB = Q * S, disk = inB * 86400 * R * 3, out = inB * (2 + G);
      const byDisk = Math.ceil(disk / 12e12 / .7), byNet = Math.ceil((inB * 3 + out) / 300e6 / .6), n = Math.max(3, byDisk, byNet);
      $('k-in').textContent = SD.bytes(inB) + '/s'; $('k-st').textContent = SD.bytes(disk); $('k-net').textContent = SD.bytes(out) + '/s'; $('k-b').textContent = n;
      $('o-q').textContent = ': ' + SD.fmt(Math.round(Q)); $('o-s').textContent = ': ' + SD.bytes(S); $('o-r').textContent = ': ' + R + ' days'; $('o-g').textContent = ': ' + G;
      $('msg').textContent = (byDisk >= byNet ? 'Disk for retention decides the cluster size: consider tiered storage (old segments in object storage). ' : 'Network decides the cluster size: every extra consumer group adds a full copy of egress. ') + 'Assumes disks 70% full and network 60% busy at peak.';
    }
    b.addEventListener('input', draw); draw();
  });
}
