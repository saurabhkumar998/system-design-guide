/* Visuals for more problems: shopping cart, reviews and ratings, price comparison, coupon engine. */
{
  /* ================= Shopping cart ================= */
  SD.register('cart-merge', box => {
    const fig = SD.frame(box, 'Two devices, one cart', 'Step-through');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid"><label><span>How the cart is saved</span><select id="m"><option value="lww">Whole cart, last write wins</option><option value="ops">Per-item changes (add, set quantity, remove)</option></select></label></div>
      <div class="inrow"><button class="vbtn primary" id="next">Next step</button><button class="vbtn" id="reset">Reset</button></div>
      <div class="cols2"><div class="stage" style="padding:12px;align-content:start"><b>Phone</b><ul id="pa" style="margin:6px 0 0;padding-left:18px"></ul></div>
      <div class="stage" style="padding:12px;align-content:start"><b>Laptop</b><ul id="pb" style="margin:6px 0 0;padding-left:18px"></ul></div></div>
      <div class="stage" style="padding:12px;margin-top:10px"><b>Server cart</b><ul id="sv" style="margin:6px 0 0;padding-left:18px"></ul></div>
      <p class="note" id="msg"></p>`;
    const $ = id => b.querySelector('#' + id); let step = 0;
    const li = c => Object.keys(c).length ? Object.entries(c).map(([k, v]) => `<li>${k} × ${v}</li>`).join('') : '<li style="color:var(--mute)">empty</li>';
    function render() {
      const ops = $('m').value === 'ops'; let A = { Shoes: 1 }, B = { Shoes: 1 }, S = { Shoes: 1 }, msg = 'Both devices loaded the same cart: one pair of shoes.';
      if (step >= 1) { A = { Shoes: 1, Socks: 2 }; B = { Shoes: 1, Bag: 1 }; msg = 'Offline on the train, the phone adds socks. At the same time the laptop adds a bag.'; }
      if (step >= 2) { S = ops ? { Shoes: 1, Socks: 2 } : { Shoes: 1, Socks: 2 }; msg = ops ? 'The phone sends "add Socks × 2". The server applies the change.' : 'The phone saves its whole cart.'; }
      if (step >= 3) {
        S = ops ? { Shoes: 1, Socks: 2, Bag: 1 } : { Shoes: 1, Bag: 1 }; A = B = S;
        msg = ops ? 'The laptop sends "add Bag × 1". Changes to different items merge, so nothing is lost; quantity edits to the same item use the latest change.' : 'The laptop saves its whole cart and overwrites the phone\'s version: the socks silently disappear.';
      }
      $('pa').innerHTML = li(A); $('pb').innerHTML = li(B); $('sv').innerHTML = li(S); $('msg').textContent = msg;
      $('sv').style.color = step >= 3 ? (ops ? 'var(--k-cache)' : 'var(--red)') : '';
    }
    $('next').addEventListener('click', () => { step = Math.min(3, step + 1); render(); });
    $('reset').addEventListener('click', () => { step = 0; render(); });
    b.addEventListener('input', () => { step = 0; render(); }); render();
  });

  SD.register('cart-flow', box => SD.stepper(box, {
    title: 'From add-to-cart to an order', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Shopper', kind: 'client', x: 80, y: 190, w: 110 },
      { id: 'cart', label: 'Cart service', kind: 'svc', x: 290, y: 190, w: 150, badge: 'above' },
      { id: 'kv', label: 'Cart store', sub: 'by cart id, TTL', kind: 'cache', x: 520, y: 70, w: 160 },
      { id: 'pr', label: 'Price + stock', kind: 'svc', x: 520, y: 190, w: 140 },
      { id: 'co', label: 'Checkout', sub: 'order + payment', kind: 'svc', x: 520, y: 310, w: 160, badge: 'below' },
      { id: 'ord', label: 'Orders DB', kind: 'db', x: 780, y: 310, w: 130 }
    ],
    edges: [['u', 'cart'], ['cart', 'kv'], ['cart', 'pr'], ['cart', 'co'], ['co', 'ord'], ['co', 'pr']],
    scenarios: [
      { name: 'Shop and check out', intro: 'The cart is a list of intentions; prices are looked up, not stored.', steps: [
        { from: 'u', to: 'cart', msg: 'add SKU 77 × 1 (guest cart id from cookie)', text: 'Guests get a cart id; it merges into the account cart on login.' },
        { from: 'cart', to: 'kv', msg: 'HSET cart:c9 sku77 1', text: 'A key-value store with a long TTL holds item ids and quantities.' },
        { from: 'u', to: 'cart', msg: 'view cart', text: 'Every view shows current prices and availability.' },
        { from: 'cart', to: 'pr', msg: 'prices, promotions, stock for 3 SKUs', text: 'If a price changed since adding, the cart shows the change; out-of-stock items are flagged.' },
        { from: 'u', to: 'co', msg: 'checkout (idempotency key)', text: 'Checkout snapshots prices, reserves stock and creates the order.' },
        { from: 'co', to: 'pr', msg: 'reserve stock 15 min', text: 'Reservations expire if payment does not complete.' },
        { from: 'co', to: 'ord', msg: 'order with frozen prices; clear cart', res: true, text: 'The order is the source of truth from here; the cart is emptied after payment succeeds.' }
      ] }
    ]
  }));

  /* ================= Reviews and ratings ================= */
  SD.register('rv-agg', box => {
    const fig = SD.frame(box, 'Ranking products by rating', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Prior strength (pretend reviews at the site average)<output id="o-c"></output></span><input type="range" id="c" min="0" max="50" value="10"></label>
      <label><span>Suspicious review burst</span><select id="f"><option value="0">Counted</option><option value="1">Held for review</option></select></label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Product</th><th>Reviews</th><th>Plain average</th><th>Shown score</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">A product with one 5-star review should not outrank one with 2,000 reviews at 4.6. A Bayesian average blends the product's ratings with the site average (4.1 here), weighted by how many real reviews it has. Product D got 40 five-star reviews in one hour from new accounts.</p>`;
    const $ = id => b.querySelector('#' + id), M = 4.1;
    const P = [{ n: 'A: Kettle', k: 2000, avg: 4.6 }, { n: 'B: Toaster', k: 1, avg: 5 }, { n: 'C: Blender', k: 60, avg: 4.4 }, { n: 'D: Mixer', k: 50, avg: 4.9, burst: 40, base: 3.6 }];
    function render() {
      const C = +$('c').value, hold = +$('f').value;
      const rows = P.map(p => { let k = p.k, avg = p.avg; if (p.burst && hold) { k = p.k - p.burst; avg = p.base; } return { ...p, k, avg, score: (C * M + k * avg) / (C + k) }; }).sort((x, y) => y.score - x.score);
      $('tb').innerHTML = rows.map((r, i) => `<tr><td>${i + 1}. ${r.n}</td><td>${r.k}</td><td>${r.avg.toFixed(2)}</td><td><b>${r.score.toFixed(2)}</b></td></tr>`).join('');
      $('o-c').textContent = ': ' + C;
    }
    b.addEventListener('input', render); render();
  });

  SD.register('rv-flow', box => SD.stepper(box, {
    title: 'A review from submission to the product page', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Buyer', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'api', label: 'Review service', kind: 'svc', x: 280, y: 190, w: 150, badge: 'above' },
      { id: 'ord', label: 'Orders', sub: 'verified purchase', kind: 'db', x: 280, y: 330, w: 140 },
      { id: 'mod', label: 'Moderation', sub: 'models + humans', kind: 'svc', x: 520, y: 70, w: 160, badge: 'above' },
      { id: 'db', label: 'Reviews DB', kind: 'db', x: 520, y: 220, w: 140 },
      { id: 'agg', label: 'Aggregates + search', kind: 'cache', x: 770, y: 220, w: 170 }
    ],
    edges: [['u', 'api'], ['api', 'ord'], ['api', 'mod'], ['api', 'db'], ['db', 'agg'], ['mod', 'db']],
    scenarios: [
      { name: 'Submit', intro: 'Trust is the product.', steps: [
        { from: 'u', to: 'api', msg: '4 stars, text, 2 photos', text: 'One review per user per product; editing replaces it.' },
        { from: 'api', to: 'ord', msg: 'did this user buy this product?', text: 'Verified-purchase badges weigh more and are harder to fake.' },
        { from: 'api', to: 'db', msg: 'store as pending', text: 'The review is saved but not yet public.' },
        { from: 'api', to: 'mod', msg: 'check spam, abuse, incentives, account signals', text: 'Models catch most problems; uncertain cases go to people. Bursts of similar reviews from new accounts are held.' },
        { from: 'mod', to: 'db', msg: 'approved → published', text: 'Usually within minutes.' },
        { from: 'db', to: 'agg', msg: 'update count, star histogram, average', res: true, text: 'Aggregates are maintained incrementally from events and recomputed nightly; the product page and search read the aggregate, not every review.' }
      ] }
    ]
  }));

  /* ================= Price comparison ================= */
  SD.register('pc-crawl', box => {
    const fig = SD.frame(box, 'Spending a limited crawl budget', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Offers tracked (product × shop)<output id="o-n"></output></span><input type="range" id="n" min="10" max="500" step="10" value="200"></label>
      <label><span>Page fetches per day we can afford<output id="o-b"></output></span><input type="range" id="b" min="10" max="500" step="10" value="100"></label>
      <label><span>Schedule</span><select id="m"><option value="uni">Same rate for every offer</option><option value="pri">By popularity and how often price changes</option></select></label></div>
      <div class="kpis"><div class="kpi" id="kk-s"><b id="k-s">0</b><span>page views showing a stale price</span></div><div class="kpi"><b id="k-p">0</b><span>refresh interval for popular offers</span></div><div class="kpi"><b id="k-t">0</b><span>refresh interval for the long tail</span></div></div>
      <p class="note">Most views go to a small share of offers, and some shops change prices hourly while others change monthly. Spending the crawl budget where views and changes are concentrated cuts stale prices far more than refreshing everything equally. Merchant feeds and APIs, when available, beat crawling.</p>`;
    const $ = id => b.querySelector('#' + id);
    const fmtH = h => h < 1 ? Math.round(h * 60) + ' min' : h < 48 ? h.toFixed(1) + ' h' : (h / 24).toFixed(1) + ' days';
    function draw() {
      const N = +$('n').value * 1e6, B = +$('b').value * 1e6, pri = $('m').value === 'pri';
      const uniH = 24 * N / B; let stale, hot, tail;
      if (!pri) { hot = tail = uniH; stale = Math.min(0.95, 1 - Math.exp(-uniH / 12)); }
      else { const hotN = N * 0.05, hotB = B * 0.6; hot = 24 * hotN / hotB; tail = 24 * (N - hotN) / (B - hotB); stale = Math.min(0.95, 0.8 * (1 - Math.exp(-hot / 8)) + 0.2 * (1 - Math.exp(-tail / 72))); }
      $('k-s').textContent = Math.round(stale * 100) + '%'; $('kk-s').classList.toggle('hot', stale > 0.25);
      $('k-p').textContent = fmtH(hot); $('k-t').textContent = fmtH(tail);
      $('o-n').textContent = ': ' + SD.fmt(N); $('o-b').textContent = ': ' + SD.fmt(B);
    }
    b.addEventListener('input', draw); draw();
  });

  SD.register('pc-flow', box => SD.stepper(box, {
    title: 'From many shops to one comparison page', h: 400, w: 880,
    nodes: [
      { id: 'sh', label: 'Shops', sub: 'feeds, APIs, pages', kind: 'edge', x: 90, y: 80, w: 150 },
      { id: 'ing', label: 'Ingestion', sub: 'crawl + feeds', kind: 'svc', x: 320, y: 80, w: 150, badge: 'above' },
      { id: 'match', label: 'Product matching', sub: 'GTIN, title, specs', kind: 'svc', x: 560, y: 80, w: 190, badge: 'above' },
      { id: 'idx', label: 'Offers index', sub: 'product → offers', kind: 'db', x: 560, y: 300, w: 170 },
      { id: 'u', label: 'Shopper', kind: 'client', x: 90, y: 300, w: 120 },
      { id: 'api', label: 'Search + compare', kind: 'svc', x: 320, y: 300, w: 160, badge: 'below' }
    ],
    edges: [['sh', 'ing'], ['ing', 'match'], ['match', 'idx'], ['u', 'api'], ['api', 'idx'], ['api', 'sh']],
    scenarios: [
      { name: 'Ingest and compare', intro: 'The hard part is knowing two listings are the same product.', steps: [
        { from: 'sh', to: 'ing', msg: 'feed: 2M items, prices, stock, GTINs', text: 'Large shops provide feeds; others are crawled politely.' },
        { from: 'ing', to: 'match', msg: '"Sony WH-1000XM5 Black" ₹26,990', text: 'Normalise currency, tax, shipping; extract brand, model, attributes.' },
        { at: 'match', msg: 'GTIN match → product P-4412 (else title + spec similarity)', state: { match: 'P-4412' }, text: 'Exact identifiers first; otherwise embeddings and attribute rules, with human review for uncertain matches.' },
        { from: 'match', to: 'idx', msg: 'upsert offer (shop, P-4412, price, stock, seen_at)', text: 'Each offer keeps when it was last confirmed.' },
        { from: 'u', to: 'api', msg: 'search "sony xm5"', text: 'Search returns products; the product page lists offers.' },
        { from: 'api', to: 'idx', msg: 'offers sorted by total price incl. shipping', text: 'Stale offers are marked or hidden.' },
        { from: 'api', to: 'sh', msg: 'on click: quick live check of that offer', res: true, text: 'A last-moment check (or a recent confirmation) prevents sending users to a price that no longer exists.' }
      ] }
    ]
  }));

  /* ================= Coupon engine ================= */
  SD.register('cp-rules', box => {
    const fig = SD.frame(box, 'Which coupons apply, and can they stack?', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Cart subtotal<output id="o-t"></output></span><input type="range" id="t" min="200" max="5000" step="100" value="1800"></label>
      <label><span>Stacking policy</span><select id="m"><option value="best">Best single coupon</option><option value="stack">Stack: item-level, then cart-level, then shipping</option></select></label>
      <label class="chk"><input type="checkbox" id="first" checked> First order</label></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Coupon</th><th>Rule</th><th>Eligible?</th><th>Discount</th></tr></thead><tbody id="tb"></tbody></table></div>
      <div class="kpis"><div class="kpi"><b id="k-d">0</b><span>total discount</span></div><div class="kpi"><b id="k-p">0</b><span>you pay (shipping ₹80)</span></div></div>`;
    const $ = id => b.querySelector('#' + id), f = v => '₹' + Math.round(v).toLocaleString('en-IN');
    const C = [
      { code: 'WELCOME10', rule: '10% off, first order, cap ₹300', lvl: 2, ok: (t, fo) => fo, d: t => Math.min(300, t * 0.1) },
      { code: 'SAVE200', rule: '₹200 off orders over ₹1,500', lvl: 2, ok: t => t >= 1500, d: () => 200 },
      { code: 'SHOES15', rule: '15% off shoes (₹1,000 of cart)', lvl: 1, ok: () => true, d: () => 150 },
      { code: 'FREESHIP', rule: 'Free shipping over ₹999', lvl: 3, ok: t => t >= 999, d: () => 80 }
    ];
    function render() {
      const T = +$('t').value, stack = $('m').value === 'stack', fo = $('first').checked;
      const elig = C.map(c => ({ ...c, e: c.ok(T, fo), v: c.ok(T, fo) ? c.d(T) : 0 }));
      let used = [];
      if (stack) { [1, 2, 3].forEach(l => { const best = elig.filter(c => c.e && c.lvl === l).sort((x, y) => y.v - x.v)[0]; if (best) used.push(best.code); }); }
      else { const best = elig.filter(c => c.e).sort((x, y) => y.v - x.v)[0]; if (best) used.push(best.code); }
      const disc = elig.filter(c => used.includes(c.code)).reduce((a, c) => a + c.v, 0);
      $('tb').innerHTML = elig.map(c => `<tr style="${used.includes(c.code) ? 'font-weight:700' : ''}"><td>${c.code}</td><td>${c.rule}</td><td>${c.e ? (used.includes(c.code) ? 'applied' : 'eligible') : 'no'}</td><td>${c.e ? f(c.v) : '-'}</td></tr>`).join('');
      $('k-d').textContent = f(disc); $('k-p').textContent = f(T + 80 - disc); $('o-t').textContent = ': ' + f(T);
    }
    b.addEventListener('input', render); render();
  });

  SD.register('cp-flow', box => SD.stepper(box, {
    title: '1,000 coupon uses, 10,000 shoppers', h: 380, w: 880,
    nodes: [
      { id: 'u', label: 'Shoppers', kind: 'client', x: 80, y: 190, w: 120 },
      { id: 'co', label: 'Checkout', kind: 'svc', x: 280, y: 190, w: 130, badge: 'above' },
      { id: 'eng', label: 'Coupon engine', sub: 'rules + limits', kind: 'svc', x: 500, y: 190, w: 170, badge: 'above' },
      { id: 'cnt', label: 'Usage counters', sub: 'atomic', kind: 'cache', x: 750, y: 80, w: 150 },
      { id: 'red', label: 'Redemptions DB', kind: 'db', x: 750, y: 300, w: 160 }
    ],
    edges: [['u', 'co'], ['co', 'eng'], ['eng', 'cnt'], ['eng', 'red']],
    scenarios: [
      { name: 'Reserve, then commit', intro: 'Limited coupons need the same care as limited stock.', steps: [
        { from: 'u', to: 'co', msg: 'apply FLASH500 at checkout', text: 'A popular code shared on social media.' },
        { from: 'co', to: 'eng', msg: 'validate: dates, cart rules, user limits', text: 'Rules are evaluated against the cart: minimum value, categories, user segment, one per customer.' },
        { from: 'eng', to: 'cnt', msg: 'DECR FLASH500 if > 0 → 412 left', text: 'An atomic decrement reserves a use; no read-then-write race.' },
        { from: 'eng', to: 'red', msg: 'reservation (user, order, code), expires 15 min', text: 'The reservation is tied to this checkout.' },
        { from: 'co', to: 'eng', msg: 'payment succeeded → commit', res: true, text: 'Commit marks the redemption final. If payment fails or times out, the reservation expires and the counter is incremented back.' }
      ] },
      { name: 'Sold out', intro: 'Fail clearly and cheaply.', steps: [
        { from: 'eng', to: 'cnt', msg: 'DECR if > 0 → none left', bad: true, text: 'All 1,000 uses are reserved or committed.' },
        { from: 'eng', to: 'co', msg: 'coupon exhausted', res: true, text: 'The shopper sees a clear message; later, expired reservations may free a few uses again.' }
      ] }
    ]
  }));
}
