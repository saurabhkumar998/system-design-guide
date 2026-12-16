/* Visual engine: step-through animations and small helpers shared by every page. */
window.SD = (() => {
  const NS = 'http://www.w3.org/2000/svg';
  const reg = {};
  const reduce = () => matchMedia('(prefers-reduced-motion: reduce)').matches;
  const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const fmt = n => {
    const a = Math.abs(n);
    if (a >= 1e12) return (n / 1e12).toFixed(a >= 1e13 ? 0 : 1) + 'T';
    if (a >= 1e9) return (n / 1e9).toFixed(a >= 1e10 ? 0 : 1) + 'B';
    if (a >= 1e6) return (n / 1e6).toFixed(a >= 1e7 ? 0 : 1) + 'M';
    if (a >= 1e3) return (n / 1e3).toFixed(a >= 1e4 ? 0 : 1) + 'K';
    return (Math.round(n * 10) / 10).toString();
  };
  const bytes = n => {
    const u = ['B', 'KB', 'MB', 'GB', 'TB', 'PB', 'EB']; let i = 0;
    while (n >= 1000 && i < u.length - 1) { n /= 1000; i++; }
    return (n >= 100 ? Math.round(n) : Math.round(n * 10) / 10) + ' ' + u[i];
  };

  function el(tag, attrs, parent) {
    const e = document.createElementNS(NS, tag);
    for (const k in attrs || {}) e.setAttribute(k, attrs[k]);
    if (parent) parent.appendChild(e);
    return e;
  }

  function register(name, fn) { reg[name] = fn; }
  function mountAll(root) {
    root.querySelectorAll('[data-anim]').forEach(box => {
      const f = reg[box.dataset.anim];
      box.innerHTML = '';
      if (!f) { box.innerHTML = '<p class="note">Interactive visual "' + esc(box.dataset.anim) + '" is coming soon.</p>'; return; }
      try { f(box); } catch (e) { box.innerHTML = '<p class="note">This visual failed to load: ' + esc(e.message) + '</p>'; console.error(e); }
    });
  }

  /* Frame shared by every visual: header with title and optional tabs. */
  function frame(box, title, kind) {
    const fig = document.createElement('figure');
    fig.className = 'viz';
    fig.innerHTML = '<div class="viz-head"><div><b>' + esc(title) + '</b><span class="viz-kind">' + esc(kind || '') + '</span></div><div class="tabs"></div></div>';
    box.appendChild(fig);
    return fig;
  }

  /*
   * Step-through animation.
   * cfg = { title, w, h, nodes:[{id,label,sub,kind,x,y,w,h}], edges:[[a,b]],
   *         scenarios:[{name, intro, steps:[{from,to,msg,text,res,bad,hl:[ids],state:{id:text},hot:[ids]}]}] }
   * A step with from and to moves a packet; a step with only `at` highlights that node.
   */
  function stepper(box, cfg) {
    const W = cfg.w || 820, H = cfg.h || 340;
    const fig = frame(box, cfg.title, 'Step-through animation');
    const tabs = fig.querySelector('.tabs');
    const stage = document.createElement('div'); stage.className = 'stage'; fig.appendChild(stage);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': cfg.title });
    stage.appendChild(svg);
    const ctrl = document.createElement('div'); ctrl.className = 'ctrl';
    ctrl.innerHTML = '<button class="back" aria-label="Previous step">Back</button><button class="play">Play</button><button class="next" aria-label="Next step">Next</button><button class="reset">Reset</button><select aria-label="Speed"><option value="0.5">0.5x</option><option value="1" selected>1x</option><option value="2">2x</option></select><span class="count"></span>';
    fig.appendChild(ctrl);
    const intro = document.createElement('p'); intro.className = 'note'; intro.style.padding = '0 14px';
    fig.appendChild(intro);
    const ol = document.createElement('ol'); ol.className = 'steps'; fig.appendChild(ol);

    const N = {}; cfg.nodes.forEach(n => { N[n.id] = Object.assign({ w: 130, h: 54 }, n); });
    const gEdges = el('g', {}, svg), gNodes = el('g', {}, svg), gBadges = el('g', {}, svg), gPk = el('g', {}, svg);
    const edgeEls = {};
    const ekey = (a, b) => [a, b].sort().join('|');
    // Point on the border of node n, heading toward (tx,ty), shifted sideways by off.
    function border(n, tx, ty) {
      const dx = tx - n.x, dy = ty - n.y;
      const t = Math.min((n.w / 2 + 4) / Math.abs(dx || 1e-9), (n.h / 2 + 4) / Math.abs(dy || 1e-9));
      return [n.x + dx * t, n.y + dy * t];
    }
    function seg(a, b, lane) {
      const A = N[a], B = N[b];
      const dx = B.x - A.x, dy = B.y - A.y, L = Math.hypot(dx, dy) || 1;
      const ox = -dy / L * lane, oy = dx / L * lane;
      const p = border(A, B.x, B.y), q = border(B, A.x, A.y);
      return [p[0] + ox, p[1] + oy, q[0] + ox, q[1] + oy];
    }
    (cfg.edges || []).forEach(([a, b]) => {
      const s = seg(a, b, 0);
      edgeEls[ekey(a, b)] = el('line', { class: 'ln', x1: s[0], y1: s[1], x2: s[2], y2: s[3] }, gEdges);
    });
    const nodeEls = {};
    Object.values(N).forEach(n => {
      const g = el('g', { class: 'n ' + (n.kind || 'svc') }, gNodes);
      const x = n.x - n.w / 2, y = n.y - n.h / 2;
      if (n.kind === 'db') {
        const r = 8;
        el('path', { d: `M${x},${y + r} a${n.w / 2},${r} 0 0,1 ${n.w},0 v${n.h - 2 * r} a${n.w / 2},${r} 0 0,1 ${-n.w},0 z` }, g);
        el('path', { d: `M${x},${y + r} a${n.w / 2},${r} 0 0,0 ${n.w},0`, style: 'fill:none;stroke:#fff;opacity:.6' }, g);
      } else el('rect', { x, y, width: n.w, height: n.h, rx: n.kind === 'client' ? 22 : 9 }, g);
      const t = el('text', { x: n.x, y: n.sub ? n.y - 2 : n.y + 5, 'text-anchor': 'middle', class: 'lbl' }, g); t.textContent = n.label;
      if (n.sub) { const s = el('text', { x: n.x, y: n.y + 15, 'text-anchor': 'middle', class: 'sub' }, g); s.textContent = n.sub; }
      nodeEls[n.id] = g;
    });

    let sc = 0, i = -1, playing = false, timer = null, raf = null;
    const steps = () => cfg.scenarios[sc].steps;
    const speed = () => +ctrl.querySelector('select').value;

    if (cfg.scenarios.length > 1) {
      tabs.innerHTML = cfg.scenarios.map((s, k) => `<button data-k="${k}">${esc(s.name)}</button>`).join('');
      tabs.addEventListener('click', e => { const b = e.target.closest('button'); if (!b) return; sc = +b.dataset.k; stop(); load(); });
    }
    function load() {
      [...tabs.children].forEach((b, k) => b.classList.toggle('on', k === sc));
      intro.textContent = cfg.scenarios[sc].intro || '';
      intro.style.display = intro.textContent ? '' : 'none';
      ol.innerHTML = steps().map((s, k) => `<li data-k="${k}" class="${s.bad ? 'bad' : ''}">${s.text}</li>`).join('');
      i = -1; draw(false);
    }
    ol.addEventListener('click', e => { const li = e.target.closest('li'); if (!li) return; stop(); i = +li.dataset.k; draw(true); });

    function badges(state, hot) {
      gBadges.innerHTML = '';
      for (const id in state) {
        const v = state[id]; if (v == null || v === '') continue;
        const n = N[id]; if (!n) continue;
        const g = el('g', { class: 'badge' + (hot.has(id) ? ' hot' : '') }, gBadges);
        const lines = String(v).split('\n');
        const w = Math.max(...lines.map(l => l.length)) * 7.9 + 16, h = lines.length * 17 + 8;
        const below = n.badge !== 'above';
        const y = below ? n.y + n.h / 2 + 8 : n.y - n.h / 2 - 8 - h;
        el('rect', { x: n.x - w / 2, y, width: w, height: h, rx: 6 }, g);
        lines.forEach((l, k) => { const t = el('text', { x: n.x, y: y + 17 + k * 17, 'text-anchor': 'middle' }, g); t.textContent = l; });
      }
    }
    function draw(animate) {
      cancelAnimationFrame(raf);
      gPk.innerHTML = '';
      const S = steps();
      const state = Object.assign({}, cfg.state || {}, cfg.scenarios[sc].state || {}), hot = new Set();
      for (let k = 0; k <= i; k++) {
        Object.assign(state, S[k].state || {});
        if (k === i) (S[k].hot || []).forEach(h => hot.add(h));
      }
      badges(state, hot);
      [...ol.children].forEach((li, k) => { li.classList.toggle('on', k === i); li.classList.toggle('past', k < i); });
      ctrl.querySelector('.count').textContent = i < 0 ? `${S.length} steps` : `Step ${i + 1} of ${S.length}`;
      ctrl.querySelector('.back').disabled = i <= 0;
      ctrl.querySelector('.next').disabled = i >= S.length - 1;
      Object.values(nodeEls).forEach(g => g.classList.remove('act'));
      Object.values(edgeEls).forEach(l => l.classList.remove('act'));
      svg.classList.toggle('dim', i >= 0);
      if (i < 0) return;
      const s = S[i];
      const on = new Set(s.hl || []); if (s.from) on.add(s.from); if (s.to) on.add(s.to); if (s.at) on.add(s.at);
      on.forEach(id => nodeEls[id] && nodeEls[id].classList.add('act'));
      const li = ol.children[i];
      if (li && fig.getBoundingClientRect().top < innerHeight && animate) li.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
      if (s.from && s.to) {
        const e = edgeEls[ekey(s.from, s.to)]; if (e) e.classList.add('act');
        const lane = s.from < s.to ? -7 : 7;
        const [x1, y1, x2, y2] = seg(s.from, s.to, lane);
        const g = el('g', { class: 'pk' + (s.res ? ' res' : '') + (s.bad ? ' bad' : '') }, gPk);
        el('line', { x1, y1, x2, y2, class: 'ln act', 'marker-end': '' }, g);
        const c = el('circle', { r: 7 }, g);
        const t = el('text', { 'text-anchor': 'middle' }, g); t.textContent = s.msg || '';
        const place = f => {
          const x = x1 + (x2 - x1) * f, y = y1 + (y2 - y1) * f;
          c.setAttribute('cx', x); c.setAttribute('cy', y);
          t.setAttribute('x', Math.min(W - 80, Math.max(80, x))); t.setAttribute('y', y - 14);
        };
        if (!animate || reduce()) { place(1); return; }
        const dur = 900 / speed(), t0 = performance.now();
        const tick = now => { const f = Math.min(1, (now - t0) / dur); place(f < .5 ? 2 * f * f : 1 - (-2 * f + 2) ** 2 / 2); if (f < 1) raf = requestAnimationFrame(tick); };
        raf = requestAnimationFrame(tick);
      } else if (s.at && s.msg) {
        const n = N[s.at];
        const g = el('g', { class: 'pk' + (s.bad ? ' bad' : '') }, gPk);
        const t = el('text', { x: n.x, y: n.y - n.h / 2 - 12, 'text-anchor': 'middle' }, g); t.textContent = s.msg;
      }
    }
    function stop() { playing = false; clearTimeout(timer); ctrl.querySelector('.play').textContent = i >= steps().length - 1 ? 'Replay' : 'Play'; }
    function loop() {
      if (!playing) return;
      if (i >= steps().length - 1) { stop(); return; }
      i++; draw(true);
      timer = setTimeout(loop, 1700 / speed());
    }
    ctrl.addEventListener('click', e => {
      const b = e.target.closest('button'); if (!b) return;
      if (b.classList.contains('play')) {
        if (playing) { stop(); return; }
        if (i >= steps().length - 1) i = -1;
        playing = true; b.textContent = 'Pause'; loop();
      } else if (b.classList.contains('next')) { stop(); if (i < steps().length - 1) { i++; draw(true); } }
      else if (b.classList.contains('back')) { stop(); if (i > 0) { i--; draw(false); } }
      else if (b.classList.contains('reset')) { stop(); i = -1; draw(false); ctrl.querySelector('.play').textContent = 'Play'; }
    });
    fig.tabIndex = -1;
    fig.addEventListener('keydown', e => {
      if (e.target.tagName === 'SELECT') return;
      if (e.key === 'ArrowRight') { ctrl.querySelector('.next').click(); e.preventDefault(); }
      if (e.key === 'ArrowLeft') { ctrl.querySelector('.back').click(); e.preventDefault(); }
    });
    load();
    return { play() { ctrl.querySelector('.play').click(); } };
  }


  /* Draw nodes and plain edges into an svg group. Returns {N, nodeEls}. */
  function drawGraph(g, nodes, edges, fresh) {
    const N = {}; nodes.forEach(n => { N[n.id] = Object.assign({ w: 130, h: 54 }, n); });
    const border = (n, tx, ty) => { const dx = tx - n.x, dy = ty - n.y; const t = Math.min((n.w / 2 + 4) / Math.abs(dx || 1e-9), (n.h / 2 + 4) / Math.abs(dy || 1e-9)); return [n.x + dx * t, n.y + dy * t]; };
    (edges || []).forEach(([a, b, lbl]) => {
      const A = N[a], B = N[b]; if (!A || !B) return;
      const p = border(A, B.x, B.y), q = border(B, A.x, A.y);
      el('line', { class: 'ln' + (fresh && (fresh.has(a) || fresh.has(b)) ? ' act' : ''), x1: p[0], y1: p[1], x2: q[0], y2: q[1] }, g);
      if (lbl) { const t = el('text', { x: (p[0] + q[0]) / 2, y: (p[1] + q[1]) / 2 - 6, 'text-anchor': 'middle', class: 'elbl' }, g); t.textContent = lbl; }
    });
    const nodeEls = {};
    Object.values(N).forEach(n => {
      const gg = el('g', { class: 'n ' + (n.kind || 'svc') + (fresh && fresh.has(n.id) ? ' act' : '') }, g);
      const x = n.x - n.w / 2, y = n.y - n.h / 2;
      if (n.kind === 'db') {
        const r = 8;
        el('path', { d: `M${x},${y + r} a${n.w / 2},${r} 0 0,1 ${n.w},0 v${n.h - 2 * r} a${n.w / 2},${r} 0 0,1 ${-n.w},0 z` }, gg);
        el('path', { d: `M${x},${y + r} a${n.w / 2},${r} 0 0,0 ${n.w},0`, style: 'fill:none;stroke:#fff;opacity:.6' }, gg);
      } else el('rect', { x, y, width: n.w, height: n.h, rx: n.kind === 'client' ? 22 : 9 }, gg);
      const t = el('text', { x: n.x, y: n.sub ? n.y - 2 : n.y + 5, 'text-anchor': 'middle', class: 'lbl' }, gg); t.textContent = n.label;
      if (n.sub) { const s2 = el('text', { x: n.x, y: n.y + 15, 'text-anchor': 'middle', class: 'sub' }, gg); s2.textContent = n.sub; }
      nodeEls[n.id] = gg;
    });
    return { N, nodeEls };
  }

  /*
   * Stage viewer: the same system drawn at several stages, such as 1x and 100x.
   * cfg = { title, w, h, stages:[{name, text, nodes, edges}] }. Nodes new in a stage are outlined in red.
   */
  function stages(box, cfg) {
    const W = cfg.w || 820, H = cfg.h || 360;
    const fig = frame(box, cfg.title, 'Stage by stage');
    const tabs = fig.querySelector('.tabs');
    const stage = document.createElement('div'); stage.className = 'stage'; fig.appendChild(stage);
    const svg = el('svg', { viewBox: `0 0 ${W} ${H}`, role: 'img', 'aria-label': cfg.title }); stage.appendChild(svg);
    const ctrl = document.createElement('div'); ctrl.className = 'ctrl';
    ctrl.innerHTML = '<button class="back">Back</button><button class="next play">Next stage</button><span class="count"></span>';
    fig.appendChild(ctrl);
    const txt = document.createElement('div'); txt.className = 'vbody stage-text'; fig.appendChild(txt);
    tabs.innerHTML = cfg.stages.map((s, k) => `<button data-k="${k}">${esc(s.name)}</button>`).join('');
    let i = 0;
    function show() {
      svg.innerHTML = '';
      const s = cfg.stages[i], prev = i ? new Set(cfg.stages[i - 1].nodes.map(n => n.id)) : null;
      const fresh = prev ? new Set(s.nodes.filter(n => !prev.has(n.id)).map(n => n.id)) : new Set();
      drawGraph(el('g', {}, svg), s.nodes, s.edges, fresh);
      [...tabs.children].forEach((b, k) => b.classList.toggle('on', k === i));
      txt.innerHTML = s.text;
      ctrl.querySelector('.count').textContent = `Stage ${i + 1} of ${cfg.stages.length}` + (fresh.size ? ' · new parts outlined in red' : '');
      ctrl.querySelector('.back').disabled = i === 0;
      ctrl.querySelector('.next').disabled = i === cfg.stages.length - 1;
    }
    tabs.addEventListener('click', e => { const b = e.target.closest('button'); if (b) { i = +b.dataset.k; show(); } });
    ctrl.querySelector('.back').onclick = () => { if (i > 0) { i--; show(); } };
    ctrl.querySelector('.next').onclick = () => { if (i < cfg.stages.length - 1) { i++; show(); } };
    show();
  }

  /* Simple line chart on a canvas: series = [{values, color, label}] */
  function spark(canvas, series, opts = {}) {
    const dpr = devicePixelRatio || 1, w = canvas.clientWidth, h = canvas.clientHeight;
    canvas.width = w * dpr; canvas.height = h * dpr;
    const c = canvas.getContext('2d'); c.scale(dpr, dpr); c.clearRect(0, 0, w, h);
    const cs = getComputedStyle(canvas);
    const max = opts.max || Math.max(1, ...series.flatMap(s => s.values));
    const n = opts.len || Math.max(...series.map(s => s.values.length));
    c.font = '12px Inter, sans-serif'; c.fillStyle = cs.color;
    c.fillText(opts.top || fmt(max), 6, 14);
    series.forEach(s => {
      c.strokeStyle = s.color; c.lineWidth = 2; c.beginPath();
      s.values.forEach((v, k) => { const x = (k / Math.max(1, n - 1)) * (w - 8) + 4, y = h - 6 - (v / max) * (h - 24); k ? c.lineTo(x, y) : c.moveTo(x, y); });
      c.stroke();
    });
  }

  return { register, mountAll, stepper, stages, drawGraph, frame, esc, fmt, bytes, spark, el };
})();
