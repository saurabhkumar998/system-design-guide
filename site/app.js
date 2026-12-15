{
  const CAT = window.CATALOG, PAGES = window.PAGES || {};
  const esc = SD.esc;
  const side = document.querySelector('.side'), main = document.querySelector('main');
  const store = {
    get() { try { return JSON.parse(localStorage.getItem('sdg-done') || '{}'); } catch (e) { return {}; } },
    set(v) { try { localStorage.setItem('sdg-done', JSON.stringify(v)); } catch (e) { } }
  };
  const all = [];
  CAT.modules.forEach(m => m.concepts.forEach(c => all.push(Object.assign({ kind: 'concept', group: 'Module ' + m.n + ': ' + m.name, mod: m }, c))));
  CAT.tiers.forEach(t => t.problems.forEach(p => all.push(Object.assign({ kind: 'problem', group: t.name, tier: t }, p))));
  const bySlug = Object.fromEntries(all.map(x => [x.slug, x]));
  const ready = s => !!PAGES[s];

  function sidebar(q) {
    const done = store.get(), cur = location.hash.slice(1);
    q = (q || '').toLowerCase().trim();
    const match = x => !q || x.title.toLowerCase().includes(q) || (PAGES[x.slug] && PAGES[x.slug].md.toLowerCase().includes(q));
    const link = x => `<a href="#${x.slug}" class="${ready(x.slug) ? 'ready' : 'soon'}${done[x.slug] ? ' done' : ''}${cur === x.slug ? ' on' : ''}"><i></i>${esc(x.title)}</a>`;
    let h = '<a class="brand" href="#start">System design<span>.</span> drawn out</a><input type="search" placeholder="Search topics" aria-label="Search topics" value="' + esc(q) + '">';
    h += '<h4>Part A: Concepts</h4>';
    CAT.modules.forEach(m => {
      const items = m.concepts.filter(match);
      if (items.length) h += `<h4>${m.n}. ${esc(m.name)}</h4>` + items.map(link).join('');
    });
    h += '<h4>Part B: Problems</h4>';
    CAT.tiers.forEach(t => {
      const items = t.problems.filter(match).filter(x => q || t.id === 'arch25' || ready(x.slug));
      const left = t.problems.length - items.length;
      h += `<h4>${esc(t.name)}</h4>` + items.map(link).join('') + (left && !q ? `<a class="soon" href="#tier-${t.id}">+ ${left} more planned</a>` : '');
    });
    side.innerHTML = h;
    const inp = side.querySelector('input');
    inp.addEventListener('input', () => { const v = inp.value, p = inp.selectionStart; sidebar(v); const n = side.querySelector('input'); n.focus(); n.setSelectionRange(p, p); });
  }

  function mermaidTheme() {
    const t = document.documentElement.dataset.theme;
    const dark = t ? t === 'dark' : matchMedia('(prefers-color-scheme: dark)').matches;
    return dark
      ? { theme: 'base', themeVariables: { darkMode: true, background: '#22282e', primaryColor: '#2a3138', primaryTextColor: '#e9edf0', primaryBorderColor: '#8a96a3', lineColor: '#9aa6b1', secondaryColor: '#1f2429', tertiaryColor: '#1f2429', noteBkgColor: '#343c44', noteTextColor: '#e9edf0', actorBkg: '#2a3138', actorTextColor: '#e9edf0', actorBorder: '#8a96a3', signalColor: '#e9edf0', signalTextColor: '#e9edf0', labelBoxBkgColor: '#2a3138', labelTextColor: '#e9edf0', loopTextColor: '#e9edf0', attributeBackgroundColorOdd: '#2a3138', attributeBackgroundColorEven: '#22282e', edgeLabelBackground: '#22282e', fontFamily: 'Inter, sans-serif' } }
      : { theme: 'base', themeVariables: { background: '#eef1f3', primaryColor: '#ffffff', primaryTextColor: '#111417', primaryBorderColor: '#56606a', lineColor: '#56606a', secondaryColor: '#eef1f3', tertiaryColor: '#ffffff', noteBkgColor: '#fff6d6', actorBkg: '#ffffff', actorBorder: '#56606a', attributeBackgroundColorOdd: '#ffffff', attributeBackgroundColorEven: '#f3f5f7', fontFamily: 'Inter, sans-serif' } };
  }

  function rewriteLinks(root, file) {
    root.querySelectorAll('a[href]').forEach(a => {
      const h = a.getAttribute('href');
      const m = h.match(/([\w-]+)\.md(#.*)?$/);
      if (m && !/^https?:/.test(h)) a.setAttribute('href', '#' + m[1]);
      else if (/^https?:/.test(h)) { a.target = '_blank'; a.rel = 'noopener'; }
    });
  }

  async function renderPage(slug) {
    const x = bySlug[slug], P = PAGES[slug];
    if (!P) {
      main.innerHTML = `<div class="page"><button class="menu">Topics</button><p class="meta">${esc(x.group)}</p><h1>${esc(x.title)}</h1><p>This page is planned and not written yet. ${x.kind === 'concept' ? 'Depth: ' + esc(x.depth) + '.' : ''}</p><p><a href="#start">Back to the overview</a></p></div>`;
      return;
    }
    let md = P.md.replace(/<!--\s*anim:\s*([\w-]+)\s*-->/g, '<div data-anim="$1"></div>');
    const html = marked.parse(md, { gfm: true });
    const done = store.get();
    main.innerHTML = `<div class="page"><button class="menu">Topics</button><div class="body">${html}</div><button class="donebtn${done[slug] ? ' is' : ''}">${done[slug] ? 'Marked as done' : 'Mark as done'}</button><p class="meta">Source: <code>${esc(P.path)}</code></p></div>`;
    const body = main.querySelector('.body');
    // Table of contents from h2s, inserted after the first blockquote (page meta line)
    const hs = [...body.querySelectorAll('h2')];
    hs.forEach((h, k) => { h.id = 's' + (k + 1) + '-' + h.textContent.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 30); });
    const toc = document.createElement('nav'); toc.className = 'toc'; toc.setAttribute('aria-label', 'On this page');
    toc.innerHTML = hs.map(h => `<a href="#${slug}" data-to="${h.id}">${esc(h.textContent.replace(/^\d+\.\s*/, ''))}</a>`).join('');
    toc.addEventListener('click', e => { const a = e.target.closest('a'); if (!a) return; e.preventDefault(); document.getElementById(a.dataset.to).scrollIntoView({ behavior: reduceMotion() ? 'auto' : 'smooth' }); });
    const h1 = body.querySelector('h1'), bq = h1 && h1.nextElementSibling;
    (bq && bq.tagName === 'BLOCKQUOTE' ? bq : h1).after(toc);
    body.querySelectorAll('table').forEach(t => { const w = document.createElement('div'); w.className = 'scroll'; t.before(w); w.appendChild(t); if (t.rows[0] && t.rows[0].cells.length > 3) t.classList.add('stack'); });
    rewriteLinks(body, P.path);
    // Mermaid
    const blocks = [...body.querySelectorAll('pre > code.language-mermaid')];
    blocks.forEach(c => { const d = document.createElement('div'); d.className = 'mermaid'; d.textContent = c.textContent; c.parentElement.replaceWith(d); });
    SD.mountAll(body);
    main.querySelector('.donebtn').addEventListener('click', e => {
      const d = store.get(); d[slug] = !d[slug]; if (!d[slug]) delete d[slug]; store.set(d);
      e.target.classList.toggle('is', !!d[slug]); e.target.textContent = d[slug] ? 'Marked as done' : 'Mark as done'; sidebar();
    });
    if (window.mermaid && blocks.length) {
      try { mermaid.initialize(Object.assign({ startOnLoad: false, securityLevel: 'strict' }, mermaidTheme())); await mermaid.run({ nodes: body.querySelectorAll('.mermaid') }); }
      catch (e) { console.error(e); }
      body.querySelectorAll('.mermaid').forEach(m => {
        const svg = m.querySelector('svg'); if (!svg) return;
        const natural = parseFloat(svg.style.maxWidth) || 0;
        if (natural > m.clientWidth + 40) { const h = document.createElement('p'); h.className = 'mhint'; h.textContent = 'Click the diagram to see it at full size'; m.after(h); m.addEventListener('click', () => m.classList.toggle('zoom')); m.title = 'Click to zoom'; }
        else m.style.cursor = 'default';
      });
    }
  }
  const reduceMotion = () => matchMedia('(prefers-reduced-motion: reduce)').matches;

  function renderHome(focusTier) {
    const done = store.get();
    const nConcepts = all.filter(x => x.kind === 'concept').length, nProblems = all.length - nConcepts;
    const written = all.filter(x => ready(x.slug)).length;
    const mine = Object.keys(done).filter(k => bySlug[k]).length;
    const row = (n, title, sub, items, href) => {
      const r = items.filter(x => ready(x.slug)).length;
      return `<a class="row" href="${href}"><b>${n}</b><div>${esc(title)}<small>${esc(sub)} · ${r} of ${items.length} written</small></div><div class="bar" title="${r} of ${items.length} written"><i style="width:${items.length ? r / items.length * 100 : 0}%"></i></div></a>`;
    };
    const first = (items) => '#' + (items.find(x => ready(x.slug)) || items[0]).slug;
    main.innerHTML = `<div class="wide"><button class="menu">Topics</button>
      <section class="hero"><div>
        <h1>System design, drawn out.</h1>
        <p>A guide to the system design round for engineers with 5 to 6 years of experience. Every concept is shown working: step through the requests, change the inputs, and watch what breaks.</p>
        <div class="stats"><div><b>${nConcepts}</b><span>concepts in 8 modules</span></div><div><b>${nProblems}</b><span>design problems</span></div><div><b>${written}</b><span>pages written so far</span></div><div><b>${mine}</b><span>marked done by you</span></div></div>
        <p style="font-size:16px">Start with the pilot pages: <a href="#caching">Caching</a>, <a href="#bloom-filter">Bloom filter</a> and <a href="#url-shortener">URL shortener</a>.</p>
      </div><div data-anim="cache-aside-read"></div></section>
      <h2 id="modules">Part A: Concepts, in learning order</h2>
      <div class="rows">${CAT.modules.map(m => row(m.n, m.name, m.concepts.length + ' concepts, unlocks ' + m.unlocks.map(u => bySlug[u] ? bySlug[u].title : u).join(', '), m.concepts, first(m.concepts))).join('')}</div>
      <h2 id="tiers">Part B: Problems, by tier</h2>
      <div class="rows">${CAT.tiers.map((t, k) => row(k + 1, t.name, t.problems.length + ' problems', t.problems, '#tier-' + t.id)).join('')}</div>
      ${focusTier ? tierList(focusTier) : ''}
    </div>`;
    SD.mountAll(main);
    if (focusTier) document.getElementById('tier-list').scrollIntoView();
  }
  function tierList(id) {
    const t = CAT.tiers.find(t => t.id === id); if (!t) return '';
    return `<h2 id="tier-list">${esc(t.name)}</h2><div class="chips">${t.problems.map(p => `<span>${ready(p.slug) ? `<a href="#${p.slug}">${esc(p.title)}</a>` : esc(p.title)}</span>`).join('')}</div>`;
  }

  function route() {
    const h = location.hash.slice(1);
    sidebar(side.querySelector('input') ? side.querySelector('input').value : '');
    side.classList.remove('open');
    if (bySlug[h]) renderPage(h);
    else if (h.startsWith('tier-')) renderHome(h.slice(5));
    else renderHome();
    if (!h.startsWith('tier-')) scrollTo(0, 0);
  }
  addEventListener('hashchange', route);
  document.addEventListener('click', e => {
    if (e.target.closest('.menu')) side.classList.add('open');
    else if (side.classList.contains('open') && !e.target.closest('.side')) side.classList.remove('open');
  });
  new MutationObserver(() => { const h = location.hash.slice(1); if (bySlug[h]) renderPage(h); }).observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });
  route();
}
