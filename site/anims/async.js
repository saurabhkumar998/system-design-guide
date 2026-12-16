/* Visuals for Module 5: Async and events. */
{
  const autostop = (fig, stop) => { const mo = new MutationObserver(() => { if (!document.body.contains(fig)) { stop(); mo.disconnect(); } }); mo.observe(document.body, { childList: true, subtree: true }); };
  const NS = 'http://www.w3.org/2000/svg';

  /* ---------- Queue vs pub/sub ---------- */
  SD.register('queue-vs-pubsub', box => SD.stepper(box, {
    title: 'Work queue vs publish/subscribe', h: 330,
    nodes: [
      { id: 'p', label: 'Order service', kind: 'svc', x: 100, y: 165, w: 140 },
      { id: 'q', label: 'Broker', sub: 'queue or topic', kind: 'queue', x: 340, y: 165, w: 140, badge: 'above' },
      { id: 'a', label: 'Consumer A', kind: 'svc', x: 640, y: 60, w: 150 },
      { id: 'b', label: 'Consumer B', kind: 'svc', x: 640, y: 165, w: 150 },
      { id: 'c', label: 'Consumer C', kind: 'svc', x: 640, y: 270, w: 150 }
    ],
    edges: [['p', 'q'], ['q', 'a'], ['q', 'b'], ['q', 'c']],
    scenarios: [
      { name: 'Work queue', intro: 'Point to point: each message is handled by exactly one of the competing consumers.', state: { a: 'email worker 1', b: 'email worker 2', c: 'email worker 3' }, steps: [
        { from: 'p', to: 'q', msg: 'send email #1, #2, #3', state: { q: '3 waiting' }, text: 'The producer puts three jobs on one queue and returns to the user straight away.' },
        { from: 'q', to: 'a', msg: '#1', state: { q: '2 waiting' }, text: 'The broker hands job 1 to a free worker. No other worker will see it unless this one fails to acknowledge it.' },
        { from: 'q', to: 'b', msg: '#2', state: { q: '1 waiting' }, text: 'Job 2 goes to another worker. Adding workers adds throughput: this is how a queue scales.' },
        { from: 'q', to: 'c', msg: '#3', state: { q: 'empty' }, text: 'Job 3 goes to the third worker. Each email is sent once, by one worker.' },
        { from: 'a', to: 'q', msg: 'ack #1', res: true, text: 'After finishing, the worker acknowledges, and only then does the broker delete the job.' }
      ] },
      { name: 'Publish / subscribe', intro: 'Fan-out: every subscriber gets its own copy of every event.', state: { a: 'email service', b: 'inventory service', c: 'analytics' }, steps: [
        { from: 'p', to: 'q', msg: 'OrderPlaced #9', state: { q: 'topic: orders' }, text: 'The order service publishes one fact: "order 9 was placed". It does not know or care who listens.' },
        { from: 'q', to: 'a', msg: 'OrderPlaced #9', text: 'The email service gets a copy and sends a confirmation.' },
        { from: 'q', to: 'b', msg: 'OrderPlaced #9', text: 'Inventory gets its own copy and reserves stock.' },
        { from: 'q', to: 'c', msg: 'OrderPlaced #9', text: 'Analytics gets a third copy. Adding a new subscriber needs no change to the order service. That decoupling is the point of pub/sub.' },
        { at: 'q', msg: 'each subscriber = own queue', hot: ['q'], text: 'In practice each subscriber gets its own queue (or consumer group), and inside that it can still have several competing workers.' }
      ] }
    ]
  }));

  /* ---------- Queue depth / consumer lag simulator ---------- */
  SD.register('queue-lag', box => {
    const fig = SD.frame(box, 'Queue depth simulator', 'Interactive simulator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Producer rate<output id="o-in"></output></span><input type="range" id="in" min="100" max="3000" step="100" value="800"></label>
        <label><span>Consumers<output id="o-c"></output></span><input type="range" id="c" min="1" max="20" value="4"></label>
        <label><span>Time per message<output id="o-t"></output></span><input type="range" id="t" min="1" max="50" value="5"></label>
      </div>
      <div style="display:flex;flex-wrap:wrap;gap:8px 28px;margin-bottom:10px"><button class="vbtn" id="spike">Traffic spike ×4 for 10 s</button><label class="chk"><input type="checkbox" id="auto"> Autoscale consumers on lag</label><label class="chk"><input type="checkbox" id="slowdb"> Downstream database slows (×3)</label></div>
      <canvas class="spark" aria-label="Queue depth over time"></canvas>
      <div class="kpis"><div class="kpi"><b id="k-in">0</b><span>arriving per second</span></div><div class="kpi"><b id="k-out">0</b><span>processed per second</span></div><div class="kpi hot"><b id="k-d">0</b><span>messages waiting</span></div><div class="kpi"><b id="k-w">0</b><span>wait for a new message</span></div></div>
      <p class="note">A queue only absorbs a burst. If messages arrive faster than consumers can process them for a long time, the backlog and the wait grow without limit. Capacity = consumers × (1000 ÷ ms per message).</p>`;
    const $ = id => b.querySelector('#' + id);
    let depth = 0, spikeLeft = 0, hist = [], timer;
    function tick() {
      const t = +$('t').value * ($('slowdb').checked ? 3 : 1);
      if ($('auto').checked) {
        const cap = +$('c').value * 1000 / t;
        if (depth / Math.max(cap, 1) > 2 && +$('c').value < 20) $('c').value = +$('c').value + 1;
        else if (depth < cap * 0.1 && +$('c').value > 2 && Math.random() < 0.1) $('c').value = +$('c').value - 1;
      }
      const rate = +$('in').value * (spikeLeft > 0 ? 4 : 1);
      if (spikeLeft > 0) spikeLeft--;
      const cap = +$('c').value * 1000 / t;
      const arrive = rate / 10, out = Math.min(depth + arrive, cap / 10);
      depth = Math.max(0, depth + arrive - out);
      hist.push(depth); if (hist.length > 300) hist.shift();
      $('k-in').textContent = SD.fmt(rate);
      $('k-out').textContent = SD.fmt(Math.round(out * 10));
      $('k-d').textContent = SD.fmt(Math.round(depth));
      const wait = cap ? depth / cap : 0;
      $('k-w').textContent = wait < 1 ? Math.round(wait * 1000) + ' ms' : wait < 120 ? wait.toFixed(1) + ' s' : (wait / 60).toFixed(1) + ' min';
      labels();
      SD.spark(fig.querySelector('canvas'), [{ values: hist, color: '#7a4fd6' }], { max: Math.max(100, ...hist), len: 300, top: SD.fmt(Math.round(Math.max(100, ...hist))) + ' messages waiting' });
    }
    function labels() {
      $('o-in').textContent = ': ' + SD.fmt(+$('in').value) + ' msg/s';
      $('o-c').textContent = ': ' + $('c').value + ' (capacity ' + SD.fmt(Math.round(+$('c').value * 1000 / (+$('t').value * ($('slowdb').checked ? 3 : 1)))) + '/s)';
      $('o-t').textContent = ': ' + $('t').value + ' ms';
    }
    $('spike').onclick = () => { spikeLeft = 100; };
    labels();
    timer = setInterval(tick, 100);
    autostop(fig, () => clearInterval(timer));
  });

  /* ---------- Acks, redelivery and dead letters ---------- */
  SD.register('mq-ack', box => SD.stepper(box, {
    title: 'Acknowledgements, retries and the dead-letter queue', h: 320,
    nodes: [
      { id: 'q', label: 'Queue', kind: 'queue', x: 110, y: 150, w: 130, badge: 'above' },
      { id: 'w', label: 'Worker', kind: 'svc', x: 400, y: 150, w: 130, badge: 'above' },
      { id: 'db', label: 'Payments DB', kind: 'db', x: 680, y: 80, w: 140, h: 56 },
      { id: 'dlq', label: 'Dead-letter queue', kind: 'queue', x: 680, y: 250, w: 170 }
    ],
    edges: [['q', 'w'], ['w', 'db'], ['q', 'dlq']],
    scenarios: [
      { name: 'Worker crashes', intro: 'At-least-once delivery: a message is only deleted after an ack, so a crash means it is delivered again.', state: { q: 'msg 41 visible' }, steps: [
        { from: 'q', to: 'w', msg: 'msg 41', state: { q: 'msg 41 in flight (30 s)' }, text: 'The broker delivers message 41 and hides it from other workers for a visibility timeout of 30 seconds.' },
        { from: 'w', to: 'db', msg: 'charge card', state: { db: 'charge 41 written' }, text: 'The worker does the work: it records a charge.' },
        { at: 'w', msg: 'crash before ack', bad: true, state: { w: 'restarting' }, text: 'The worker dies before it can acknowledge. The broker cannot tell the work was done.' },
        { at: 'q', msg: 'timeout expires', state: { q: 'msg 41 visible again' }, hot: ['q'], text: 'After 30 seconds with no ack, the message becomes visible again.' },
        { from: 'q', to: 'w', msg: 'msg 41 (again)', bad: true, text: 'It is delivered a second time. Without an idempotency check, the card is charged twice. This is why consumers must be idempotent.' }
      ] },
      { name: 'Poison message', intro: 'A message that always fails must not block the queue forever.', state: { q: 'msg 77, attempt 1' }, steps: [
        { from: 'q', to: 'w', msg: 'msg 77', text: 'Message 77 has a malformed field.' },
        { at: 'w', msg: 'exception → nack', bad: true, text: 'Processing throws. The worker negatively acknowledges (or just does not ack).' },
        { from: 'q', to: 'w', msg: 'retry with backoff', state: { q: 'msg 77, attempt 4' }, bad: true, text: 'The broker retries with growing delays: 1 s, 5 s, 30 s. It keeps failing.' },
        { from: 'q', to: 'dlq', msg: 'max attempts → DLQ', state: { q: 'moved on', dlq: '1 message' }, text: 'After the maximum attempts, the message is moved to a dead-letter queue so the rest of the queue keeps flowing.' },
        { at: 'dlq', msg: 'alert, inspect, replay', res: true, text: 'An alert fires on DLQ depth. An engineer fixes the bug or the data, then replays the message into the main queue.' }
      ] }
    ]
  }));

  /* ---------- Kafka partitions and consumer groups ---------- */
  SD.register('kafka-groups', box => {
    const fig = SD.frame(box, 'Kafka partitions and a consumer group', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><input id="key" value="user-17" aria-label="Message key"><button class="vbtn primary" id="send">Produce with key</button><button class="vbtn" id="burst">Produce 20 random</button><button class="vbtn" id="add">Add consumer</button><button class="vbtn danger" id="rm">Remove consumer</button><button class="vbtn" id="consume">Consume</button></div>
      <div class="stage" style="padding:0;margin-top:10px"><svg viewBox="0 0 820 360" role="img" aria-label="Six partitions assigned to consumers"></svg></div>
      <ul class="log" id="log"></ul>
      <p class="note">The key is hashed to pick a partition, so all events for one key stay in order in one partition. Within a group, each partition is read by exactly one consumer. More consumers than partitions leaves some idle.</p>`;
    const $ = id => b.querySelector('#' + id);
    const P = 6, logs = Array.from({ length: P }, () => []), committed = Array(P).fill(0);
    let consumers = ['C1', 'C2'];
    const hash = s => { let h = 0; for (const ch of s) h = (h * 31 + ch.charCodeAt(0)) >>> 0; return h; };
    const owner = p => consumers.length ? consumers[p % consumers.length] : null;
    const say = t => { const li = document.createElement('li'); li.innerHTML = t; $('log').prepend(li); while ($('log').children.length > 3) $('log').lastChild.remove(); };
    const col = ['#2f5fd0', '#0f8b8d', '#7a4fd6', '#d9480f', '#59636e', '#b0306a', '#2a7a2a', '#8a6d00'];
    let flash = -1;
    function draw() {
      let s = '';
      for (let p = 0; p < P; p++) {
        const y = 20 + p * 55, o = owner(p), ci = consumers.indexOf(o);
        s += `<text x="10" y="${y + 24}" style="font:600 13px Inter;fill:var(--ink)">P${p}</text>`;
        const L = logs[p], start = Math.max(0, L.length - 11);
        for (let i = start; i < L.length; i++) {
          const x = 40 + (i - start) * 38, done = i < committed[p];
          s += `<rect x="${x}" y="${y}" width="36" height="36" rx="5" fill="${done ? 'var(--panel2)' : 'var(--k-queue)'}" stroke="${p === flash && i === L.length - 1 ? '#e8251a' : 'none'}" stroke-width="3"/><text x="${x + 18}" y="${y + 15}" text-anchor="middle" style="font:600 10px Inter;fill:${done ? 'var(--mute)' : '#fff'}">${i}</text><text x="${x + 18}" y="${y + 29}" text-anchor="middle" style="font:9px Inter;fill:${done ? 'var(--mute)' : '#fff'}">${SD.esc(L[i].replace('user-', 'u'))}</text>`;
        }
        const ch = Math.min(46, 320 / consumers.length), cy = 20 + ci * Math.min(55, 330 / consumers.length) + ch / 2;
        s += `<text x="${540}" y="${y + 22}" text-anchor="end" style="font:600 12px Inter;fill:${L.length - committed[p] > 4 ? '#e8251a' : 'var(--mute)'}">lag ${L.length - committed[p]}</text>`;
        if (o) s += `<line x1="550" y1="${y + 18}" x2="650" y2="${cy}" stroke="${col[ci % col.length]}" stroke-width="2"/>`;
      }
      consumers.forEach((c, k) => {
        const ps = [...Array(P).keys()].filter(p => owner(p) === c), y = 20 + k * Math.min(55, 330 / consumers.length);
        s += `<rect x="650" y="${y}" width="160" height="${Math.min(46, 320 / consumers.length)}" rx="7" fill="${col[k % col.length]}"/><text x="662" y="${y + Math.min(46, 320 / consumers.length) / 2 + 5}" style="font:600 13px Inter;fill:#fff">${c}: ${ps.length ? ps.map(p => 'P' + p).join(' ') : 'idle'}</text>`;
      });
      b.querySelector('svg').innerHTML = s;
    }
    function produce(key) { const p = hash(key) % P; logs[p].push(key); flash = p; return p; }
    $('send').onclick = () => { const k = $('key').value.trim() || 'no-key'; const p = produce(k); say(`<code>${SD.esc(k)}</code> → hash mod 6 = <b>P${p}</b>, offset ${logs[p].length - 1}. Same key, same partition, every time.`); draw(); };
    $('burst').onclick = () => { for (let i = 0; i < 20; i++) produce('user-' + Math.floor(Math.random() * 50)); say('20 events spread across partitions by key.'); draw(); };
    $('add').onclick = () => { if (consumers.length >= 8) return; consumers.push('C' + (consumers.length + 1)); say(`<b>Rebalance:</b> ${consumers.length} consumers share 6 partitions.${consumers.length > P ? ' One is idle: a partition is never split between consumers of one group.' : ''}`); draw(); };
    $('rm').onclick = () => { if (consumers.length <= 1) return; const c = consumers.pop(); say(`<b>Rebalance:</b> ${c} left. Its partitions move to others, which resume from the last committed offset, so uncommitted messages are read again.`); draw(); };
    $('consume').onclick = () => { for (let p = 0; p < P; p++) committed[p] = Math.min(logs[p].length, committed[p] + 3); flash = -1; say('Each consumer reads up to 3 messages per partition and commits its offsets. Messages stay in the log; only the offset moves.'); draw(); };
    for (let i = 0; i < 18; i++) produce('user-' + Math.floor(Math.random() * 50));
    flash = -1; draw();
  });

  /* ---------- Kafka replication ---------- */
  SD.register('kafka-replication', box => SD.stepper(box, {
    title: 'Partition replication: leader, followers, in-sync replicas', h: 330,
    nodes: [
      { id: 'p', label: 'Producer', sub: 'acks=all', kind: 'svc', x: 100, y: 165, w: 130 },
      { id: 'l', label: 'Broker 1', sub: 'leader of P0', kind: 'queue', x: 380, y: 165, w: 150, badge: 'above' },
      { id: 'f1', label: 'Broker 2', sub: 'follower', kind: 'queue', x: 680, y: 70, w: 150 },
      { id: 'f2', label: 'Broker 3', sub: 'follower', kind: 'queue', x: 680, y: 260, w: 150 }
    ],
    edges: [['p', 'l'], ['l', 'f1'], ['l', 'f2']],
    state: { l: 'ISR {1,2,3} · HW 99', f1: 'up to 99', f2: 'up to 99' },
    scenarios: [
      { name: 'Normal write', intro: 'With acks=all, a write is acknowledged only once every in-sync replica has it.', steps: [
        { from: 'p', to: 'l', msg: 'append offset 100', state: { l: 'ISR {1,2,3} · log 100 · HW 99' }, text: 'The producer sends to the partition leader, which appends to its log.' },
        { from: 'f1', to: 'l', msg: 'fetch', state: { f1: 'up to 100' }, text: 'Followers pull from the leader continuously and copy new records.' },
        { from: 'f2', to: 'l', msg: 'fetch', state: { f2: 'up to 100', l: 'ISR {1,2,3} · HW 100' }, text: 'Once every in-sync replica has offset 100, the high watermark moves to 100. Consumers can only read up to the high watermark.' },
        { from: 'l', to: 'p', msg: 'ack', res: true, text: 'Only now is the producer told the write succeeded. It survives the loss of any one broker.' }
      ] },
      { name: 'Slow follower, then leader dies', intro: 'Replicas that fall behind leave the ISR; a new leader is chosen from the ISR.', steps: [
        { at: 'f2', msg: 'disk stalls', bad: true, state: { f2: 'stuck at 99' }, text: 'Broker 3 stops keeping up.' },
        { at: 'l', msg: 'shrink ISR', state: { l: 'ISR {1,2} · HW 101' }, hot: ['l'], text: 'After it lags too long, the leader removes it from the in-sync set, so writes are not blocked waiting for it. With min.insync.replicas=2, writes still need 2 copies.' },
        { at: 'l', msg: 'broker 1 crashes', bad: true, state: { l: 'DOWN' }, text: 'The leader fails.' },
        { at: 'f1', msg: 'elected leader', state: { f1: 'leader · up to 101' }, hot: ['f1'], text: 'The controller picks the new leader from the ISR: broker 2, which has every acknowledged write. Broker 3 is not eligible (unclean election is off), so no acknowledged data is lost.' },
        { from: 'p', to: 'f1', msg: 'retry to new leader', res: true, text: 'The producer refreshes metadata and continues writing to broker 2.' }
      ] }
    ]
  }));

  /* ---------- Event sourcing replay ---------- */
  SD.register('es-replay', box => {
    const fig = SD.frame(box, 'Event store and replay', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><button class="vbtn" data-e="Deposited:100">Deposit 100</button><button class="vbtn" data-e="Withdrawn:30">Withdraw 30</button><button class="vbtn" data-e="Deposited:250">Deposit 250</button><button class="vbtn" data-e="Withdrawn:500">Withdraw 500</button><button class="vbtn" data-e="Frozen:0">Freeze account</button></div>
      <label style="display:block;margin:12px 0 4px;font-size:14px;color:var(--mute)">Replay up to event <output id="o-at"></output></label><input type="range" id="at" min="0" value="0" style="width:100%;accent-color:var(--red)">
      <div class="cols2"><div><h4 style="margin:.8em 0 .3em">Event log (append only)</h4><ol class="feed" id="ev" start="1"></ol></div><div><h4 style="margin:.8em 0 .3em">State rebuilt by replay</h4><div class="kpis"><div class="kpi"><b id="bal">0</b><span>balance</span></div><div class="kpi"><b id="st">open</b><span>status</span></div></div><h4 style="margin:.8em 0 .3em">Read model (CQRS projection)</h4><ul class="log" id="proj"></ul></div></div>
      <p class="note">State is never stored directly: it is computed by folding over the events. Drag the slider to see the account as it was at any point in time. Commands that break a rule (withdrawing more than the balance, using a frozen account) are rejected and produce no event.</p>`;
    const $ = id => b.querySelector('#' + id);
    const ev = [['Opened', 0], ['Deposited', 100]];
    const fold = n => ev.slice(0, n).reduce((s, [t, a]) => t === 'Deposited' ? { ...s, bal: s.bal + a, dep: s.dep + 1 } : t === 'Withdrawn' ? { ...s, bal: s.bal - a, wd: s.wd + 1 } : t === 'Frozen' ? { ...s, st: 'frozen' } : s, { bal: 0, st: 'open', dep: 0, wd: 0 });
    let rej = '';
    function draw() {
      const at = +$('at').value;
      $('ev').innerHTML = ev.map(([t, a], i) => `<li class="${i >= at ? '' : 'new'}" style="${i >= at ? 'opacity:.4' : ''}">${i + 1}. ${t}${a ? ' ' + a : ''}</li>`).join('') + (rej ? `<li class="dup">rejected: ${rej}</li>` : '');
      const s = fold(at);
      $('bal').textContent = s.bal; $('st').textContent = s.st; $('o-at').textContent = at + ' of ' + ev.length;
      $('proj').innerHTML = `<li>account_summary: balance ${s.bal}, ${s.dep} deposit${s.dep === 1 ? '' : 's'}, ${s.wd} withdrawal${s.wd === 1 ? '' : 's'}</li><li>daily_report: ${s.st === 'frozen' ? 'flagged account' : 'normal'}</li>`;
    }
    b.querySelectorAll('[data-e]').forEach(x => x.onclick = () => {
      const [t, a] = x.dataset.e.split(':'), s = fold(ev.length);
      rej = '';
      if (s.st === 'frozen') rej = `${t} (account is frozen)`;
      else if (t === 'Withdrawn' && +a > s.bal) rej = `Withdraw ${a} (balance is only ${s.bal})`;
      else ev.push([t, +a]);
      $('at').max = ev.length; $('at').value = ev.length; draw();
    });
    $('at').oninput = () => { rej = ''; draw(); };
    $('at').max = ev.length; $('at').value = ev.length; draw();
  });

  SD.register('cqrs-flow', box => SD.stepper(box, {
    title: 'CQRS: separate write and read sides', h: 330,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 165, w: 100 },
      { id: 'cmd', label: 'Command API', kind: 'svc', x: 270, y: 75, w: 140 },
      { id: 'es', label: 'Event store', kind: 'db', x: 500, y: 75, w: 140, h: 56 },
      { id: 'pr', label: 'Projector', kind: 'svc', x: 700, y: 165, w: 120 },
      { id: 'rm', label: 'Read model', sub: 'search / cache / SQL', kind: 'cache', x: 500, y: 265, w: 170 },
      { id: 'qry', label: 'Query API', kind: 'svc', x: 270, y: 265, w: 140 }
    ],
    edges: [['u', 'cmd'], ['cmd', 'es'], ['es', 'pr'], ['pr', 'rm'], ['u', 'qry'], ['qry', 'rm']],
    scenarios: [{ name: 'Write then read', intro: 'Commands change state by appending events; queries read a separate model built from those events.', steps: [
      { from: 'u', to: 'cmd', msg: 'PlaceOrder', text: 'The user sends a command. The write side loads the order\'s events, checks the business rules, and decides.' },
      { from: 'cmd', to: 'es', msg: 'append OrderPlaced v7', state: { es: 'v7 appended' }, text: 'It appends the new event with an expected version (7). If someone else appended v7 first, this append fails: optimistic concurrency.' },
      { from: 'es', to: 'pr', msg: 'OrderPlaced', text: 'A projector subscribes to the event stream.' },
      { from: 'pr', to: 'rm', msg: 'update view', state: { rm: 'updated ~100 ms later' }, text: 'It updates one or more read models shaped for queries: an "orders by customer" table, a search index, a dashboard.' },
      { from: 'u', to: 'qry', msg: 'GET my orders', text: 'Reads go to the query side, which never touches the event store.' },
      { from: 'qry', to: 'rm', msg: 'read', res: true, text: 'The read model is eventually consistent: a read right after a write can miss it. Return the new version from the command so the UI can wait or show it optimistically.' }
    ] }]
  }));

  /* ---------- Stream windows ---------- */
  SD.register('stream-windows', box => {
    const fig = SD.frame(box, 'Windows, event time and late events', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Window type<select id="wt"><option value="tum">Tumbling (10 s)</option><option value="hop">Hopping (10 s, every 5 s)</option><option value="ses">Session (gap 4 s)</option></select></label>
        <label><span>Allowed lateness<output id="o-late"></output></span><input type="range" id="late" min="0" max="10" value="2"></label></div>
      <div class="inrow"><button class="vbtn primary" id="go">Play stream</button><button class="vbtn" id="lateev">Add a late event (event time 7 s, arrives at 19 s)</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="stage" style="padding:0;margin-top:10px"><svg viewBox="0 0 820 260" role="img" aria-label="Events on a timeline grouped into windows"></svg></div>
      <ul class="log" id="out"></ul>
      <p class="note">Events are placed by when they happened (event time), not when they arrived. The watermark is the stream's estimate that "no more events older than this will come". A window's result is emitted when the watermark passes its end; events later than the allowed lateness are dropped or sent to a side output.</p>`;
    const $ = id => b.querySelector('#' + id);
    const base = [[1, 1], [2.5, 3], [3, 3.2], [6, 6.5], [8.5, 9], [12, 12.4], [13, 14.5], [14, 14.2], [21, 21.3], [22.5, 23], [27, 27.5]];
    let evs = base.slice(), now = 0, timer, emitted = new Set();
    const X = t => 30 + t * 25;
    function windows() {
      const wt = $('wt').value;
      if (wt === 'tum') return [0, 10, 20].map(s => [s, s + 10]);
      if (wt === 'hop') return [0, 5, 10, 15, 20].map(s => [s, s + 10]);
      const ts = evs.filter(e => e[1] <= now).map(e => e[0]).sort((a, c) => a - c), out = [];
      ts.forEach(t => { const l = out[out.length - 1]; if (l && t - l[1] <= 4) l[1] = t; else out.push([t, t]); });
      return out.map(([s, e]) => [s, e + 4]);
    }
    function draw() {
      const wm = Math.max(0, now - 3), late = +$('late').value;
      let s = `<line x1="30" y1="200" x2="790" y2="200" class="ln"/>`;
      for (let t = 0; t <= 30; t += 5) s += `<text x="${X(t)}" y="220" text-anchor="middle" style="font:11px Inter;fill:var(--mute)">${t}s</text>`;
      windows().forEach(([a, c], k) => {
        const y = $('wt').value === 'hop' ? 60 + (k % 2) * 40 : 70;
        const n = evs.filter(e => e[1] <= now && e[0] >= a && e[0] < c && e[1] - 3 < c + late).length;
        const closed = wm >= c + late;
        s += `<rect x="${X(a)}" y="${y}" width="${X(c) - X(a)}" height="34" rx="6" fill="${closed ? 'var(--k-db)' : 'none'}" stroke="var(--k-db)" stroke-width="2" opacity="${closed ? .85 : 1}"/><text x="${X(a) + 8}" y="${y + 22}" style="font:600 12px Inter;fill:${closed ? '#fff' : 'var(--ink)'}">[${a}–${c}) count ${n}${closed ? ' ✓' : ''}</text>`;
        const id = $('wt').value + a + '-' + c;
        if (closed && !emitted.has(id)) { emitted.add(id); const li = document.createElement('li'); li.textContent = `Watermark passed ${c + late}s: emit window [${a}s, ${c}s) with count ${n}.`; $('out').prepend(li); while ($('out').children.length > 4) $('out').lastChild.remove(); }
      });
      evs.forEach(e => {
        if (e[1] > now) return;
        const dropped = windows().some(([a, c]) => e[0] >= a && e[0] < c && e[1] - 3 >= c + late);
        s += `<circle cx="${X(e[0])}" cy="170" r="7" fill="${dropped ? '#e8251a' : 'var(--k-queue)'}"/>`;
        if (e[1] - e[0] > 5) s += `<text x="${X(e[0])}" y="152" text-anchor="middle" style="font:600 11px Inter;fill:#e8251a">${dropped ? 'late, dropped' : 'late, accepted'}</text>`;
      });
      s += `<line x1="${X(now)}" y1="30" x2="${X(now)}" y2="205" stroke="var(--ink)" stroke-dasharray="4 3"/><text x="${X(now) + (now > 26 ? -4 : 4)}" y="${now > 26 ? 54 : 40}" text-anchor="${now > 26 ? 'end' : 'start'}" style="font:11px Inter;fill:var(--ink)">now ${now.toFixed(0)}s</text>`;
      s += `<line x1="${X(wm)}" y1="30" x2="${X(wm)}" y2="205" stroke="#e8251a" stroke-width="2"/><text x="${X(wm) + (wm < 4 ? 4 : -4)}" y="${wm < 4 ? 54 : 40}" text-anchor="${wm < 4 ? 'start' : 'end'}" style="font:600 11px Inter;fill:#e8251a">watermark</text>`;
      b.querySelector('svg').innerHTML = s;
      $('o-late').textContent = ': ' + late + ' s';
    }
    function stop() { clearInterval(timer); timer = null; }
    $('go').onclick = () => { if (timer) return; if (now >= 30) { now = 0; emitted.clear(); $('out').innerHTML = ''; } timer = setInterval(() => { now = Math.min(30, now + 0.25); draw(); if (now >= 30) stop(); }, 60); };
    $('lateev').onclick = () => { if (!evs.some(e => e[0] === 7)) evs.push([7, 19]); draw(); };
    $('reset').onclick = () => { stop(); evs = base.slice(); now = 0; emitted.clear(); $('out').innerHTML = ''; draw(); };
    $('wt').onchange = $('late').oninput = () => { emitted.clear(); $('out').innerHTML = ''; draw(); };
    draw();
    autostop(fig, stop);
  });

  /* ---------- Exactly-once ---------- */
  SD.register('exactly-once', box => SD.stepper(box, {
    title: 'From at-least-once to effectively exactly-once', h: 330,
    nodes: [
      { id: 'k', label: 'Kafka topic', sub: 'payments', kind: 'queue', x: 100, y: 165, w: 140 },
      { id: 'c', label: 'Consumer', kind: 'svc', x: 380, y: 165, w: 130, badge: 'above' },
      { id: 'db', label: 'Ledger DB', kind: 'db', x: 680, y: 80, w: 150, h: 56 },
      { id: 'off', label: 'Offsets', kind: 'queue', x: 680, y: 260, w: 150 }
    ],
    edges: [['k', 'c'], ['c', 'db'], ['c', 'off']],
    state: { off: 'committed: 41' },
    scenarios: [
      { name: 'The duplicate', intro: 'Process, then commit the offset. A crash in between replays the message.', steps: [
        { from: 'k', to: 'c', msg: 'offset 42: pay 500 to Ana', text: 'The consumer reads message 42.' },
        { from: 'c', to: 'db', msg: 'INSERT credit 500', state: { db: 'Ana +500' }, text: 'It writes the credit to the ledger.' },
        { at: 'c', msg: 'crash before commit', bad: true, text: 'It dies before committing offset 42.' },
        { from: 'k', to: 'c', msg: 'offset 42 again', bad: true, text: 'A restarted consumer resumes from the last committed offset, 41, and reads 42 again.' },
        { from: 'c', to: 'db', msg: 'INSERT credit 500', bad: true, state: { db: 'Ana +1000 (wrong)' }, text: 'Ana is credited twice. Committing first instead would lose the payment on a crash (at-most-once). Neither ordering alone is enough.' }
      ] },
      { name: 'Dedup in the same transaction', intro: 'Make the effect idempotent: record the message id together with the effect, atomically.', steps: [
        { from: 'k', to: 'c', msg: 'offset 42, id pay-9f3', text: 'Each message carries a unique id from the producer.' },
        { from: 'c', to: 'db', msg: 'BEGIN, insert processed(pay-9f3), credit 500, COMMIT', state: { db: 'Ana +500, pay-9f3 done' }, text: 'In one database transaction: insert the id into a processed table (unique key) and apply the credit. Both happen or neither does.' },
        { at: 'c', msg: 'crash before offset commit', bad: true, text: 'Same crash as before.' },
        { from: 'k', to: 'c', msg: 'offset 42 again', text: 'The message is delivered again: delivery is still at-least-once.' },
        { from: 'c', to: 'db', msg: 'insert pay-9f3 → duplicate key', res: true, state: { db: 'Ana +500 (correct)' }, text: 'The unique key rejects the second insert, the transaction rolls back, and the consumer skips. The effect happened exactly once.' },
        { from: 'c', to: 'off', msg: 'commit 42', state: { off: 'committed: 42' }, res: true, text: 'Now the offset is committed. Alternatively, store the offset itself in the ledger DB in the same transaction.' }
      ] }
    ]
  }));
}
