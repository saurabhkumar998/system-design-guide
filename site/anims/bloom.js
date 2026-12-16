/* Visuals for the Bloom filter page. */
{
  const M = 32, K = 3;
  // FNV-1a with a seed, then mixed, so each of the k hash functions differs.
  function h(str, seed) {
    let x = 2166136261 ^ seed;
    for (let i = 0; i < str.length; i++) { x ^= str.charCodeAt(i); x = Math.imul(x, 16777619); }
    x ^= x >>> 15; x = Math.imul(x, 2246822507); x ^= x >>> 13;
    return (x >>> 0) % M;
  }
  const positions = w => [0, 1, 2].map(k => h(w.toLowerCase(), k * 0x9e3779b1));

  SD.register('bloom-play', box => {
    const fig = SD.frame(box, `Bloom filter playground: ${M} bits, ${K} hash functions`, 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="inrow"><input id="w" value="apple" aria-label="Word" maxlength="24"><button class="vbtn primary" id="add">Insert</button><button class="vbtn" id="chk">Check</button></div>
      <div class="inrow" style="margin-top:8px"><button class="vbtn" id="demo">Play demo</button><button class="vbtn danger" id="fp">Find a false positive</button><button class="vbtn" id="clr">Clear</button></div>
      <div class="bits" role="img" aria-label="Bit array"></div>
      <div class="kpis"><div class="kpi"><b id="k-n">0</b><span>items inserted</span></div><div class="kpi"><b id="k-f">0%</b><span>bits set to 1</span></div><div class="kpi hot"><b id="k-p">0%</b><span>chance the next unknown word is a false positive</span></div></div>
      <ul class="log" aria-live="polite"></ul>`;
    const $ = s => b.querySelector(s);
    const bits = new Array(M).fill(0), added = new Set();
    let timers = [];
    const grid = $('.bits');
    grid.innerHTML = bits.map((_, i) => `<div>${i}</div>`).join('');
    function paint(probe = []) {
      [...grid.children].forEach((d, i) => { d.classList.toggle('set', !!bits[i]); d.classList.toggle('probe', probe.includes(i)); });
      const ones = bits.reduce((a, x) => a + x, 0);
      $('#k-n').textContent = added.size;
      $('#k-f').textContent = Math.round(ones / M * 100) + '%';
      $('#k-p').textContent = ((ones / M) ** K * 100).toFixed(1) + '%';
    }
    function log(html, cls) {
      const li = document.createElement('li'); li.innerHTML = html; if (cls) li.className = cls;
      $('.log').prepend(li); while ($('.log').children.length > 6) $('.log').lastChild.remove();
    }
    function insert(w) {
      w = w.trim(); if (!w) return;
      const p = positions(w); p.forEach(i => bits[i] = 1); added.add(w.toLowerCase());
      paint(p); log(`Inserted <b>${SD.esc(w)}</b>: h1, h2, h3 = ${p.join(', ')}. Those bits are now 1.`);
    }
    function check(w) {
      w = w.trim(); if (!w) return;
      const p = positions(w), all = p.every(i => bits[i]);
      paint(p);
      if (!all) log(`Checked <b>${SD.esc(w)}</b>: bit ${p.find(i => !bits[i])} is 0, so it is <b>definitely not</b> in the set. No database read needed.`);
      else if (added.has(w.toLowerCase())) log(`Checked <b>${SD.esc(w)}</b>: bits ${p.join(', ')} are all 1. <b>Probably present</b>, and it really is.`);
      else log(`Checked <b>${SD.esc(w)}</b>: bits ${p.join(', ')} are all 1, but it was never inserted. This is a <b>false positive</b>: other words set those bits.`, 'fp');
    }
    const stopDemo = () => { timers.forEach(clearTimeout); timers = []; };
    $('#add').onclick = () => { stopDemo(); insert($('#w').value); };
    $('#chk').onclick = () => { stopDemo(); check($('#w').value); };
    $('#w').addEventListener('keydown', e => { if (e.key === 'Enter') { e.preventDefault(); $('#chk').click(); } });
    $('#clr').onclick = () => { stopDemo(); bits.fill(0); added.clear(); $('.log').innerHTML = ''; paint(); };
    $('#demo').onclick = () => {
      $('#clr').click();
      const seq = [['i', 'apple'], ['i', 'banana'], ['i', 'cherry'], ['i', 'grape'], ['i', 'mango'], ['c', 'banana'], ['c', 'lemon']];
      seq.forEach(([t, w], k) => timers.push(setTimeout(() => { $('#w').value = w; t === 'i' ? insert(w) : check(w); }, k * 1300)));
      timers.push(setTimeout(() => $('#fp').click(), seq.length * 1300));
    };
    $('#fp').onclick = () => {
      if (!added.size) ['apple', 'banana', 'cherry', 'grape', 'mango', 'peach'].forEach(insert);
      const pool = ['kiwi', 'lime', 'plum', 'fig', 'pear', 'date', 'melon', 'papaya', 'guava', 'olive', 'lychee', 'quince', 'apricot', 'durian', 'coconut', 'orange', 'lemon', 'berry', 'nectar', 'pomelo', 'yuzu', 'sloe', 'medlar', 'jujube', 'feijoa', 'loquat', 'salak', 'rambutan', 'longan', 'mangosteen', 'kumquat', 'tamarind'];
      const w = pool.find(x => !added.has(x) && positions(x).every(i => bits[i]));
      if (w) { $('#w').value = w; check(w); }
      else { const more = pool.find(x => !added.has(x)); insert(more); log('No false positive yet, so one more word was inserted. Press again.'); }
    };
    paint();
  });

  SD.register('bloom-calc', box => {
    const fig = SD.frame(box, 'Bloom filter sizing calculator', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label>Items to store (n)<input id="n" type="number" min="1" value="1000000000"></label><label>Target false positive rate<select id="p"><option value="0.1">10%</option><option value="0.01" selected>1%</option><option value="0.001">0.1%</option><option value="0.0001">0.01%</option></select></label></div>
      <div class="kpis"><div class="kpi"><b id="bpe"></b><span>bits per item</span></div><div class="kpi hot"><b id="mem"></b><span>total memory</span></div><div class="kpi"><b id="k"></b><span>hash functions (k)</span></div><div class="kpi"><b id="raw"></b><span>storing the raw 16-byte IDs instead</span></div></div>
      <div class="work" id="work"></div>`;
    const $ = s => b.querySelector(s);
    function calc() {
      const n = Math.max(1, +$('#n').value || 1), p = +$('#p').value, L2 = Math.LN2 ** 2;
      const m = Math.ceil(-n * Math.log(p) / L2), k = Math.max(1, Math.round(m / n * Math.LN2));
      $('#bpe').textContent = (m / n).toFixed(1);
      $('#mem').textContent = SD.bytes(m / 8);
      $('#k').textContent = k;
      $('#raw').textContent = SD.bytes(n * 16);
      $('#work').textContent = `m = n × ln(1/p) / (ln 2)²\n  = ${SD.fmt(n)} × ${Math.log(1 / p).toFixed(2)} / 0.48\n  ≈ ${SD.fmt(m)} bits ≈ ${SD.bytes(m / 8)}\nk = (m / n) × ln 2 ≈ ${(m / n * Math.LN2).toFixed(2)} → ${k}`;
    }
    b.addEventListener('input', calc); calc();
  });
}
