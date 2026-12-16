/* Visuals for Module 2: Databases and data modelling. */
{
  /* ---------- SQL vs NoSQL ---------- */
  SD.register('db-picker', box => {
    const fig = SD.frame(box, 'Which database fits?', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const Q = [
      ['tx', 'Do you need multi-row transactions (money, inventory, bookings)?'],
      ['join', 'Do queries join several entities or filter on many different columns?'],
      ['key', 'Is almost every read by one known key (or key plus a sort range)?'],
      ['writes', 'More than about 50,000 writes per second, or hundreds of TB?'],
      ['shape', 'Does each record vary a lot in shape, read and written as one document?'],
      ['graph', 'Are the main queries about relationships several hops deep (friends of friends)?'],
      ['ts', 'Is the data mostly timestamped measurements, queried by time range?'],
      ['text', 'Do users search free text with relevance ranking?']
    ];
    b.innerHTML = `<div style="display:grid;gap:8px">${Q.map(([id, q]) => `<label class="chk"><input type="checkbox" id="${id}">${q}</label>`).join('')}</div><div class="kpis"><div class="kpi hot" style="grid-column:1/-1"><b id="pick"></b><span id="why"></span></div></div>`;
    const $ = id => b.querySelector('#' + id);
    function pick() {
      const v = Object.fromEntries(Q.map(([id]) => [id, $(id).checked]));
      let p, w;
      if (v.text) { p = 'Search engine (Elasticsearch, OpenSearch) beside your main store'; w = 'Inverted indexes rank text by relevance. Keep the source of truth elsewhere and feed the index from change events.'; }
      else if (v.graph) { p = 'Graph database (Neo4j), or adjacency lists in a KV store at very large scale'; w = 'Multi-hop traversals are slow as SQL joins. Very large social graphs often use a sharded KV store with cached adjacency lists instead.'; }
      else if (v.ts) { p = 'Time-series store (TimescaleDB, InfluxDB, Prometheus for metrics)'; w = 'Append-only data partitioned by time, compressed by column, with downsampling and retention built in.'; }
      else if (v.writes && v.key) { p = 'Wide-column or key-value store (Cassandra, DynamoDB, ScyllaDB)'; w = 'Partitioned by key from the start, write-optimised (LSM trees), scales out linearly. Design tables around your queries.'; }
      else if (v.tx && v.writes) { p = 'Distributed SQL (Spanner, CockroachDB, YugabyteDB) or sharded Postgres/MySQL'; w = 'You need both ACID transactions and horizontal scale. Expect higher write latency from consensus.'; }
      else if (v.shape && !v.tx && !v.join) { p = 'Document store (MongoDB, DynamoDB documents)'; w = 'Each record is read and written whole, and its shape varies. Embed what is read together.'; }
      else if (v.key && !v.tx && !v.join) { p = 'Key-value store (Redis for hot data, DynamoDB for durable)'; w = 'Simple get/put by key is the cheapest, fastest access pattern at any scale.'; }
      else { p = 'Relational database (PostgreSQL or MySQL)'; w = 'The default. Transactions, joins, constraints and flexible queries, and one primary goes a long way. Add replicas and caching before anything exotic.'; }
      $('pick').textContent = p; $('why').textContent = w;
    }
    b.addEventListener('change', pick); pick();
  });

  SD.register('join-vs-embed', box => SD.stepper(box, {
    title: 'Loading an order page: normalised vs embedded', h: 320,
    nodes: [
      { id: 'a', label: 'Order service', kind: 'svc', x: 110, y: 160, w: 140 },
      { id: 'o', label: 'orders', kind: 'db', x: 420, y: 60, w: 130, h: 56 },
      { id: 'u', label: 'users', kind: 'db', x: 420, y: 160, w: 130, h: 56 },
      { id: 'p', label: 'products', kind: 'db', x: 420, y: 260, w: 130, h: 56 },
      { id: 'd', label: 'order document', sub: 'all in one', kind: 'cache', x: 700, y: 160, w: 160, h: 60 }
    ],
    edges: [['a', 'o'], ['a', 'u'], ['a', 'p'], ['a', 'd']],
    scenarios: [
      { name: 'Relational (join)', intro: 'Each fact is stored once. A read joins the pieces.', steps: [
        { from: 'a', to: 'o', msg: 'orders WHERE id=9', text: 'The query starts from the order row, found through the primary key index.' },
        { from: 'a', to: 'u', msg: 'JOIN users', text: 'It joins the customer by user_id, another index lookup.' },
        { from: 'a', to: 'p', msg: 'JOIN products', text: 'And the products in the order, one lookup per line item.' },
        { at: 'a', msg: '1 query, 3 tables', state: { a: '≈ 3–6 index lookups' }, text: 'One SQL query, several index lookups, all on one machine. Fast while the data lives together; painful once tables are sharded on different keys.' }
      ] },
      { name: 'Document (embedded)', intro: 'Everything the page needs is stored together in one document.', steps: [
        { from: 'a', to: 'd', msg: 'GET order 9', text: 'One read by key returns the order with the customer name, address and product snapshots inside it.' },
        { from: 'd', to: 'a', msg: '{order, user, items}', res: true, state: { a: '1 lookup' }, hot: ['a'], text: 'One lookup, easy to shard by order ID. Copying the product name and price into the order is correct here: the order must keep the price paid.' }
      ] },
      { name: 'Embedded, then a rename', intro: 'Duplicated data costs you on writes.', steps: [
        { at: 'a', msg: 'user renames themself', text: 'A customer changes their display name.' },
        { from: 'a', to: 'd', msg: 'update 1,200 orders', bad: true, state: { d: '1,200 documents to fix' }, hot: ['d'], text: 'Every order that embedded the name must be updated, or old orders show the old name. Decide per field: snapshot (keep the old value on purpose) or reference (look it up).' }
      ] }
    ]
  }));

  /* ---------- Indexing: B+ tree ---------- */
  const T = [
    { id: 'r', label: '[ 40 | 80 ]', sub: 'root', kind: 'svc', x: 410, y: 50, w: 150, h: 46 },
    { id: 'i1', label: '[ 15 | 30 ]', kind: 'svc', x: 150, y: 150, w: 130, h: 44 },
    { id: 'i2', label: '[ 55 | 70 ]', kind: 'svc', x: 410, y: 150, w: 130, h: 44 },
    { id: 'i3', label: '[ 90 | 120 ]', kind: 'svc', x: 670, y: 150, w: 130, h: 44 },
    { id: 'l1', label: '30 31 35', kind: 'cache', x: 230, y: 260, w: 110, h: 42 },
    { id: 'l2', label: '40 47 52', kind: 'cache', x: 350, y: 260, w: 110, h: 42 },
    { id: 'l3', label: '55 61 66', kind: 'cache', x: 470, y: 260, w: 110, h: 42 },
    { id: 'l4', label: '70 72 77', kind: 'cache', x: 590, y: 260, w: 110, h: 42 },
    { id: 'h', label: 'Table rows (heap)', kind: 'db', x: 410, y: 345, w: 200, h: 40 }
  ];
  SD.register('btree-lookup', box => SD.stepper(box, {
    title: 'Finding rows with a B+ tree index on age', h: 380, nodes: T,
    edges: [['r', 'i1'], ['r', 'i2'], ['r', 'i3'], ['i1', 'l1'], ['i2', 'l2'], ['i2', 'l3'], ['i2', 'l4'], ['l1', 'l2'], ['l2', 'l3'], ['l3', 'l4']],
    scenarios: [
      { name: 'Point lookup', intro: 'WHERE age = 61. Each node is one disk page; the tree is only a few levels deep.', steps: [
        { at: 'r', msg: '61 is between 40 and 80', text: 'Read the root page. 61 lies between the separator keys 40 and 80, so follow the middle pointer.' },
        { from: 'r', to: 'i2', msg: 'go middle', text: 'Read the internal page.' },
        { at: 'i2', msg: '55 ≤ 61 < 70', text: '61 is between 55 and 70.' },
        { from: 'i2', to: 'l3', msg: 'go to leaf', text: 'Read the leaf page holding keys 55 to 66.' },
        { from: 'l3', to: 'h', msg: 'row pointer for 61', state: { h: '1 row fetched' }, hot: ['h'], text: 'The leaf entry points to the row. Four page reads in total. With a fan-out of a few hundred keys per page, a 4-level tree covers billions of rows.' }
      ] },
      { name: 'Range scan', intro: 'WHERE age BETWEEN 50 AND 75. Leaves are linked, so a range is one descent plus a walk sideways.', steps: [
        { from: 'r', to: 'i2', msg: 'find 50', text: 'Descend to the first key ≥ 50, as in a point lookup.' },
        { from: 'i2', to: 'l2', msg: 'leaf 40–52', text: 'Start in the leaf containing 52.' },
        { from: 'l2', to: 'l3', msg: 'next leaf →', text: 'Walk right along the linked leaves: 55, 61, 66.' },
        { from: 'l3', to: 'l4', msg: 'next leaf →', text: 'Then 70, 72. Stop at 77, which is past 75.' },
        { from: 'l4', to: 'h', msg: '6 row pointers', state: { h: '6 rows fetched' }, text: 'Fetch the 6 matching rows. Cost grows with the number of results, not the table size. Ordered indexes are why ORDER BY and range queries are cheap.' }
      ] },
      { name: 'No usable index', intro: 'WHERE lower(email) = …, with the index on email only. The function hides the column, so the index cannot be used.', steps: [
        { at: 'h', msg: 'full table scan', bad: true, state: { h: 'read all 50M rows' }, hot: ['h'], text: 'The database reads every row, computes lower(email), and compares. On 50 million rows that is seconds, not milliseconds. Fix: an expression index on lower(email), or store a normalised copy.' }
      ] }
    ]
  }));

  SD.register('index-checker', box => {
    const fig = SD.frame(box, 'Can this composite index serve the query?', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const cols = ['user_id', 'status', 'created_at'];
    b.innerHTML = `<p class="note" style="margin-top:0">Table <code>orders</code>. Index on <code>(user_id, status, created_at)</code>. Choose how the query uses each column.</p>
      <div class="vgrid">${cols.map(c => `<label>${c}<select id="${c}"><option value="none">not used</option><option value="eq">= value</option><option value="range">range (&lt;, &gt;, BETWEEN)</option>${c === 'created_at' ? '<option value="order">ORDER BY only</option>' : ''}</select></label>`).join('')}</div>
      <div class="work" id="sql"></div><div class="kpis"><div class="kpi hot" style="grid-column:1/-1"><b id="v"></b><span id="w"></span></div></div>`;
    const $ = id => b.querySelector('#' + id);
    $('user_id').value = 'eq'; $('created_at').value = 'order';
    function check() {
      const u = cols.map(c => $(c).value);
      const where = cols.map((c, k) => u[k] === 'eq' ? `${c} = ?` : u[k] === 'range' ? `${c} > ?` : null).filter(Boolean);
      $('sql').textContent = `SELECT * FROM orders${where.length ? '\nWHERE ' + where.join(' AND ') : ''}${u[2] === 'order' ? '\nORDER BY created_at DESC' : ''}\nLIMIT 20`;
      let used = 0, sortOk = false, note = '';
      for (let k = 0; k < 3; k++) {
        if (u[k] === 'eq') { used++; continue; }
        if (u[k] === 'range') { used++; note = `The range on ${cols[k]} stops the index from narrowing by any column after it.`; break; }
        if (u[k] === 'order' && k === 2) { sortOk = true; break; }
        break;
      }
      if (u[2] === 'order' && !sortOk && used >= 2 && u[0] === 'eq' && u[1] === 'eq') sortOk = true;
      if (u[2] === 'order' && u[0] === 'eq' && u[1] === 'none') { note = 'status is skipped, so rows for this user come out sorted by status first: the database must sort them itself.'; }
      if (!used) { $('v').textContent = 'Index not usable: full scan'; $('w').textContent = 'The leftmost column, user_id, is not constrained. An index on (a, b, c) is sorted by a first, so without a it is like a phone book searched by first name.'; return; }
      $('v').textContent = `Index used on ${used} of 3 column${used > 1 ? 's' : ''}${u[2] === 'order' ? (sortOk ? ', and rows come out already sorted' : ', but an extra sort is needed') : ''}`;
      $('w').textContent = note || (used === 3 ? 'Best case: an exact seek, then read in order.' : 'The index narrows to one contiguous slice of entries. This is the leftmost-prefix rule.');
    }
    b.addEventListener('change', check); check();
  });

  /* ---------- Storage engines ---------- */
  SD.register('lsm-paths', box => SD.stepper(box, {
    title: 'An LSM tree: writes, flushes, reads and compaction', h: 360,
    nodes: [
      { id: 'c', label: 'Client', kind: 'client', x: 80, y: 80, w: 110 },
      { id: 'm', label: 'Memtable', sub: 'sorted, in memory', kind: 'cache', x: 320, y: 80, w: 160, badge: 'above' },
      { id: 'w', label: 'WAL', sub: 'append-only log', kind: 'queue', x: 320, y: 230, w: 140 },
      { id: 's1', label: 'SSTable L0', sub: 'newest', kind: 'db', x: 590, y: 60, w: 150, h: 54 },
      { id: 's2', label: 'SSTable L1', sub: 'older, merged', kind: 'db', x: 590, y: 170, w: 150, h: 54 },
      { id: 's3', label: 'SSTable L2', sub: 'oldest, largest', kind: 'db', x: 590, y: 285, w: 150, h: 54 }
    ],
    edges: [['c', 'm'], ['c', 'w'], ['m', 's1'], ['s1', 's2'], ['s2', 's3'], ['m', 's2'], ['m', 's3']],
    scenarios: [
      { name: 'Write', intro: 'Writes never modify files in place. They append to a log and update a sorted in-memory table.', steps: [
        { from: 'c', to: 'w', msg: 'append put(k42, v)', text: 'The write is appended to the write-ahead log on disk, a sequential write, so it survives a crash.' },
        { from: 'c', to: 'm', msg: 'insert k42', state: { m: 'k17 k42 k99 …' }, text: 'It is inserted into the memtable, a sorted structure in memory (often a skip list). The write is now acknowledged.' },
        { at: 'm', msg: 'memtable full (64 MB)', hot: ['m'], text: 'When the memtable reaches its size limit, it is frozen and a new one takes writes.' },
        { from: 'm', to: 's1', msg: 'flush, sorted', state: { m: '(empty)', s1: 'new file + Bloom filter' }, text: 'The frozen memtable is written out as an immutable sorted file (SSTable) in one sequential write, with an index and a Bloom filter. The matching WAL segment can then be deleted.' }
      ] },
      { name: 'Read', intro: 'A read checks the newest data first and stops at the first match.', steps: [
        { from: 'c', to: 'm', msg: 'get k7', text: 'Check the memtable first. Not there.' },
        { from: 'm', to: 's1', msg: 'Bloom: no', state: { s1: 'skipped by Bloom filter' }, text: 'Check L0\'s Bloom filter: "definitely not here", so the file is skipped without a disk read.' },
        { from: 'm', to: 's2', msg: 'Bloom: maybe', state: { s2: 'index → 1 block read' }, hot: ['s2'], text: 'L1\'s filter says "maybe". Its sparse index points to one block, which is read and contains k7.' },
        { at: 's2', msg: 'found k7', text: 'Done. Worst case, a read checks several files, which is why LSM reads cost more than B-tree reads and why Bloom filters and compaction matter.' }
      ] },
      { name: 'Compaction', intro: 'Background merges keep the number of files small and drop old versions and deletes.', steps: [
        { from: 's1', to: 's2', msg: 'merge-sort', state: { s1: '(merged away)', s2: 'k42=v2 kept, k42=v1 dropped' }, text: 'L0 files are merge-sorted into L1. For duplicate keys only the newest version is kept. Deletes are markers (tombstones) that remove older values here.' },
        { from: 's2', to: 's3', msg: 'merge-sort', state: { s3: 'fewer, larger files' }, hot: ['s3'], text: 'Over time levels merge further down. Compaction rewrites data many times (write amplification) and uses disk bandwidth, but keeps reads fast and space bounded.' }
      ] }
    ]
  }));

  /* ---------- Isolation ---------- */
  const tx = [
    { id: 'a', label: 'Transaction A', kind: 'client', x: 110, y: 80, w: 150, badge: 'above' },
    { id: 'b', label: 'Transaction B', kind: 'client', x: 110, y: 260, w: 150 },
    { id: 'd', label: 'Database', kind: 'db', x: 600, y: 170, w: 170, h: 62 }
  ];
  SD.register('isolation-anomalies', box => SD.stepper(box, {
    title: 'Concurrency anomalies, step by step', h: 330, nodes: tx, edges: [['a', 'd'], ['b', 'd']],
    scenarios: [
      { name: 'Lost update', intro: 'Two transactions read, modify and write the same counter. One update vanishes.', state: { d: 'stock = 10' }, steps: [
        { from: 'a', to: 'd', msg: 'read stock → 10', state: { a: 'sees 10' }, text: 'A reads stock = 10.' },
        { from: 'b', to: 'd', msg: 'read stock → 10', state: { b: 'sees 10' }, text: 'B also reads 10.' },
        { from: 'a', to: 'd', msg: 'write 9', state: { d: 'stock = 9' }, text: 'A sells one and writes 9.' },
        { from: 'b', to: 'd', msg: 'write 9', bad: true, state: { d: 'stock = 9 (should be 8)' }, hot: ['d'], text: 'B also writes 9. Two items sold, stock dropped by one. Fix: UPDATE stock = stock - 1 (atomic), SELECT … FOR UPDATE, or a version check (optimistic locking).' }
      ] },
      { name: 'MVCC snapshot', intro: 'Writers create new versions; readers keep seeing the snapshot from when they started. Readers never block writers.', state: { d: 'balance: v1 = 100' }, steps: [
        { from: 'a', to: 'd', msg: 'BEGIN (snapshot t=1)', state: { a: 'snapshot t=1' }, text: 'A starts and gets a snapshot.' },
        { from: 'b', to: 'd', msg: 'UPDATE balance = 50', state: { d: 'v1 = 100 (t=1)\nv2 = 50 (t=2)' }, text: 'B writes a new version instead of overwriting. The old version stays for transactions that still need it.' },
        { from: 'b', to: 'd', msg: 'COMMIT', text: 'B commits.' },
        { from: 'a', to: 'd', msg: 'read balance → 100', res: true, state: { a: 'still sees 100' }, hot: ['a'], text: 'A still reads 100, consistent with its snapshot, without waiting for B. Old versions are cleaned up later (vacuum in Postgres, purge in MySQL).' }
      ] },
      { name: 'Write skew', intro: 'At least one doctor must be on call. Each checks, sees two, and goes off call.', state: { d: 'on call: Ana, Raj' }, steps: [
        { from: 'a', to: 'd', msg: 'count on call → 2', state: { a: 'Ana: 2 on call, ok' }, text: 'Ana\'s transaction counts doctors on call: 2. Safe to leave.' },
        { from: 'b', to: 'd', msg: 'count on call → 2', state: { b: 'Raj: 2 on call, ok' }, text: 'Raj\'s transaction, at the same time, also sees 2.' },
        { from: 'a', to: 'd', msg: 'set Ana off', state: { d: 'on call: Raj' }, text: 'Ana goes off call. They updated different rows, so snapshot isolation sees no conflict.' },
        { from: 'b', to: 'd', msg: 'set Raj off', bad: true, state: { d: 'on call: nobody!' }, hot: ['d'], text: 'Raj goes off call too. Both commit, and nobody is on call. Fix: SERIALIZABLE isolation, or lock the rows read (SELECT … FOR UPDATE), or a constraint the database can check.' }
      ] }
    ]
  }));

  /* ---------- Schema evolution ---------- */
  SD.register('schema-rollout', box => SD.stepper(box, {
    title: 'Adding a field during a rolling deploy', h: 320,
    nodes: [
      { id: 'n', label: 'Service v2', sub: 'writes new field', kind: 'svc', x: 110, y: 80, w: 150 },
      { id: 'o', label: 'Service v1', sub: 'old code', kind: 'svc', x: 110, y: 250, w: 150 },
      { id: 'k', label: 'Kafka topic', sub: 'or DB rows', kind: 'queue', x: 420, y: 165, w: 150, badge: 'above' },
      { id: 'c', label: 'Consumer v1', sub: 'old code', kind: 'client', x: 710, y: 165, w: 150 }
    ],
    edges: [['n', 'k'], ['o', 'k'], ['k', 'c']],
    scenarios: [
      { name: 'Compatible change', intro: 'Add an optional field with a default. Old and new code can read each other\'s data.', steps: [
        { from: 'n', to: 'k', msg: '{id, email, phone}', state: { k: 'mixed v1 and v2 records' }, text: 'New code writes a record with the new optional field phone.' },
        { from: 'k', to: 'c', msg: 'v2 record', text: 'An old consumer reads it. It ignores the unknown field (forward compatibility).' },
        { from: 'o', to: 'k', msg: '{id, email}', text: 'Old code, still running on half the servers, writes records without phone.' },
        { at: 'n', msg: 'reads v1 record → phone = null', state: { n: 'default applied' }, text: 'New code reading an old record fills in the default (backward compatibility). The rollout and a rollback are both safe.' }
      ] },
      { name: 'Breaking change', intro: 'Rename email to email_address in one step.', steps: [
        { from: 'n', to: 'k', msg: '{id, email_address}', bad: true, text: 'New code writes the renamed field.' },
        { from: 'k', to: 'c', msg: 'no "email"!', bad: true, state: { c: 'crash or empty email' }, hot: ['c'], text: 'Old consumers look for email and find nothing. Safe path instead: add the new field, write both, migrate readers, backfill, then stop writing the old field, across several deploys.' }
      ] }
    ]
  }));

  /* ---------- OLTP vs OLAP: row vs column ---------- */
  SD.register('row-vs-column', box => {
    const fig = SD.frame(box, 'Row store vs column store: bytes read for one query', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const C = [['order_id', 8], ['user_id', 8], ['country', 2], ['product', 40], ['amount', 8], ['status', 10], ['address', 120], ['created_at', 8]];
    b.innerHTML = `<div class="vgrid"><label>Query<select id="q"><option value="agg">SELECT country, SUM(amount) … GROUP BY country</option><option value="row">SELECT * FROM orders WHERE order_id = 42</option></select></label><label>Rows in table<select id="n"><option value="1e6">1 million</option><option value="1e9" selected>1 billion</option></select></label></div>
      <div class="cols2"><div><h4 style="margin:.5em 0">Row store (OLTP)</h4><div class="bits" id="rs" style="grid-template-columns:repeat(8,minmax(0,1fr))"></div><div class="kpi"><b id="rb"></b><span>read from disk</span></div></div>
      <div><h4 style="margin:.5em 0">Column store (OLAP)</h4><div class="bits" id="cs" style="grid-template-columns:repeat(8,minmax(0,1fr))"></div><div class="kpi hot"><b id="cb"></b><span>read from disk, before compression</span></div></div></div>
      <p class="note" id="nt"></p>`;
    const $ = id => b.querySelector('#' + id);
    function draw() {
      const agg = $('q').value === 'agg', N = +$('n').value, need = agg ? ['country', 'amount'] : C.map(c => c[0]);
      const rowW = C.reduce((a, c) => a + c[1], 0);
      const cells = (col) => [0, 1, 2, 3].map(r => C.map(([c]) => `<div class="${(agg ? need.includes(c) : r === 1) ? 'set' : ''}${col && agg && need.includes(c) ? ' probe' : ''}" title="${c}">${c.slice(0, 3)}</div>`).join('')).join('');
      $('rs').innerHTML = [0, 1, 2, 3].map(r => C.map(([c]) => `<div class="${agg || r === 1 ? 'set' : ''}" title="${c}">${c.slice(0, 3)}</div>`).join('')).join('');
      $('cs').innerHTML = cells(true);
      const rowBytes = agg ? N * rowW : 3 * 8192, colBytes = agg ? N * (2 + 8) : C.length * 8192 * 3;
      $('rb').textContent = SD.bytes(rowBytes); $('cb').textContent = SD.bytes(colBytes);
      $('nt').textContent = agg
        ? `The aggregate needs 2 of 8 columns. The row store must read whole rows (${rowW} bytes each); the column store reads only country and amount (10 bytes a row), and those compress well because similar values sit together, often 5 to 10 times more.`
        : 'Fetching one whole order by key: the row store reads one page via the index; the column store must touch every column file to rebuild the row. Row stores win for transactions.';
    }
    b.addEventListener('change', draw); draw();
  });
}
