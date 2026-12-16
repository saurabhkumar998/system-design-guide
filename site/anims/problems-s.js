/* Visuals for Arch 75 problems: vector database, AI coding assistant, RAG question answering, autonomous coding agent, multi-agent orchestration. */
{
  /* ================= Vector database ================= */
  SD.register('vdb-filter', box => {
    const fig = SD.frame(box, 'Vector search with a metadata filter', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Vectors matching the filter<output id="o-s"></output></span><input type="range" id="s" min="0" max="20" value="16"></label>
      <label><span>Results wanted (k)<output id="o-k"></output></span><input type="range" id="k" min="5" max="100" step="5" value="10"></label>
      <label><span>Strategy</span><select id="m"><option value="post">Search ANN, then filter</option><option value="pre">Filter, then brute force</option><option value="in">Filter inside the ANN walk</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 110" role="img" aria-label="Candidates"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-r"><b id="k-r">0</b><span>results returned of k</span></div><div class="kpi" id="kk-l"><b id="k-l">0</b><span>query latency (100M vectors)</span></div><div class="kpi"><b id="k-c">0</b><span>vectors compared</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id), N = 1e8;
    function draw() {
      const sel = 10 ** (-(20 - +$('s').value) / 4), k = +$('k').value, m = $('m').value, match = N * sel;
      let got, lat, cmp, msg;
      if (m === 'post') {
        const cand = k * 10; cmp = 2000 + cand; got = Math.min(k, Math.round(cand * sel)); lat = 4;
        msg = 'The index returns the ' + cand + ' nearest overall, then the filter removes the rest. With a selective filter almost nothing survives, so users get fewer than k results.';
      } else if (m === 'pre') {
        cmp = match; got = Math.min(k, Math.round(match)); lat = 1 + match / 2e6;
        msg = 'Exact search over only the matching vectors. Perfect results, fast when few match, hopelessly slow when many match.';
      } else {
        cmp = 2000 / Math.max(sel, 0.01) ** 0.5; got = Math.min(k, Math.round(match)); lat = 4 + 6 * (1 - Math.min(1, sel * 20));
        msg = 'The graph walk skips non-matching nodes but keeps exploring until it has k matches (filter-aware HNSW, or per-tenant partitions). Good across selectivities, more complex to build.';
      }
      const cells = k, hit = got;
      let svg = '';
      for (let i = 0; i < cells; i++) { const x = 20 + (i % 50) * 15.6, y = 15 + Math.floor(i / 50) * 40; svg += `<rect x="${x}" y="${y}" width="12" height="30" rx="3" fill="${i < hit ? '#0f8b8d' : '#e8251a'}" opacity="${i < hit ? 1 : 0.35}"/>`; }
      b.querySelector('svg').innerHTML = svg; b.querySelector('svg').setAttribute('viewBox', '0 0 820 ' + (20 + Math.ceil(k / 50) * 40));
      $('k-r').textContent = got + ' of ' + k; $('kk-r').classList.toggle('hot', got < k);
      $('k-l').textContent = lat < 1000 ? lat.toFixed(0) + ' ms' : (lat / 1000).toFixed(1) + ' s'; $('kk-l').classList.toggle('hot', lat > 100);
      $('k-c').textContent = SD.fmt(Math.round(cmp));
      $('o-s').textContent = ': ' + (sel * 100 < 0.01 ? (sel * 100).toExponential(0) : +(sel * 100).toPrecision(2)) + '% (' + SD.fmt(Math.round(match)) + ')'; $('o-k').textContent = ': ' + k;
      $('msg').textContent = msg + ' Green bars are results returned, faded red bars are missing results.';
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('vdb-flow', box => SD.stepper(box, {
    title: 'Writes become searchable segments; queries fan out and merge', h: 400, w: 880,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'r', label: 'Query router', kind: 'edge', x: 260, y: 190, w: 140 },
      { id: 's1', label: 'Shard 1', sub: 'segments + HNSW', kind: 'svc', x: 480, y: 80, w: 160, badge: 'above' },
      { id: 's2', label: 'Shard 2', sub: 'segments + HNSW', kind: 'svc', x: 480, y: 300, w: 160, badge: 'below' },
      { id: 'w', label: 'WAL', kind: 'queue', x: 700, y: 80, w: 100 },
      { id: 'o', label: 'Object storage', sub: 'sealed segments', kind: 'db', x: 720, y: 300, w: 160 }
    ],
    edges: [['c', 'r'], ['r', 's1'], ['r', 's2'], ['s1', 'w'], ['s1', 'o'], ['s2', 'o']],
    scenarios: [
      { name: 'Upsert', intro: 'Fresh writes are searchable in about a second.', steps: [
        { from: 'c', to: 'r', msg: 'upsert id 42, vector [768 floats], tenant=acme', text: 'The router hashes the id (or tenant) to a shard.' },
        { from: 'r', to: 's1', msg: 'route to shard 1', text: 'Each shard owns a slice of the data with replicas.' },
        { from: 's1', to: 'w', msg: 'append to WAL', text: 'Durable first; acknowledged after the WAL write.' },
        { at: 's1', msg: 'insert into growing segment (brute force searchable)', state: { s1: 'growing: 40K' }, text: 'Small new segments are searched exactly; no index yet.' },
        { from: 's1', to: 'o', msg: 'seal segment at 1M vectors, build HNSW, upload', res: true, text: 'Index builds happen in the background; deletes are tombstones until compaction merges segments.' }
      ] },
      { name: 'Query', intro: 'Top-k across shards.', steps: [
        { from: 'c', to: 'r', msg: 'top 10 near q, filter lang=en', text: 'The query vector comes from the same embedding model as the data.' },
        { from: 'r', to: 's1', msg: 'search, k=10', text: 'Every shard is asked (unless the filter maps to one shard, such as a tenant).' },
        { from: 'r', to: 's2', msg: 'search, k=10', text: 'Shards search their sealed segments with the index and growing segments exactly.' },
        { at: 'r', msg: 'merge 20 candidates → best 10', text: 'A small heap merges by distance.' },
        { from: 'r', to: 'c', msg: '10 ids, scores, metadata', res: true, text: 'Latency is the slowest shard, so tail latency per shard matters.' }
      ] }
    ]
  }));

  /* ================= AI coding assistant ================= */
  SD.register('aca-context', box => {
    const fig = SD.frame(box, 'Packing the prompt for one completion', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Prompt budget<output id="o-w"></output></span><input type="range" id="w" min="1" max="16" value="4"></label>
      <label><span>Related snippets retrieved<output id="o-n"></output></span><input type="range" id="n" min="0" max="20" value="6"></label>
      <label><span>Prefix cache</span><select id="c"><option value="1">Reuse cached prefix</option><option value="0">No caching</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 90" role="img" aria-label="Token budget"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-t"><b id="k-t">0</b><span>time to first suggestion</span></div><div class="kpi"><b id="k-q">0</b><span>context quality (rough)</span></div><div class="kpi"><b id="k-d">0</b><span>snippets dropped for space</span></div></div>
      <p class="note">Priority order: code just before the cursor, code just after it (fill-in-the-middle), then imports and signatures, then retrieved snippets from other files, lowest score dropped first. Bigger prompts help quality but cost latency; inline completions must appear in a few hundred milliseconds.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const W = +$('w').value * 1024, n = +$('n').value, cache = +$('c').value;
      const parts = [{ name: 'before cursor', t: 1500, col: '#2f5fd0' }, { name: 'after cursor', t: 500, col: '#0f8b8d' }, { name: 'imports, signatures', t: 400, col: '#7a4fd6' }];
      for (let i = 0; i < n; i++) parts.push({ name: 'snippet', t: 350, col: '#59636e', snip: true });
      let used = 0, dropped = 0; const kept = [];
      parts.forEach(p => { const room = W - used; if (room <= 0) { if (p.snip) dropped++; return; } const t = Math.min(p.t, room); if (p.snip && t < p.t) { dropped++; return; } kept.push({ ...p, t }); used += t; });
      let svg = '', x = 10; const sx = 800 / Math.max(W, 1);
      kept.forEach(p => { const w = p.t * sx; svg += `<rect x="${x}" y="15" width="${Math.max(1, w - 1)}" height="40" fill="${p.col}"/>`; if (w > 70) svg += `<text x="${x + 4}" y="40" font-size="11" fill="#fff">${p.name}</text>`; x += w; });
      svg += `<rect x="10" y="15" width="800" height="40" fill="none" stroke="#8a96a3"/><text x="10" y="75" font-size="11" fill="#8a96a3">${SD.fmt(used)} of ${SD.fmt(W)} tokens used</text>`;
      b.querySelector('svg').innerHTML = svg;
      const prefill = (cache ? used * 0.3 : used) * 0.04, ttft = 60 + prefill + 40;
      const snipsKept = kept.filter(p => p.snip).length, q = Math.min(100, 45 + Math.min(1, used / 2400) * 25 + snipsKept * 4 - Math.max(0, snipsKept - 8) * 2);
      $('k-t').textContent = Math.round(ttft) + ' ms'; $('kk-t').classList.toggle('hot', ttft > 400);
      $('k-q').textContent = Math.round(q) + ' / 100'; $('k-d').textContent = dropped;
      $('o-w').textContent = ': ' + SD.fmt(W) + ' tokens'; $('o-n').textContent = ': ' + n;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('aca-flow', box => SD.stepper(box, {
    title: 'One inline suggestion, typed over and cancelled', h: 380, w: 880,
    nodes: [
      { id: 'ed', label: 'Editor plugin', sub: 'debounce, cache', kind: 'client', x: 90, y: 180, w: 150 },
      { id: 'gw', label: 'Gateway', sub: 'auth, quotas', kind: 'edge', x: 300, y: 180, w: 130 },
      { id: 'cx', label: 'Context service', sub: 'repo index', kind: 'svc', x: 510, y: 70, w: 160, badge: 'above' },
      { id: 'm', label: 'Model servers', sub: 'GPU, prefix cache', kind: 'svc', x: 510, y: 300, w: 170, badge: 'below' },
      { id: 'tel', label: 'Telemetry', sub: 'accept rate', kind: 'queue', x: 780, y: 180, w: 130 }
    ],
    edges: [['ed', 'gw'], ['gw', 'cx'], ['gw', 'm'], ['ed', 'tel']],
    scenarios: [
      { name: 'Suggest', intro: 'Every keystroke could be a request, so most work is avoiding requests.', steps: [
        { at: 'ed', msg: 'typing paused 75 ms → build request', text: 'The plugin waits for a short pause and skips if a cached suggestion still matches what was typed.' },
        { from: 'ed', to: 'gw', msg: 'prefix, suffix, file path, open tabs (streamed)', text: 'The editor sends local context; secrets and excluded files are filtered client-side.' },
        { from: 'gw', to: 'cx', msg: 'related symbols for this file', text: 'Retrieved snippets from other files in the repo (definitions, similar code) are added within the token budget.' },
        { from: 'gw', to: 'm', msg: 'prompt 3,800 tokens, max 64 out', text: 'The prompt shares a long prefix with the previous request, so the server reuses cached attention state and only processes the new part.' },
        { from: 'm', to: 'ed', msg: 'streamed: "return items.filter(…"', res: true, text: 'Tokens stream back; the plugin shows grey ghost text, stopping at a natural boundary like end of line or block.' },
        { from: 'ed', to: 'tel', msg: 'accepted (Tab) after 1.2 s', text: 'Acceptance and later edits measure quality without storing user code by default.' }
      ] },
      { name: 'Typed over', intro: 'The user keeps typing before the answer arrives.', steps: [
        { from: 'ed', to: 'gw', msg: 'request #41', text: 'A suggestion is in flight.' },
        { at: 'ed', msg: 'user typed 3 more characters', bad: true, text: 'The pending result is now stale.' },
        { from: 'ed', to: 'gw', msg: 'cancel #41', text: 'Cancellation frees the GPU slot; at this request rate, wasted generations are a big cost.' },
        { at: 'm', msg: 'stop generation #41, free batch slot', state: { m: 'slot freed' }, res: true, text: 'Continuous batching lets the server drop one sequence and add another without waiting for the batch.' }
      ] }
    ]
  }));

  /* ================= RAG question answering ================= */
  SD.register('rag-chunks', box => {
    const fig = SD.frame(box, 'Chunk size decides what the model gets to read', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Chunk size<output id="o-c"></output></span><input type="range" id="c" min="1" max="12" value="4"></label>
      <label><span>Overlap<output id="o-o"></output></span><input type="range" id="o" min="0" max="3" value="0"></label>
      <label><span>Chunks retrieved (top k)<output id="o-k"></output></span><input type="range" id="k" min="1" max="6" value="2"></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 130" role="img" aria-label="Document chunks"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-a"><b id="k-a">0</b><span>answer sentences the model sees</span></div><div class="kpi"><b id="k-t">0</b><span>prompt tokens for context</span></div><div class="kpi"><b id="k-n">0</b><span>irrelevant sentences included</span></div></div>
      <p class="note">A 40-sentence policy document. The answer needs sentences 18 to 21 (outlined). Retrieval ranks chunks by how much of the question they cover. Small chunks split the answer across chunks; big chunks dilute it with unrelated text and cost tokens. Overlap helps answers that cross a boundary.</p>`;
    const $ = id => b.querySelector('#' + id), ans = [17, 18, 19, 20];
    function draw() {
      const C = +$('c').value, O = Math.min(+$('o').value, C - 1), K = +$('k').value, step = C - O, chunks = [];
      for (let s = 0; s < 40; s += step) { chunks.push({ s, e: Math.min(40, s + C) }); if (s + C >= 40) break; }
      chunks.forEach((c, i) => { const hit = ans.filter(a => a >= c.s && a < c.e).length; c.score = hit / ans.length + (hit ? 0.5 * hit / (c.e - c.s) : 0) - i * 1e-4; });
      const top = chunks.slice().sort((a, z) => z.score - a.score).slice(0, K).filter(c => c.score > 0.01);
      const seen = new Set(); top.forEach(c => { for (let i = c.s; i < c.e; i++) seen.add(i); });
      let svg = '';
      for (let i = 0; i < 40; i++) {
        const x = 10 + i * 20, isAns = ans.includes(i), inTop = seen.has(i);
        svg += `<rect x="${x}" y="20" width="18" height="34" rx="3" fill="${inTop ? (isAns ? '#0f8b8d' : '#59636e') : '#8a96a3'}" opacity="${inTop ? 1 : 0.3}" stroke="${isAns ? '#e8251a' : 'none'}" stroke-width="2"/>`;
      }
      chunks.forEach((c, i) => { const y = 66 + (i % 3) * 14, chosen = top.includes(c); svg += `<line x1="${10 + c.s * 20}" y1="${y}" x2="${8 + c.e * 20}" y2="${y}" stroke="${chosen ? '#2f5fd0' : '#8a96a3'}" stroke-width="${chosen ? 5 : 2}" opacity="${chosen ? 1 : 0.5}"/>`; });
      svg += `<text x="10" y="14" font-size="11" fill="#8a96a3">sentences</text><text x="10" y="126" font-size="11" fill="#8a96a3">chunks (thick blue = retrieved)</text>`;
      b.querySelector('svg').innerHTML = svg;
      const a = ans.filter(i => seen.has(i)).length;
      $('k-a').textContent = a + ' of 4'; $('kk-a').classList.toggle('hot', a < 4);
      $('k-t').textContent = SD.fmt(seen.size * 30); $('k-n').textContent = seen.size - a;
      $('o-c').textContent = ': ' + C + ' sentences'; $('o-o').textContent = ': ' + O; $('o-k').textContent = ': ' + K;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('rag-flow', box => SD.stepper(box, {
    title: 'Ingest once, answer with citations', h: 400, w: 880,
    nodes: [
      { id: 'src', label: 'Sources', sub: 'wiki, PDFs, tickets', kind: 'client', x: 90, y: 70, w: 150 },
      { id: 'ing', label: 'Ingestion', sub: 'parse, chunk, embed', kind: 'svc', x: 330, y: 70, w: 170, badge: 'above' },
      { id: 'idx', label: 'Indexes', sub: 'vector + keyword + ACLs', kind: 'db', x: 600, y: 70, w: 190 },
      { id: 'u', label: 'User', kind: 'client', x: 90, y: 300, w: 100 },
      { id: 'qa', label: 'Answer service', sub: 'retrieve, rerank, prompt', kind: 'svc', x: 330, y: 300, w: 190, badge: 'below' },
      { id: 'llm', label: 'LLM', kind: 'edge', x: 620, y: 300, w: 110 }
    ],
    edges: [['src', 'ing'], ['ing', 'idx'], ['u', 'qa'], ['qa', 'idx'], ['qa', 'llm']],
    scenarios: [
      { name: 'Ingest', intro: 'Documents change; the index must follow.', steps: [
        { from: 'src', to: 'ing', msg: 'changed: "Travel policy v7.pdf"', text: 'Connectors detect changes (webhooks or periodic crawls) and send only changed documents.' },
        { at: 'ing', msg: 'parse layout → split by headings → 300-token chunks', state: { ing: '42 chunks' }, text: 'Structure-aware chunking keeps sections, tables and headings together; each chunk keeps its title path.' },
        { from: 'ing', to: 'idx', msg: 'upsert 42 chunks: embedding, text, doc id, ACL groups', res: true, text: 'Old chunks of the document are replaced. Permissions are copied so retrieval can filter by the asking user.' }
      ] },
      { name: 'Answer', intro: 'Retrieval quality decides answer quality.', steps: [
        { from: 'u', to: 'qa', msg: '"Can I expense a hotel upgrade?"', text: 'The question may be rewritten using chat history into a standalone query.' },
        { from: 'qa', to: 'idx', msg: 'hybrid search: vector + BM25, filter by user groups', text: 'Keyword search catches exact terms and codes that embeddings miss; permission filters stop leaks across teams.' },
        { at: 'qa', msg: 'rerank 50 → keep best 6', text: 'A cross-encoder reranker reads question and chunk together and is much more precise than vector distance.' },
        { from: 'qa', to: 'llm', msg: 'instructions + 6 chunks with ids + question', text: 'The prompt tells the model to answer only from the sources and cite chunk ids, or to say it does not know.' },
        { from: 'llm', to: 'u', msg: 'answer with citations [2][5]', res: true, text: 'Citations link to the source passages so users can check. Answers, sources and feedback are logged for evaluation.' }
      ] }
    ]
  }));

  /* ================= Autonomous coding agent ================= */
  SD.register('ag-compound', box => {
    const fig = SD.frame(box, 'Why long agent runs need checks along the way', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Chance each step is right<output id="o-p"></output></span><input type="range" id="p" min="80" max="99" value="95"></label>
      <label><span>Steps in the task<output id="o-n"></output></span><input type="range" id="n" min="5" max="100" step="5" value="40"></label>
      <label><span>Verification</span><select id="v"><option value="0">None: run to the end</option><option value="1">Run tests every 5 steps, retry</option></select></label></div>
      <div class="stage" style="padding:0"><canvas width="780" height="150" style="width:100%"></canvas></div>
      <div class="kpis"><div class="kpi" id="kk-s"><b id="k-s">0</b><span>chance the run succeeds</span></div><div class="kpi"><b id="k-c">0</b><span>expected steps (cost)</span></div></div>
      <p class="note">Errors compound: 95% per step over 40 steps is only 13% overall. Checking work (tests, type checks, linters) after small chunks catches a wrong step early and retries just that chunk, so success stays high at the cost of extra steps.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const p = +$('p').value / 100, n = +$('n').value, v = +$('v').value;
      const c = b.querySelector('canvas'), x = c.getContext('2d'); x.clearRect(0, 0, c.width, c.height);
      const X = i => 40 + i / 100 * 720, Y = s => 130 - s * 115, chunk = 5, detect = 0.9, tries = 3;
      const chunkOk = q => { const pc = q ** chunk, fd = (1 - pc) * detect; return pc * (1 - fd ** tries) / (1 - fd); };
      const curve = (k, ver) => ver ? chunkOk(p) ** (k / chunk) : p ** k;
      x.strokeStyle = '#8a96a3'; x.lineWidth = 1; x.beginPath(); x.moveTo(40, 130); x.lineTo(760, 130); x.moveTo(40, 130); x.lineTo(40, 10); x.stroke();
      x.fillStyle = '#8a96a3'; x.font = '11px Inter'; x.fillText('100%', 4, 18); x.fillText('0', 26, 132); x.fillText('steps → 100', 690, 146);
      [[0, '#e8251a'], [1, '#0f8b8d']].forEach(([ver, col]) => { x.strokeStyle = col; x.lineWidth = ver === v ? 3 : 1.2; x.globalAlpha = ver === v ? 1 : 0.4; x.beginPath(); for (let k = 0; k <= 100; k++) { const s = curve(k, ver); k ? x.lineTo(X(k), Y(s)) : x.moveTo(X(k), Y(s)); } x.stroke(); });
      x.globalAlpha = 1; x.strokeStyle = '#2f5fd0'; x.setLineDash([4, 3]); x.beginPath(); x.moveTo(X(n), 10); x.lineTo(X(n), 130); x.stroke(); x.setLineDash([]);
      const s = curve(n, v), cost = v ? n * (1 + (1 - p ** chunk) * 1.2) + n / chunk : n;
      $('k-s').textContent = Math.round(s * 100) + '%'; $('kk-s').classList.toggle('hot', s < 0.5);
      $('k-c').textContent = Math.round(cost);
      $('o-p').textContent = ': ' + Math.round(p * 100) + '%'; $('o-n').textContent = ': ' + n;
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('ag-flow', box => SD.stepper(box, {
    title: 'An agent fixes an issue inside a sandbox', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Developer', sub: 'assigns issue', kind: 'client', x: 80, y: 80, w: 130 },
      { id: 'orc', label: 'Agent runtime', sub: 'loop, budget, state', kind: 'svc', x: 320, y: 80, w: 170, badge: 'above' },
      { id: 'llm', label: 'LLM', kind: 'edge', x: 600, y: 80, w: 100 },
      { id: 'sb', label: 'Sandbox VM', sub: 'repo clone, tools', kind: 'svc', x: 320, y: 290, w: 170, badge: 'below' },
      { id: 'st', label: 'Run store', sub: 'checkpoints, logs', kind: 'db', x: 600, y: 290, w: 150 },
      { id: 'pr', label: 'Pull request', kind: 'client', x: 810, y: 190, w: 120 }
    ],
    edges: [['u', 'orc'], ['orc', 'llm'], ['orc', 'sb'], ['orc', 'st'], ['orc', 'pr']],
    scenarios: [
      { name: 'Plan, act, verify', intro: 'The model decides; the runtime executes and enforces limits.', steps: [
        { from: 'u', to: 'orc', msg: 'issue #318: date parsing fails for ISO weeks', text: 'The task arrives with repository, permissions and a budget (time, tokens, money).' },
        { from: 'orc', to: 'sb', msg: 'start VM, clone repo at main, no network except package mirror', text: 'Code runs in an isolated, disposable sandbox with only the permissions it needs.' },
        { from: 'orc', to: 'llm', msg: 'task + tool list + repo map', text: 'The model plans and replies with a tool call, such as search, read file, edit, run command.' },
        { from: 'orc', to: 'sb', msg: 'run: grep -rn "isoweek" src/', text: 'The runtime executes the call and returns the output (truncated) to the model. This loop repeats.' },
        { from: 'orc', to: 'st', msg: 'checkpoint after step 12', text: 'State (messages, file diffs) is saved so a crash resumes instead of restarting.' },
        { from: 'orc', to: 'sb', msg: 'run tests: 1 failed', bad: true, text: 'Tests are the main source of truth; the failure output goes back to the model.' },
        { from: 'orc', to: 'llm', msg: 'test output → fix', text: 'The model edits again; the runtime caps retries so a stuck agent stops.' },
        { from: 'orc', to: 'pr', msg: 'open PR with diff, test results, summary', res: true, text: 'A human reviews and merges. The agent never pushes to protected branches.' }
      ] },
      { name: 'Out of budget', intro: 'Agents must stop gracefully.', steps: [
        { at: 'orc', msg: 'step 80 of 80 max, tests still failing', bad: true, text: 'Budgets prevent runaway cost and loops.' },
        { from: 'orc', to: 'st', msg: 'save transcript and partial diff', text: 'Work is kept for a human to continue.' },
        { from: 'orc', to: 'u', msg: 'stopped: summary of what was tried, draft branch', res: true, text: 'A clear hand-off is better than a silent failure or an unsafe change.' }
      ] }
    ]
  }));

  /* ================= Multi-agent orchestration ================= */
  SD.register('mao-patterns', box => {
    const fig = SD.frame(box, 'One agent or many?', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Independent sub-tasks<output id="o-n"></output></span><input type="range" id="n" min="1" max="12" value="6"></label>
      <label><span>Tokens of reading per sub-task<output id="o-t"></output></span><input type="range" id="t" min="5" max="100" step="5" value="40"></label>
      <label><span>Pattern</span><select id="m"><option value="single">Single agent, sequential</option><option value="sup">Supervisor + workers</option></select></label></div>
      <div class="stage" style="padding:0"><svg viewBox="0 0 820 150" role="img" aria-label="Timeline"></svg></div>
      <div class="kpis"><div class="kpi" id="kk-l"><b id="k-l">0</b><span>wall-clock time</span></div><div class="kpi"><b id="k-k">0</b><span>total tokens (cost)</span></div><div class="kpi" id="kk-c"><b id="k-c">0</b><span>largest single context</span></div></div>
      <p class="note">Workers each read their own material in a fresh context and return a short summary, so work runs in parallel and no context overflows. The price is more total tokens (each worker needs instructions, the supervisor reads all summaries) and coordination. For tightly linked tasks, one agent is often better.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const n = +$('n').value, t = +$('t').value * 1000, sup = $('m').value === 'sup', inst = 4000, summ = 1500, rate = 2000;
      let svg = '', wall, tok, ctx;
      if (!sup) {
        wall = n * t / rate; tok = inst + n * t; ctx = inst + n * t;
        const w = 760 / n;
        for (let i = 0; i < n; i++) svg += `<rect x="${30 + i * w}" y="60" width="${w - 3}" height="30" rx="4" fill="#2f5fd0"/>`;
        svg += `<text x="30" y="50" font-size="11" fill="#8a96a3">one agent, one growing context</text>`;
      } else {
        const plan = inst / rate, work = (inst + t) / rate, merge = (inst + n * summ) / rate; wall = plan + work + merge;
        tok = inst + n * (inst + t) + inst + n * summ; ctx = Math.max(inst + t, inst + n * summ);
        const sx = 760 / wall, rh = Math.min(16, 100 / n);
        svg += `<rect x="30" y="20" width="${plan * sx}" height="16" rx="3" fill="#1d2329"/><text x="34" y="14" font-size="10" fill="#8a96a3">plan</text>`;
        for (let i = 0; i < n; i++) svg += `<rect x="${30 + plan * sx}" y="${40 + i * rh}" width="${work * sx - 2}" height="${rh - 3}" rx="3" fill="#7a4fd6"/>`;
        svg += `<rect x="${30 + (plan + work) * sx}" y="20" width="${merge * sx}" height="16" rx="3" fill="#0f8b8d"/><text x="${30 + (plan + work) * sx}" y="14" font-size="10" fill="#8a96a3">merge</text>`;
      }
      b.querySelector('svg').innerHTML = svg;
      $('k-l').textContent = Math.round(wall) + ' s'; $('kk-l').classList.toggle('hot', wall > 120);
      $('k-k').textContent = SD.fmt(tok); $('k-c').textContent = SD.fmt(ctx); $('kk-c').classList.toggle('hot', ctx > 200000);
      $('o-n').textContent = ': ' + n; $('o-t').textContent = ': ' + SD.fmt(t);
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('mao-flow', box => SD.stepper(box, {
    title: 'A supervisor runs workers as a durable workflow', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'User', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'sup', label: 'Supervisor agent', sub: 'plans, merges', kind: 'svc', x: 290, y: 190, w: 170, badge: 'above' },
      { id: 'wf', label: 'Workflow engine', sub: 'durable state, retries', kind: 'queue', x: 520, y: 70, w: 190 },
      { id: 'w1', label: 'Worker: research', kind: 'svc', x: 440, y: 320, w: 170, badge: 'below' },
      { id: 'w2', label: 'Worker: code', kind: 'svc', x: 680, y: 320, w: 150, badge: 'below' },
      { id: 'tools', label: 'Tools', sub: 'search, sandbox', kind: 'edge', x: 800, y: 180, w: 120 }
    ],
    edges: [['u', 'sup'], ['sup', 'wf'], ['wf', 'w1'], ['wf', 'w2'], ['w1', 'tools'], ['w2', 'tools']],
    scenarios: [
      { name: 'Fan out and merge', intro: 'Parallel workers with isolated contexts.', steps: [
        { from: 'u', to: 'sup', msg: '"Compare 3 payment SDKs and prototype the best"', text: 'The supervisor breaks the goal into sub-tasks with clear inputs, outputs and limits.' },
        { from: 'sup', to: 'wf', msg: 'start tasks: research ×3, then code ×1', text: 'Tasks and their dependencies are recorded in a workflow engine, not just in the model\'s memory.' },
        { from: 'wf', to: 'w1', msg: 'research SDK A (budget 50K tokens)', text: 'Each worker gets only what it needs and its own tools and permissions.' },
        { from: 'w1', to: 'tools', msg: 'search docs, read pages', text: 'Workers run in parallel; their long reading stays in their own context.' },
        { from: 'w1', to: 'wf', msg: 'summary: 400 words + sources', text: 'Workers return structured, short results.' },
        { from: 'wf', to: 'w2', msg: 'code prototype with SDK B (after research)', text: 'Dependent tasks start when inputs are ready.' },
        { from: 'wf', to: 'sup', msg: 'all results', res: true, text: 'The supervisor merges, checks against the goal, and replies or plans another round.' }
      ] },
      { name: 'Worker fails', intro: 'Durable state turns a crash into a retry.', steps: [
        { from: 'wf', to: 'w2', msg: 'code prototype', text: 'Long-running worker.' },
        { at: 'w2', msg: 'process crashed at step 30', bad: true, state: { w2: 'crashed' }, text: 'Model calls time out, tools fail, machines die.' },
        { at: 'wf', msg: 'resume from last checkpoint (step 28)', text: 'The workflow engine replays recorded results instead of re-calling tools with side effects, so nothing runs twice.' },
        { from: 'wf', to: 'w2', msg: 'continue at step 29', res: true, text: 'The user sees a delay, not a failure. Loops are bounded by per-task budgets.' }
      ] }
    ]
  }));
}
