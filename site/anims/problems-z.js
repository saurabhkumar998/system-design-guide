/* Visuals for more problems: hotel booking, surge pricing, multi-currency payments, crypto exchange. */
{
  /* ================= Hotel booking ================= */
  SD.register('hb-inv', box => {
    const fig = SD.frame(box, 'A stay needs every night to be free', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const N = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri'];
    b.innerHTML = `<div class="vgrid">
      <label><span>Check in</span><select id="ci">${N.slice(0, 4).map((n, i) => `<option value="${i}">${n}</option>`).join('')}</select></label>
      <label><span>Nights<output id="o-n"></output></span><input type="range" id="n" min="1" max="4" value="2"></label>
      <label><span>Overbooking allowed<output id="o-ob"></output></span><input type="range" id="ob" min="0" max="20" step="10" value="0"></label></div>
      <div class="inrow"><button class="vbtn primary" id="bk">Book one deluxe room</button><button class="vbtn" id="rs">Reset</button></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Night</th><th>Rooms</th><th>Sold</th><th>Sell limit</th><th>In this stay?</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note" id="msg">Inventory is a counter per room type per night. A booking increments every night of the stay in one transaction, and only if each night is under its limit.</p>`;
    const $ = id => b.querySelector('#' + id), CAP = 10, START = [7, 10, 9, 6, 8];
    let sold = START.slice();
    const lim = () => Math.floor(CAP * (1 + +$('ob').value / 100));
    function nights() { const ci = +$('ci').value, n = Math.min(+$('n').value, 5 - ci); return [...Array(n).keys()].map(k => ci + k); }
    function render() {
      const L = lim(), st = nights();
      $('o-n').textContent = ': ' + st.length; $('o-ob').textContent = ': ' + $('ob').value + '%';
      $('tb').innerHTML = N.map((n, i) => { const full = sold[i] >= L, inS = st.includes(i);
        return `<tr><td>${n}</td><td>${CAP}</td><td style="color:${full ? 'var(--red)' : ''}"><b>${sold[i]}</b></td><td>${L}</td><td>${inS ? (full ? '<b style="color:var(--red)">yes, full</b>' : '<b>yes</b>') : ''}</td></tr>`; }).join('');
    }
    $('bk').addEventListener('click', () => {
      const L = lim(), st = nights(), full = st.filter(i => sold[i] >= L);
      if (full.length) $('msg').textContent = `Rejected: ${full.map(i => N[i]).join(', ')} ${full.length > 1 ? 'are' : 'is'} at the sell limit. Nothing was changed on the other nights, because all nights are updated in one transaction or none are.`;
      else { st.forEach(i => sold[i]++); $('msg').textContent = `Booked ${st.map(i => N[i]).join(', ')}: each night's counter went up by one, inside a single transaction with a check "sold < limit" on every row.` + (st.some(i => sold[i] > CAP) ? ' Some nights are now sold past physical rooms: the hotel is betting on no-shows and cancellations.' : ''); }
      render();
    });
    $('rs').addEventListener('click', () => { sold = START.slice(); $('msg').textContent = 'Inventory reset.'; render(); });
    b.addEventListener('input', render); render();
  });

  SD.register('hb-flow', box => SD.stepper(box, {
    title: 'Search, hold, pay, confirm', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Guest', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 's', label: 'Search', sub: 'cached availability', kind: 'cache', x: 290, y: 70, w: 170 },
      { id: 'bk', label: 'Booking service', kind: 'svc', x: 290, y: 250, w: 160, badge: 'below' },
      { id: 'inv', label: 'Inventory DB', sub: 'per room type, per night', kind: 'db', x: 540, y: 250, w: 190 },
      { id: 'pay', label: 'Payments', kind: 'svc', x: 540, y: 90, w: 130, badge: 'above' },
      { id: 'ch', label: 'Channel manager', sub: 'other sites, hotel PMS', kind: 'queue', x: 790, y: 250, w: 170 }
    ],
    edges: [['u', 's'], ['u', 'bk'], ['bk', 'inv'], ['bk', 'pay'], ['inv', 'ch'], ['s', 'inv']],
    scenarios: [
      { name: 'Book a stay', intro: 'Search can be a little stale; the booking step must not be.', steps: [
        { from: 'u', to: 's', msg: 'Goa, 12–14 Mar, 2 adults', text: 'Search reads a cache of availability and prices that may lag by seconds to minutes.' },
        { from: 'u', to: 'bk', msg: 'hold deluxe room (idempotency key)', text: 'The real check happens here, against the source of truth.' },
        { from: 'bk', to: 'inv', msg: 'UPDATE sold = sold + 1 WHERE night IN (12, 13) AND sold < limit', text: 'Both nights in one transaction. If either row fails the check, nothing changes. The hold expires in 10 minutes.' },
        { from: 'bk', to: 'pay', msg: 'authorize ₹14,200', text: 'Payment is authorized while the room is held.' },
        { from: 'bk', to: 'inv', msg: 'hold → confirmed', res: true, text: 'Confirmation number sent. The hold becomes a reservation.' },
        { from: 'inv', to: 'ch', msg: 'availability changed', text: 'Other sales channels are told quickly so they stop selling the last room.' }
      ] },
      { name: 'Payment fails', intro: 'Holds must not leak inventory.', steps: [
        { from: 'bk', to: 'inv', msg: 'hold 2 nights', text: 'Rooms held for 10 minutes.' },
        { from: 'bk', to: 'pay', msg: 'authorize', bad: true, text: 'The card is declined, or the guest closes the tab.' },
        { from: 'bk', to: 'inv', msg: 'release hold (or expiry sweeper does it)', res: true, text: 'Counters go back down. A sweeper releases any hold past its expiry, so a crashed service never strands rooms.' }
      ] }
    ]
  }));

  /* ================= Surge pricing ================= */
  SD.register('sp-surge', box => {
    const fig = SD.frame(box, 'Price per area from supply and demand', 'Interactive');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    b.innerHTML = `<div class="vgrid">
      <label><span>Situation</span><select id="sc"><option value="n">Normal evening</option><option value="c">Concert ends (centre)</option><option value="r">Heavy rain (whole city)</option></select></label>
      <label><span>Multiplier cap<output id="o-cap"></output></span><input type="range" id="cap" min="10" max="40" value="25"></label>
      <label><span>Smooth with neighbours</span><select id="sm"><option value="1">On</option><option value="0">Off</option></select></label></div>
      <div id="grid" style="display:grid;grid-template-columns:repeat(5,1fr);gap:4px"></div>
      <div class="kpis"><div class="kpi" id="kk-s"><b id="k-s">0</b><span>requests matched</span></div><div class="kpi"><b id="k-m">0</b><span>highest multiplier</span></div><div class="kpi"><b id="k-w">0</b><span>average wait</span></div></div>
      <p class="note">Each cell shows open requests / free drivers and the multiplier. A higher price brings nearby drivers in and makes some riders wait or walk, which narrows the gap. Smoothing stops a sharp price edge on a street boundary.</p>`;
    const $ = id => b.querySelector('#' + id);
    const baseD = [4, 5, 6, 5, 4, 5, 8, 10, 8, 5, 4, 7, 9, 7, 4, 3, 4, 5, 4, 3, 2, 3, 3, 3, 2];
    const baseS = [5, 6, 6, 6, 5, 6, 8, 9, 8, 6, 5, 7, 8, 7, 5, 4, 5, 5, 5, 4, 3, 3, 4, 3, 3];
    function render() {
      const sc = $('sc').value, cap = +$('cap').value / 10, sm = $('sm').value === '1';
      const D = baseD.map((d, i) => { const r = Math.floor(i / 5), c = i % 5; if (sc === 'c' && r >= 1 && r <= 3 && c >= 1 && c <= 3) return d * (r === 2 && c === 2 ? 6 : 3); if (sc === 'r') return Math.round(d * 2.2); return d; });
      const S = baseS.map(s => sc === 'r' ? Math.round(s * 0.8) : s);
      let raw = D.map((d, i) => Math.max(1, 1 + (d / S[i] - 1) * 0.6));
      if (sm) raw = raw.map((m, i) => { const r = Math.floor(i / 5), c = i % 5; const nb = [[r - 1, c], [r + 1, c], [r, c - 1], [r, c + 1]].filter(([a, z]) => a >= 0 && a < 5 && z >= 0 && z < 5).map(([a, z]) => raw[a * 5 + z]); return 0.6 * m + 0.4 * nb.reduce((x, y) => x + y, 0) / nb.length; });
      const M = raw.map(m => Math.min(cap, Math.max(1, Math.round(m * 10) / 10)));
      let dem = 0, met = 0, wait = 0;
      $('grid').innerHTML = M.map((m, i) => {
        const d = D[i] * (1 - 0.12 * (m - 1)), s = S[i] * (1 + 0.35 * (m - 1)), got = Math.min(d, s); dem += d; met += got; wait += got * (d > s ? 9 : 4);
        const t = Math.min(1, (m - 1) / 2), bg = m <= 1.01 ? 'var(--panel2, #eef1f4)' : `rgba(232,37,26,${0.15 + 0.7 * t})`;
        return `<div style="background:${bg};border-radius:6px;padding:6px 2px;text-align:center;font-size:12px;color:${t > 0.5 ? '#fff' : 'inherit'}"><b style="font-size:14px">${m.toFixed(1)}×</b><br>${D[i]}/${S[i]}</div>`;
      }).join('');
      $('o-cap').textContent = ': ' + cap.toFixed(1) + '×';
      const pct = met / dem; $('k-s').textContent = Math.round(pct * 100) + '%'; $('kk-s').classList.toggle('hot', pct < 0.85);
      $('k-m').textContent = Math.max(...M).toFixed(1) + '×'; $('k-w').textContent = (wait / met).toFixed(1) + ' min';
    }
    b.addEventListener('input', render); render();
  });

  SD.register('sp-flow', box => SD.stepper(box, {
    title: 'From location pings to a locked price', h: 400, w: 880,
    nodes: [
      { id: 'dr', label: 'Driver apps', sub: 'GPS every 4 s', kind: 'client', x: 90, y: 80, w: 140 },
      { id: 'rd', label: 'Rider app', kind: 'client', x: 90, y: 300, w: 130 },
      { id: 'k', label: 'Event stream', kind: 'queue', x: 320, y: 80, w: 140 },
      { id: 'agg', label: 'Cell aggregator', sub: 'per H3 cell, 1 min window', kind: 'svc', x: 560, y: 80, w: 200, badge: 'above' },
      { id: 'pr', label: 'Pricing service', kind: 'svc', x: 560, y: 300, w: 160, badge: 'below' },
      { id: 'kv', label: 'Multiplier store', kind: 'cache', x: 800, y: 190, w: 150 }
    ],
    edges: [['dr', 'k'], ['rd', 'k'], ['k', 'agg'], ['agg', 'kv'], ['rd', 'pr'], ['pr', 'kv']],
    scenarios: [
      { name: 'Compute and quote', intro: 'Prices are recomputed every minute or so per area, and quoted with an id.', steps: [
        { from: 'dr', to: 'k', msg: 'driver 42 free at (lat, lng)', text: 'Supply signal: free drivers by location.' },
        { from: 'rd', to: 'k', msg: 'app opened / price checked here', text: 'Demand signal: opens and requests, not just completed trips.' },
        { from: 'k', to: 'agg', msg: 'count supply and demand per cell', text: 'A stream job windows events per hexagon cell. Late or duplicate pings are tolerated; this is an estimate.' },
        { from: 'agg', to: 'kv', msg: 'cell 8a2a… → 1.8× (smoothed, capped)', text: 'A model turns the gap into a multiplier, smoothed over neighbours and over time to avoid flicker.' },
        { from: 'rd', to: 'pr', msg: 'quote for this trip', text: 'The rider asks for a price from A to B.' },
        { from: 'pr', to: 'kv', msg: 'read multiplier for pickup cell', text: 'One fast key lookup.' },
        { from: 'pr', to: 'rd', msg: 'quote q77: ₹412, valid 2 min', res: true, text: 'The quote is stored with an id and expiry. Booking with q77 charges exactly that, even if the multiplier moves.' }
      ] },
      { name: 'Pricing data is stale', intro: 'Fail to a safe price.', steps: [
        { from: 'k', to: 'agg', msg: 'stream lag 6 minutes', bad: true, text: 'The aggregator falls behind.' },
        { from: 'pr', to: 'kv', msg: 'multiplier older than 3 min', text: 'Each value carries a timestamp.' },
        { from: 'pr', to: 'rd', msg: 'fallback: 1.0× (or last value, decaying)', res: true, text: 'Never charge a big multiplier based on stale data; alert the on-call team.' }
      ] }
    ]
  }));

  /* ================= Multi-currency payments ================= */
  SD.register('mc-fx', box => {
    const fig = SD.frame(box, 'Converting a price and recording it', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const CUR = { INR: { r: 83.2, d: 2 }, JPY: { r: 151.4, d: 0 }, EUR: { r: 0.921, d: 2 }, KWD: { r: 0.3071, d: 3 } };
    b.innerHTML = `<div class="vgrid">
      <label><span>Price (merchant currency USD)<output id="o-p"></output></span><input type="range" id="p" min="1" max="500" value="49"></label>
      <label><span>Buyer pays in</span><select id="c">${Object.keys(CUR).map(k => `<option>${k}</option>`).join('')}</select></label>
      <label><span>FX margin<output id="o-s"></output></span><input type="range" id="s" min="0" max="30" value="15"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-b">0</b><span>buyer is charged (rounded up to the minor unit)</span></div><div class="kpi"><b id="k-m">0</b><span>stored as integer minor units</span></div><div class="kpi"><b id="k-r">0</b><span>FX revenue</span></div></div>
      <div class="stage" style="padding:0"><table style="width:100%;margin:0"><thead><tr><th>Ledger account</th><th>Debit</th><th>Credit</th></tr></thead><tbody id="tb"></tbody></table></div>
      <p class="note">Money is stored as integers in each currency's smallest unit (yen has none, dinar has three decimals). Each currency balances on its own; the conversion is recorded at the rate that was quoted and locked.</p>`;
    const $ = id => b.querySelector('#' + id);
    function render() {
      const P = +$('p').value, k = $('c').value, { r, d } = CUR[k], sp = +$('s').value / 1000, f = 10 ** d;
      const mid = P * r, minor = Math.ceil(mid * (1 + sp) * f - 1e-9), buyer = minor / f, rev = buyer - mid;
      const fm = (v, dd) => v.toLocaleString('en-US', { minimumFractionDigits: dd, maximumFractionDigits: dd });
      $('o-p').textContent = ': $' + P; $('o-s').textContent = ': ' + (sp * 100).toFixed(1) + '%';
      $('k-b').textContent = fm(buyer, d) + ' ' + k; $('k-m').textContent = minor.toLocaleString('en-US'); $('k-r').textContent = '≈ ' + fm(rev, d) + ' ' + k;
      $('tb').innerHTML = [
        [`Buyer funding (${k})`, fm(buyer, d) + ' ' + k, ''],
        [`FX position (${k})`, '', fm(buyer, d) + ' ' + k],
        ['FX position (USD)', fm(P, 2) + ' USD', ''],
        ['Merchant payable (USD)', '', fm(P, 2) + ' USD'],
        [`<i>Rate locked: 1 USD = ${r} ${k} mid, ${(r * (1 + sp)).toFixed(4)} charged</i>`, '', '']
      ].map(x => `<tr><td>${x[0]}</td><td>${x[1]}</td><td>${x[2]}</td></tr>`).join('');
    }
    b.addEventListener('input', render); render();
  });

  SD.register('mc-flow', box => SD.stepper(box, {
    title: 'Quote, charge, settle, reconcile', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Buyer (pays INR)', kind: 'client', x: 90, y: 190, w: 150 },
      { id: 'fx', label: 'FX rate service', sub: 'quotes with expiry', kind: 'cache', x: 320, y: 70, w: 180, badge: 'above' },
      { id: 'pay', label: 'Payment service', kind: 'svc', x: 320, y: 300, w: 160, badge: 'below' },
      { id: 'psp', label: 'Card network / PSP', kind: 'edge', x: 570, y: 300, w: 180 },
      { id: 'led', label: 'Ledger', sub: 'per currency, double entry', kind: 'db', x: 570, y: 110, w: 190 },
      { id: 'rec', label: 'Reconciliation', kind: 'svc', x: 800, y: 210, w: 150 }
    ],
    edges: [['u', 'fx'], ['u', 'pay'], ['pay', 'fx'], ['pay', 'psp'], ['pay', 'led'], ['psp', 'rec'], ['led', 'rec']],
    scenarios: [
      { name: 'Pay in local currency', intro: 'The buyer sees a firm local price; the merchant receives USD.', steps: [
        { from: 'u', to: 'fx', msg: 'price $49 in INR?', text: 'Rates from liquidity providers, refreshed every few seconds, plus a margin.' },
        { from: 'fx', to: 'u', msg: 'quote fq9: ₹4,137.96, valid 10 min', text: 'The quote id locks the rate the buyer agreed to.' },
        { from: 'u', to: 'pay', msg: 'pay with fq9 (idempotency key)', text: 'An expired quote is rejected and re-quoted rather than silently changed.' },
        { from: 'pay', to: 'psp', msg: 'authorize ₹4,137.96 (413796 paise)', text: 'Amounts travel as integer minor units with a currency code, never as floats.' },
        { from: 'pay', to: 'led', msg: 'journal: INR leg, FX legs, USD payable', text: 'Each currency balances separately. FX gains or losses get their own accounts.' },
        { from: 'psp', to: 'rec', msg: 'settlement file next day', text: 'The provider pays out, possibly in another currency, minus fees.' },
        { from: 'rec', to: 'led', msg: 'match every line, flag differences', res: true, text: 'Mismatches (fees, rate differences, missing items) become tracked breaks that people resolve.' }
      ] },
      { name: 'Refund after the rate moved', intro: 'Decide the policy up front.', steps: [
        { from: 'u', to: 'pay', msg: 'refund order', text: 'Three weeks later, INR has moved 2%.' },
        { from: 'pay', to: 'led', msg: 'refund original ₹ amount', text: 'Common policy: the buyer gets back exactly what they paid in their currency.' },
        { from: 'led', to: 'rec', msg: 'post FX difference to FX gain/loss', res: true, text: 'The merchant or platform absorbs the difference, recorded explicitly, never hidden in rounding.' }
      ] }
    ]
  }));

  /* ================= Crypto exchange ================= */
  SD.register('cx-wallet', box => {
    const fig = SD.frame(box, 'Deposits and the hot wallet', 'Calculator');
    const b = document.createElement('div'); b.className = 'vbody'; fig.appendChild(b);
    const CH = { btc: { n: 'Bitcoin', blk: 600, risk: 0.3 }, eth: { n: 'Ethereum', blk: 12, risk: 0.2 } };
    b.innerHTML = `<div class="vgrid">
      <label><span>Chain</span><select id="ch"><option value="btc">Bitcoin</option><option value="eth">Ethereum</option></select></label>
      <label><span>Confirmations before crediting<output id="o-k"></output></span><input type="range" id="k" min="0" max="64" value="3"></label>
      <label><span>Share of funds in the hot wallet<output id="o-h"></output></span><input type="range" id="h" min="1" max="20" value="4"></label></div>
      <div class="kpis"><div class="kpi"><b id="k-t">0</b><span>until a deposit is spendable</span></div><div class="kpi" id="kk-r"><b id="k-r">0</b><span>chance a credited deposit is reversed (illustrative)</span></div><div class="kpi" id="kk-w"><b id="k-w">0</b><span>withdrawals paid instantly from hot</span></div><div class="kpi"><b id="k-x">0</b><span>at risk if hot keys leak</span></div></div>
      <p class="note">Blocks can be replaced near the tip of the chain, so a deposit is credited only after enough blocks are built on top of it. Most funds sit in cold storage (offline, multi-party signing); a small hot wallet pays daily withdrawals and is refilled. The numbers are a toy model to show the shape of the trade-off, not real risk figures.</p>`;
    const $ = id => b.querySelector('#' + id);
    function render() {
      const c = CH[$('ch').value], k = +$('k').value, h = +$('h').value, AUM = 2e9;
      const t = k * c.blk, risk = k === 0 ? 0.02 : 0.02 * Math.pow(c.risk, k);
      $('o-k').textContent = ': ' + k; $('o-h').textContent = ': ' + h + '%';
      $('k-t').textContent = k === 0 ? 'instant' : t < 60 ? t + ' s' : t < 3600 ? Math.round(t / 60) + ' min' : (t / 3600).toFixed(1) + ' h';
      $('k-r').textContent = risk < 1e-6 ? '< 1 in a million' : risk >= 0.001 ? (risk * 100).toFixed(2) + '%' : '1 in ' + Math.round(1 / risk).toLocaleString('en-US');
      $('kk-r').classList.toggle('hot', risk > 1e-4);
      const served = Math.min(99.9, 100 * (1 - Math.exp(-h / 1.5)));
      $('k-w').textContent = served.toFixed(1) + '%'; $('kk-w').classList.toggle('hot', served < 80);
      $('k-x').textContent = '$' + SD.fmt(AUM * h / 100);
    }
    b.addEventListener('input', render); render();
  });

  SD.register('cx-flow', box => SD.stepper(box, {
    title: 'One order through the exchange', h: 400, w: 880,
    nodes: [
      { id: 'u', label: 'Trader', kind: 'client', x: 80, y: 190, w: 100 },
      { id: 'gw', label: 'Order gateway', kind: 'svc', x: 250, y: 190, w: 140, badge: 'above' },
      { id: 'risk', label: 'Risk + balances', sub: 'reserve funds', kind: 'db', x: 250, y: 330, w: 160 },
      { id: 'seq', label: 'Sequencer log', kind: 'queue', x: 470, y: 190, w: 140 },
      { id: 'me', label: 'Matching engine', sub: 'one per pair, in memory', kind: 'svc', x: 690, y: 190, w: 190, badge: 'above' },
      { id: 'out', label: 'Trades → ledger, market data', kind: 'cache', x: 690, y: 330, w: 230 }
    ],
    edges: [['u', 'gw'], ['gw', 'risk'], ['gw', 'seq'], ['seq', 'me'], ['me', 'out'], ['out', 'risk']],
    scenarios: [
      { name: 'Place a limit order', intro: 'Deterministic, ordered, and never spends money you do not have.', steps: [
        { from: 'u', to: 'gw', msg: 'buy 0.8 BTC @ 100,030 (client order id)', text: 'Signed API request; the client order id makes retries safe.' },
        { from: 'gw', to: 'risk', msg: 'reserve 80,024 USDT', text: 'Funds are moved from available to on-hold before the order reaches the book, so it can never overspend.' },
        { from: 'gw', to: 'seq', msg: 'append order, seq 91,204,557', text: 'A single ordered log per trading pair defines the one true order of events.' },
        { from: 'seq', to: 'me', msg: 'apply in sequence', text: 'A single thread per pair matches in memory: microseconds, no locks, same input gives the same output.' },
        { from: 'me', to: 'out', msg: 'trade 0.6 @ 100,020; 0.2 rests', text: 'Trades and book changes are events.' },
        { from: 'out', to: 'risk', msg: 'settle: move held USDT, credit BTC', res: true, text: 'The ledger applies trades with double entry; market data fans out to websockets.' }
      ] },
      { name: 'Engine crashes', intro: 'Rebuild from the log.', steps: [
        { from: 'seq', to: 'me', msg: 'engine process dies', bad: true, text: 'The in-memory book is lost.' },
        { from: 'me', to: 'seq', msg: 'load snapshot at seq 91,200,000; replay the rest', text: 'Snapshots plus a deterministic engine mean replay produces the exact same book.' },
        { from: 'me', to: 'out', msg: 'resume; duplicate outputs dropped by seq', res: true, text: 'A hot standby can replay the same log continuously and take over in seconds.' }
      ] }
    ]
  }));
}
