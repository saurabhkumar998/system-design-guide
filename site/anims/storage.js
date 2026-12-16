/* Visuals for Module 7: Storage internals. */
{
  /* ---------- Block vs file vs object ---------- */
  SD.register('storage-kinds', box => SD.stepper(box, {
    title: 'Three ways to store bytes', h: 320,
    nodes: [
      { id: 'app', label: 'Application', kind: 'svc', x: 100, y: 160, w: 140 },
      { id: 'blk', label: 'Block volume', sub: 'EBS, SAN, local SSD', kind: 'db', x: 420, y: 60, w: 180, h: 56, badge: 'above' },
      { id: 'fs', label: 'File share', sub: 'NFS, EFS, SMB', kind: 'db', x: 420, y: 160, w: 180, h: 56 },
      { id: 'obj', label: 'Object store', sub: 'S3, GCS, Azure Blob', kind: 'db', x: 420, y: 260, w: 180, h: 56, badge: 'below' },
      { id: 'd', label: 'Disks', kind: 'edge', x: 740, y: 160, w: 120 }
    ],
    edges: [['app', 'blk'], ['app', 'fs'], ['app', 'obj'], ['blk', 'd'], ['fs', 'd'], ['obj', 'd']],
    scenarios: [
      { name: 'Block', intro: 'The application (usually through a file system or database) reads and writes numbered fixed-size blocks.', steps: [
        { from: 'app', to: 'blk', msg: 'write block 81,920 (4 KB)', text: 'The volume looks like a raw disk. It knows nothing about files: only "block number N contains these bytes".' },
        { at: 'blk', msg: 'sub-ms, attached to one server', state: { blk: '~0.1–1 ms latency' }, text: 'Very low latency and in-place updates of any 4 KB block, which is exactly what databases need. Usually attached to one machine at a time.' },
        { from: 'blk', to: 'd', msg: 'replicated in the zone', res: true, text: 'Cloud volumes are replicated within an availability zone. Use for databases, boot disks and anything needing random writes.' }
      ] },
      { name: 'File', intro: 'A shared file system with folders, names and permissions, over the network.', steps: [
        { from: 'app', to: 'fs', msg: 'open /reports/q3.csv, append', text: 'Familiar POSIX operations: open, seek, append, rename, lock. Many servers can mount the same share.' },
        { at: 'fs', msg: 'metadata server keeps the tree', state: { fs: 'directory tree + locks' }, text: 'Keeping one consistent directory tree and file locks across clients costs latency (ms) and limits scale.' },
        { from: 'fs', to: 'd', msg: 'shared by many servers', res: true, text: 'Use when existing software expects files and several machines need them: shared home folders, legacy apps, some ML training data.' }
      ] },
      { name: 'Object', intro: 'Whole objects stored under a key in a flat namespace, through an HTTP API.', steps: [
        { from: 'app', to: 'obj', msg: 'PUT /photos/u7/9f2.jpg', text: 'You write a whole object (bytes plus metadata) under a key. No in-place edits: to change it, you write a new version.' },
        { at: 'obj', msg: 'flat keys, HTTP, ~10–100 ms', state: { obj: 'virtually unlimited' }, text: 'Practically unlimited capacity and throughput, very durable (11 nines), cheap, but higher latency per request.' },
        { from: 'obj', to: 'd', msg: 'erasure coded across zones', res: true, text: 'Use for images, video, backups, logs and data lakes. Pair it with a CDN for serving to users.' }
      ] }
    ]
  }));

  /* ---------- RAID simulator ---------- */
  SD.register('raid-sim', box => {
    const fig = SD.frame(box, 'RAID simulator', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Level<select id="lv"><option value="0">RAID 0 (striping)</option><option value="1">RAID 1 (mirroring)</option><option value="5" selected>RAID 5 (single parity)</option><option value="6">RAID 6 (double parity)</option><option value="10">RAID 10 (mirrored stripes)</option></select></label>
      <label><span>Disks<output id="o-n"></output></span><input type="range" id="n" min="2" max="8" value="4"></label>
      <label><span>Disk size<output id="o-s"></output></span><input type="range" id="s" min="1" max="20" value="8"></label></div>
      <div class="inrow"><button class="vbtn" id="heal">Replace failed disks</button><span class="note" style="margin:0">Click a disk to fail it.</span></div>
      <div class="stage" style="padding:0;margin-top:8px"><svg viewBox="0 0 820 300" role="img" aria-label="Disks with data and parity blocks"></svg></div>
      <div class="kpis"><div class="kpi"><b id="k-cap">0</b><span>usable capacity</span></div><div class="kpi"><b id="k-tol">0</b><span>disk failures it survives</span></div><div class="kpi"><b id="k-w">0</b><span>disk writes per small write</span></div><div class="kpi hot"><b id="k-st">healthy</b><span>array state</span></div></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id);
    let failed = new Set();
    function layout(lv, n) {
      // returns rows of cells: {t:'D'|'P'|'Q'|'M', label}
      const rows = [];
      for (let r = 0; r < 5; r++) {
        const row = [];
        if (lv === '0') for (let d = 0; d < n; d++) row.push({ t: 'D', l: 'A' + (r * n + d + 1) });
        else if (lv === '1') for (let d = 0; d < n; d++) row.push({ t: d ? 'M' : 'D', l: 'A' + (r + 1) });
        else if (lv === '5') { const p = (n - 1 - r % n + n) % n; let k = 0; for (let d = 0; d < n; d++) row.push(d === p ? { t: 'P', l: 'P' + (r + 1) } : { t: 'D', l: 'A' + (r * (n - 1) + ++k) }); }
        else if (lv === '6') { const p = (n - 1 - r % n + n) % n, q = (p + 1) % n; let k = 0; for (let d = 0; d < n; d++) row.push(d === p ? { t: 'P', l: 'P' + (r + 1) } : d === q ? { t: 'Q', l: 'Q' + (r + 1) } : { t: 'D', l: 'A' + (r * (n - 2) + ++k) }); }
        else { const pairs = Math.floor(n / 2); for (let d = 0; d < n; d++) { const pr = Math.floor(d / 2); row.push(d < pairs * 2 ? { t: d % 2 ? 'M' : 'D', l: 'A' + (r * pairs + pr + 1) } : { t: 'X', l: 'unused' }); } }
        rows.push(row);
      }
      return rows;
    }
    function draw() {
      const lv = $('lv').value; let n = +$('n').value;
      const minN = { 0: 2, 1: 2, 5: 3, 6: 4, 10: 4 }[lv];
      if (n < minN) { n = minN; $('n').value = n; }
      if (lv === '10' && n % 2) { n = Math.min(8, n + 1); $('n').value = n; }
      [...failed].forEach(d => { if (d >= n) failed.delete(d); });
      const S = +$('s').value, f = failed.size;
      const cap = lv === '0' ? n * S : lv === '1' ? S : lv === '5' ? (n - 1) * S : lv === '6' ? (n - 2) * S : (n / 2) * S;
      const tol = lv === '0' ? 0 : lv === '1' ? n - 1 : lv === '5' ? 1 : lv === '6' ? 2 : 1;
      let alive;
      if (lv === '10') { alive = true; for (let p = 0; p < n / 2; p++) if (failed.has(2 * p) && failed.has(2 * p + 1)) alive = false; }
      else alive = f <= tol;
      const rows = layout(lv, n), W = Math.min(110, 760 / n), colors = { D: 'var(--k-db)', M: 'var(--k-cache)', P: 'var(--k-queue)', Q: '#b0306a', X: 'var(--panel2)' };
      let s = '';
      for (let d = 0; d < n; d++) {
        const x = 20 + d * (W + 8), dead = failed.has(d);
        s += `<g class="disk" data-d="${d}" style="cursor:pointer"><rect x="${x}" y="10" width="${W}" height="270" rx="10" fill="var(--panel2)" stroke="${dead ? '#e8251a' : 'var(--line)'}" stroke-width="${dead ? 3 : 1}"/><text x="${x + W / 2}" y="32" text-anchor="middle" style="font:600 13px Inter;fill:${dead ? '#e8251a' : 'var(--ink)'}">Disk ${d + 1}${dead ? ' ✕' : ''}</text>`;
        rows.forEach((row, r) => { const c = row[d]; s += `<rect x="${x + 8}" y="${44 + r * 46}" width="${W - 16}" height="38" rx="6" fill="${colors[c.t]}" opacity="${dead ? .25 : 1}"/><text x="${x + W / 2}" y="${68 + r * 46}" text-anchor="middle" style="font:600 12px Inter;fill:${c.t === 'X' ? 'var(--mute)' : '#fff'}">${c.l}</text>`; });
        s += '</g>';
      }
      b.querySelector('svg').innerHTML = s;
      b.querySelectorAll('.disk').forEach(g => g.onclick = () => { const d = +g.dataset.d; failed.has(d) ? failed.delete(d) : failed.add(d); draw(); });
      $('o-n').textContent = ': ' + n; $('o-s').textContent = ': ' + S + ' TB';
      $('k-cap').textContent = cap + ' TB of ' + n * S;
      $('k-tol').textContent = lv === '10' ? '1 (up to ' + n / 2 + ' if lucky)' : lv === '1' ? n - 1 : tol;
      $('k-w').textContent = { 0: '1', 1: String(n), 5: '2 reads + 2 writes', 6: '3 reads + 3 writes', 10: '2' }[lv];
      $('k-st').textContent = !f ? 'healthy' : alive ? 'degraded' : 'DATA LOST';
      $('k-st').parentElement.classList.toggle('hot', f > 0);
      const legend = 'Blue: data. Teal: mirror copy. Purple: parity. Pink: second parity.';
      $('msg').textContent = !f ? legend + ' ' + ({ 0: 'Fast and uses all capacity, but one disk failure loses everything.', 1: 'Every disk holds a full copy: simple and robust, but you pay for n copies.', 5: 'Parity lets the array rebuild any one lost disk by XOR of the others. Small writes cost 4 disk operations (the write penalty).', 6: 'Two independent parities survive two failures, important for large disks where a second failure during a long rebuild is likely.', 10: 'Mirrored pairs, striped. Fast writes and rebuilds; survives one failure per pair.' }[lv])
        : alive ? 'Degraded: reads of the lost disk are recomputed from the others, which is slower. Replace it quickly: the rebuild reads every other disk in full, and for one ' + S + ' TB disk takes many hours, during which another failure ' + (lv === '6' && f === 1 ? 'is still survivable.' : 'means data loss.')
        : 'Data lost: too many disks failed. RAID is not a backup: it does not protect against deletes, corruption, ransomware or losing the whole machine.';
    }
    $('heal').onclick = () => { failed.clear(); draw(); };
    b.addEventListener('input', draw); b.querySelector('#lv').addEventListener('change', () => { failed.clear(); draw(); });
    draw();
  });

  /* ---------- WAL ---------- */
  SD.register('wal-crash', box => SD.stepper(box, {
    title: 'Write-ahead log: commit, crash, recover', h: 340,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 90, y: 170, w: 110 },
      { id: 'db', label: 'Database engine', sub: 'buffer pool in RAM', kind: 'svc', x: 330, y: 170, w: 190, badge: 'above' },
      { id: 'wal', label: 'WAL file', sub: 'append only, fsync', kind: 'db', x: 650, y: 70, w: 170, h: 56, badge: 'above' },
      { id: 'pg', label: 'Data files', sub: 'pages, random writes', kind: 'db', x: 650, y: 270, w: 170, h: 56, badge: 'below' }
    ],
    edges: [['c', 'db'], ['db', 'wal'], ['db', 'pg'], ['wal', 'pg']],
    state: { wal: 'checkpoint at LSN 100', pg: 'up to LSN 100' },
    scenarios: [
      { name: 'Commit and crash', intro: 'Log first, data pages later. The log alone is enough to recover.', steps: [
        { from: 'c', to: 'db', msg: 'UPDATE balance = 320 WHERE id = 7', text: 'A transaction changes a row.' },
        { at: 'db', msg: 'change page in RAM', state: { db: 'page 42 dirty (in RAM only)' }, text: 'The engine changes the page in its in-memory buffer pool. The data file on disk is not touched yet.' },
        { from: 'db', to: 'wal', msg: 'append LSN 101 + COMMIT, fsync', state: { wal: 'LSN 101 durable' }, text: 'It appends a log record describing the change and the commit, and forces it to disk (fsync). This is one small sequential write.' },
        { from: 'db', to: 'c', msg: 'COMMIT OK', res: true, text: 'Only now does the client hear "committed". The data file still has the old value.' },
        { at: 'db', msg: 'power cut', bad: true, state: { db: 'RAM lost' }, hot: ['db'], text: 'The server loses power. The dirty page in RAM is gone.' },
        { from: 'wal', to: 'pg', msg: 'recovery: redo from checkpoint', state: { pg: 'up to LSN 101' }, res: true, text: 'On restart, the engine reads the log from the last checkpoint (LSN 100) and redoes every committed change. Balance is 320 again. Changes from transactions that never committed are undone or ignored.' }
      ] },
      { name: 'Checkpoint', intro: 'Writing dirty pages in the background so recovery does not replay forever.', state: { wal: 'LSN 101 to 5,000', pg: 'up to LSN 100' }, steps: [
        { at: 'db', msg: 'thousands of dirty pages', state: { db: '4,900 changes in RAM' }, text: 'Over time, many committed changes exist only in the log and in RAM.' },
        { from: 'db', to: 'pg', msg: 'flush dirty pages', state: { pg: 'up to LSN 5,000' }, text: 'A checkpoint writes dirty pages to the data files, spread out over time to avoid an I/O spike.' },
        { from: 'db', to: 'wal', msg: 'record checkpoint 5,000', state: { wal: 'checkpoint at LSN 5,000' }, text: 'It records the checkpoint position in the log.' },
        { at: 'wal', msg: 'old segments recyclable', res: true, text: 'Log segments before the checkpoint are no longer needed for crash recovery (but may be kept for replicas and point-in-time backups). Recovery now starts at LSN 5,000.' }
      ] }
    ]
  }));

  /* ---------- HDFS write pipeline ---------- */
  SD.register('hdfs-write', box => SD.stepper(box, {
    title: 'Writing a file to HDFS', h: 340,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 90, y: 170, w: 110 },
      { id: 'nn', label: 'NameNode', sub: 'metadata only', kind: 'svc', x: 330, y: 60, w: 170, badge: 'above' },
      { id: 'd1', label: 'DataNode 1', sub: 'rack A', kind: 'db', x: 330, y: 270, w: 150, h: 56, badge: 'below' },
      { id: 'd2', label: 'DataNode 2', sub: 'rack B', kind: 'db', x: 560, y: 270, w: 150, h: 56, badge: 'below' },
      { id: 'd3', label: 'DataNode 3', sub: 'rack B', kind: 'db', x: 760, y: 170, w: 150, h: 56, badge: 'above' }
    ],
    edges: [['c', 'nn'], ['c', 'd1'], ['d1', 'd2'], ['d2', 'd3'], ['nn', 'd3']],
    scenarios: [
      { name: 'Write one block', intro: 'Metadata goes through the NameNode; data flows directly between client and DataNodes.', steps: [
        { from: 'c', to: 'nn', msg: 'create /logs/day.log, add block', text: 'The client asks the NameNode to create the file and allocate its first block (128 MB by default).' },
        { from: 'nn', to: 'c', msg: 'block 9: DN1, DN2, DN3', res: true, state: { nn: 'block 9 → DN1, DN2, DN3' }, text: 'The NameNode picks 3 DataNodes: one on the writer\'s rack, two on another rack, so a whole rack can fail without losing the block.' },
        { from: 'c', to: 'd1', msg: 'stream packets', text: 'The client streams the data in small packets to the first DataNode only.' },
        { from: 'd1', to: 'd2', msg: 'forward', state: { d1: 'block 9 copy' }, text: 'Each DataNode stores the packet and forwards it down the pipeline, so the client\'s upload bandwidth is used once.' },
        { from: 'd2', to: 'd3', msg: 'forward', state: { d2: 'block 9 copy', d3: 'block 9 copy' }, text: 'The third copy is written.' },
        { from: 'd1', to: 'c', msg: 'acks flow back', res: true, text: 'Acknowledgements travel back up the pipeline. When the file is closed, the NameNode records it as complete.' }
      ] },
      { name: 'A DataNode dies', intro: 'Heartbeats detect the loss and the NameNode restores the replica count.', state: { d1: 'block 9', d2: 'block 9', d3: 'block 9' }, steps: [
        { at: 'd2', msg: 'no heartbeat', bad: true, state: { d2: 'DOWN' }, text: 'DataNodes send heartbeats every few seconds and block reports periodically. DataNode 2 goes silent.' },
        { at: 'nn', msg: 'block 9 under-replicated', hot: ['nn'], state: { nn: 'block 9 has 2 of 3' }, text: 'After a timeout (about 10 minutes by default, to avoid reacting to short blips) the NameNode marks its blocks under-replicated.' },
        { from: 'nn', to: 'd3', msg: 'copy block 9 to a new node', text: 'It tells a node that has the block to copy it to another healthy node, respecting the rack rules.' },
        { at: 'd3', msg: 'back to 3 copies', res: true, state: { nn: 'block 9 has 3 of 3' }, text: 'The replica count is restored. Clients reading the file never noticed: they read any live replica and verify each block with checksums.' }
      ] }
    ]
  }));

  /* ---------- Time-series compression ---------- */
  SD.register('ts-compress', box => {
    const fig = SD.frame(box, 'Compressing a time series', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
        <label><span>Timestamp jitter<output id="o-j"></output></span><input type="range" id="j" min="0" max="100" value="5"></label>
        <label><span>How often the value changes<output id="o-v"></output></span><input type="range" id="v" min="0" max="100" value="30"></label>
      </div>
      <div class="cols2"><div><h4 style="margin:.4em 0 .3em">First 8 points (scrape every 10 s)</h4><ul class="log" id="pts" style="font-family:ui-monospace,monospace;font-size:13px"></ul></div>
      <div><h4 style="margin:.4em 0 .3em">Bits per point, 1,000 points</h4><div class="stage" style="padding:0"><svg viewBox="0 0 380 200" role="img" aria-label="Raw vs compressed size"></svg></div></div></div>
      <div class="kpis"><div class="kpi"><b id="k-raw">0</b><span>raw (16 bytes per point)</span></div><div class="kpi"><b id="k-c">0</b><span>compressed</span></div><div class="kpi hot"><b id="k-r">0</b><span>compression ratio</span></div></div>
      <p class="note">Timestamps are stored as the change in the gap between points (delta of delta): a steady 10 s scrape costs 1 bit per point. Values are XORed with the previous value: an unchanged value costs 1 bit, a small change only the bits that differ. This is the idea behind Facebook's Gorilla, used by Prometheus and many others.</p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const J = +$('j').value / 100, V = +$('v').value / 100;
      let seed = 7; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
      const ts = [], vs = []; let t = 1700000000, v = 42.0;
      for (let i = 0; i < 1000; i++) { t += 10 + (rnd() < J ? Math.round((rnd() - .5) * 4) : 0); if (rnd() < V) v = Math.round((v + (rnd() - .5) * 4) * 100) / 100; ts.push(t); vs.push(v); }
      // timestamp bits
      let tb = 64 + 14, prevD = ts[1] - ts[0];
      for (let i = 2; i < ts.length; i++) { const d = ts[i] - ts[i - 1], dd = d - prevD; prevD = d; const a = Math.abs(dd); tb += dd === 0 ? 1 : a <= 63 ? 9 : a <= 255 ? 12 : a <= 2047 ? 16 : 36; }
      // value bits (approximate Gorilla XOR)
      const f64 = new Float64Array(1), u = new BigUint64Array(f64.buffer); const bits = x => { f64[0] = x; return u[0]; };
      let vb = 64, prevLZ = -1, prevTZ = -1;
      for (let i = 1; i < vs.length; i++) {
        const x = bits(vs[i]) ^ bits(vs[i - 1]);
        if (x === 0n) { vb += 1; continue; }
        const s = x.toString(2).padStart(64, '0'), lz = Math.min(31, s.indexOf('1')), tz = 63 - s.lastIndexOf('1'), m = 64 - lz - tz;
        if (prevLZ >= 0 && lz >= prevLZ && tz >= prevTZ) vb += 2 + (64 - prevLZ - prevTZ);
        else { vb += 2 + 5 + 6 + m; prevLZ = lz; prevTZ = tz; }
      }
      const raw = 1000 * 16, comp = Math.ceil((tb + vb) / 8);
      $('pts').innerHTML = ts.slice(0, 8).map((x, i) => `<li>t=${x}  Δ=${i ? x - ts[i - 1] : '–'}  v=${vs[i].toFixed(2)}</li>`).join('');
      const bar = (y, w, c, l) => `<rect x="110" y="${y}" width="${Math.max(2, w)}" height="34" rx="5" fill="${c}"/><text x="104" y="${y + 22}" text-anchor="end" style="font:12px Inter;fill:var(--ink)">${l}</text><text x="${116 + Math.max(2, w)}" y="${y + 22}" style="font:600 12px Inter;fill:var(--ink)">`;
      const sc = 190 / 128;
      b.querySelector('svg').innerHTML = bar(20, 128 * sc, 'var(--k-svc)', 'raw') + '128 bits</text>' + bar(80, tb / 1000 * sc, 'var(--k-db)', 'timestamps') + (tb / 1000).toFixed(1) + ' bits</text>' + bar(140, vb / 1000 * sc, 'var(--k-cache)', 'values') + (vb / 1000).toFixed(1) + ' bits</text>';
      $('k-raw').textContent = SD.bytes(raw); $('k-c').textContent = SD.bytes(comp); $('k-r').textContent = (raw / comp).toFixed(1) + '×';
      $('o-j').textContent = ': ' + $('j').value + '% of points'; $('o-v').textContent = ': ' + $('v').value + '% of points';
    }
    b.addEventListener('input', draw); draw();
  });
}
