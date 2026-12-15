// ==UserScript==
// @name         Pixiv Novel Peek
// @namespace    pixiv-novel-peek
// @version      1.0.0
// @description  Shows descriptions, English tags and a contents list on Pixiv novel listings. Free translation (Chrome's built-in translator or Google), with your own name glossary.
// @match        https://www.pixiv.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        unsafeWindow
// @connect      translate.googleapis.com
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // ---------------------------------------------------------------- settings
  const DEFAULTS = {
    engine: 'auto',        // auto | chrome | google | off
    autoTranslate: true,   // translate as soon as a card loads
    glossary: '',          // "日本語 = English" one per line
    glossaryVer: 0,
  };
  const settings = Object.assign({}, DEFAULTS, GM_getValue('settings', {}));
  const saveSettings = () => GM_setValue('settings', settings);

  // ---------------------------------------------------------------- caches
  const TTL = 7 * 24 * 3600 * 1000;
  const MAX_NOVELS = 3000;
  const MAX_TR = 6000;
  let novelCache = GM_getValue('novelCache', {});
  let trCache = GM_getValue('trCache', {});
  let learned = GM_getValue('learnedNames', {}); // from Pixiv's own tag translations
  let saveTimer = null;

  function prune(obj, max) {
    const now = Date.now();
    for (const k of Object.keys(obj)) if (now - obj[k].t > TTL) delete obj[k];
    const keys = Object.keys(obj);
    if (keys.length > max) {
      keys.sort((a, b) => obj[a].t - obj[b].t);
      for (const k of keys.slice(0, keys.length - max)) delete obj[k];
    }
  }
  function scheduleSave() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      prune(novelCache, MAX_NOVELS);
      prune(trCache, MAX_TR);
      GM_setValue('novelCache', novelCache);
      GM_setValue('trCache', trCache);
      GM_setValue('learnedNames', learned);
    }, 1500);
  }

  // ---------------------------------------------------------------- glossary
  const CJK = /[぀-ヿ㐀-鿿豈-﫿]/;
  const KANA = /[぀-ヿ]/;
  let glossaryList = null; // [[jp, en], ...] longest first

  function parseUserGlossary() {
    const map = {};
    for (const line of settings.glossary.split('\n')) {
      const m = line.match(/^\s*(.+?)\s*(?:=|→|->|\t)\s*(.+?)\s*$/);
      if (m && !m[1].startsWith('#')) map[m[1]] = m[2];
    }
    return map;
  }
  function combinedGlossary() {
    return Object.assign({}, learned, parseUserGlossary()); // yours wins
  }
  function getGlossaryList() {
    if (!glossaryList) {
      glossaryList = Object.entries(combinedGlossary())
        .filter(([jp]) => jp.length >= 2 && CJK.test(jp))
        .sort((a, b) => b[0].length - a[0].length);
    }
    return glossaryList;
  }
  function applyGlossary(text) {
    for (const [jp, en] of getGlossaryList()) {
      if (text.includes(jp)) text = text.split(jp).join(' ' + en + ' ');
    }
    return text.replace(/ {2,}/g, ' ');
  }
  function learnFromTags(tags) {
    let changed = false;
    for (const t of tags) {
      if (t.en && CJK.test(t.tag) && !CJK.test(t.en) && learned[t.tag] !== t.en) {
        learned[t.tag] = t.en;
        changed = true;
      }
    }
    if (changed) glossaryList = null;
  }

  // ---------------------------------------------------------------- translation
  function detectLang(text) {
    if (KANA.test(text)) return 'ja';
    if (CJK.test(text)) return 'zh';
    return null;
  }

  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  // In "auto" mode Chrome's translator is used only once its language model is
  // already on the device; "chrome" mode is allowed to wait for the download.
  const chromeTranslators = {};
  function chromeTranslator(src, allowDownload) {
    if (!('Translator' in W)) return Promise.resolve(null);
    const key = src + (allowDownload ? '+dl' : '');
    if (!chromeTranslators[key]) {
      chromeTranslators[key] = (async () => {
        const opts = { sourceLanguage: src, targetLanguage: 'en' };
        const avail = await withTimeout(W.Translator.availability(opts), 5000);
        if (avail === 'unavailable') return null;
        if (avail !== 'available' && !allowDownload) return null;
        return await withTimeout(W.Translator.create(opts), allowDownload ? 120000 : 10000);
      })().catch(() => { if (allowDownload) delete chromeTranslators[key]; return null; });
    }
    return chromeTranslators[key];
  }

  function googleChunk(text) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=en&dt=t&q=' +
          encodeURIComponent(text),
        timeout: 15000,
        onload: (r) => {
          try {
            const j = JSON.parse(r.responseText);
            resolve(j[0].map((x) => x[0]).join(''));
          } catch (e) { reject(e); }
        },
        onerror: reject,
        ontimeout: reject,
      });
    });
  }
  async function googleTranslate(text) {
    // keep each request short: split on line breaks into ~1200-char chunks
    const lines = text.split('\n');
    const chunks = [];
    let cur = '';
    for (const line of lines) {
      if (cur && (cur.length + line.length + 1) > 1200) { chunks.push(cur); cur = line; }
      else cur = cur ? cur + '\n' + line : line;
    }
    chunks.push(cur);
    const out = [];
    for (const c of chunks) out.push(c.trim() ? await googleChunk(c) : c);
    return out.join('\n');
  }

  async function translateText(text) {
    if (!text || !CJK.test(text) || settings.engine === 'off') return text;
    const key = settings.engine + '|' + settings.glossaryVer + '|' + text;
    if (trCache[key]) return trCache[key].v;

    const pre = applyGlossary(text);
    let out = null;
    if (settings.engine === 'auto' || settings.engine === 'chrome') {
      const tr = await chromeTranslator(detectLang(text) || 'ja', settings.engine === 'chrome');
      if (tr) {
        try { out = await withTimeout(tr.translate(pre), 20000); } catch (e) { out = null; }
      }
      if (out == null && settings.engine === 'chrome') {
        throw new Error("Chrome's built-in translator isn't available. Click Translate once to let it download, or switch to Google in settings.");
      }
    }
    if (out == null) out = await googleTranslate(pre);

    trCache[key] = { v: out, t: Date.now() };
    scheduleSave();
    return out;
  }

  async function translateMany(list) {
    if (!list.length) return [];
    const joined = list.map((s) => s.replace(/\n/g, ' ')).join('\n');
    const res = (await translateText(joined)).split('\n');
    if (res.length === list.length) return res.map((s) => s.trim());
    const out = [];
    for (const s of list) out.push((await translateText(s)).trim());
    return out;
  }

  // ---------------------------------------------------------------- pixiv data
  const queue = [];
  let active = 0;
  function enqueue(fn) {
    return new Promise((resolve, reject) => { queue.push({ fn, resolve, reject }); pump(); });
  }
  function pump() {
    while (active < 2 && queue.length) {
      const { fn, resolve, reject } = queue.shift();
      active++;
      fn().then(resolve, reject).finally(() => setTimeout(() => { active--; pump(); }, 400));
    }
  }

  function htmlToText(html) {
    if (!html) return '';
    const doc = new DOMParser().parseFromString('<div>' + html.replace(/<br\s*\/?>/gi, '\n') + '</div>', 'text/html');
    return doc.body.textContent.replace(/\n{3,}/g, '\n\n').trim();
  }

  const COMP_TAG = /短編集|短篇集|まとめ|詰め合わせ|詰合せ|合集|ログ|再録|小話集|SS集|短編まとめ|log/i;
  const SEP_LINE = /^[◆◇■□●○★☆＊*※♢♦✦✧◈▼▽▲△♪♡♥・…\-－―—=＝~～#＃]{3,}$/;

  function cleanMarkup(s) {
    return s
      .replace(/\[\[rb:\s*(.+?)\s*>\s*.+?\]\]/g, '$1')
      .replace(/\[\[jumpuri:\s*(.+?)\s*>\s*.+?\]\]/g, '$1')
      .replace(/\[(?:pixivimage|uploadedimage|jump):[^\]]*\]/g, '');
  }
  const countChars = (s) => cleanMarkup(s).replace(/\[newpage\]|\[chapter:[^\]]*\]|\s/g, '').length;
  function firstLine(s) {
    for (const raw of cleanMarkup(s).split('\n')) {
      const l = raw.trim();
      if (l && !SEP_LINE.test(l.replace(/\s/g, ''))) return l.length > 40 ? l.slice(0, 40) + '…' : l;
    }
    return '(untitled)';
  }

  function buildToc(content, isCompHint) {
    if (!content) return null;
    // 1) author-made chapter headings
    const parts = content.split(/\[chapter:\s*([^\]]*)\]/);
    if (parts.length >= 5) { // at least 2 headings
      const items = [];
      if (countChars(parts[0]) > 200) items.push({ title: '(opening)', chars: countChars(parts[0]) });
      for (let i = 1; i < parts.length; i += 2) {
        items.push({ title: cleanMarkup(parts[i]).trim() || '(untitled)', chars: countChars(parts[i + 1] || '') });
      }
      return { kind: 'chapters', items };
    }
    if (!isCompHint) return null; // separators are normal scene breaks in single stories

    // 2) divider lines like ◆◇◆ or ＊＊＊
    const pieces = [];
    let cur = [];
    for (const line of content.split('\n')) {
      if (SEP_LINE.test(line.replace(/\s/g, ''))) { pieces.push(cur.join('\n')); cur = []; }
      else cur.push(line);
    }
    pieces.push(cur.join('\n'));
    const realPieces = pieces.filter((p) => countChars(p) > 50);
    if (realPieces.length >= 2) {
      return { kind: 'dividers', items: realPieces.map((p) => ({ title: firstLine(p), chars: countChars(p) })) };
    }

    // 3) one story per page
    const pages = content.split('[newpage]').filter((p) => countChars(p) > 50);
    if (pages.length >= 2) {
      return { kind: 'pages', items: pages.map((p) => ({ title: firstLine(p), chars: countChars(p) })) };
    }
    return null;
  }

  // novels whose text is a list of other Pixiv novels (recommendation lists, roundups)
  function extractLinks(text, selfId) {
    const out = [];
    const seen = new Set([selfId]);
    const lines = cleanMarkup(text.replace(/\[\[jumpuri:\s*(.+?)\s*>\s*(.+?)\]\]/g, '$1 $2')).split('\n');
    const re = /(?:novel\/show\.php\?id=|pixiv\.net\/n\/|novel\/series\/)(\d+)/g;
    for (const line of lines) {
      let m;
      while ((m = re.exec(line))) {
        const isSeries = m[0].includes('series');
        const key = (isSeries ? 's' : '') + m[1];
        if (seen.has(key)) continue;
        seen.add(key);
        const label = line.replace(/https?:\/\/\S+/g, '').replace(/<[^>]*>/g, '').trim();
        out.push({ id: m[1], series: isSeries, label: label.length > 60 ? label.slice(0, 60) + '…' : label });
        if (out.length >= 60) return out;
      }
    }
    return out;
  }

  async function getNovel(id) {
    const hit = novelCache[id];
    if (hit && Date.now() - hit.t < TTL) return hit;
    return enqueue(async () => {
      const r = await fetch('/ajax/novel/' + id, { credentials: 'include' });
      const j = await r.json();
      if (j.error) throw new Error(j.message || 'Pixiv returned an error');
      const b = j.body;
      const tags = ((b.tags && b.tags.tags) || []).map((t) => ({
        tag: t.tag,
        en: (t.translation && t.translation.en) || null,
      }));
      learnFromTags(tags);
      const isCompHint = tags.some((t) => COMP_TAG.test(t.tag) || (t.en && /compilation|collection|anthology/i.test(t.en))) ||
        COMP_TAG.test(b.title || '');
      const content = b.content || '';
      const toc = buildToc(content, isCompHint);
      const links = extractLinks(content + '\n' + htmlToText(b.description) + '\n' + (b.description || ''), String(id));
      const data = {
        t: Date.now(),
        title: b.title || '',
        desc: htmlToText(b.description),
        tags,
        chars: b.characterCount || b.textCount || countChars(content),
        pages: content ? content.split('[newpage]').length : 0,
        series: (b.seriesNavData && b.seriesNavData.title) || null,
        isComp: isCompHint || links.length >= 3,
        toc,
        links,
      };
      novelCache[id] = data;
      scheduleSave();
      return data;
    });
  }

  // ---------------------------------------------------------------- styles
  const style = document.createElement('style');
  style.textContent = `
  .pnp-panel{margin:6px 0 4px;padding:8px 10px;border-radius:8px;background:rgba(127,127,127,.11);
    font-size:12px;line-height:1.55;color:inherit;width:100%;box-sizing:border-box;flex-basis:100%;grid-column:1/-1;text-align:left}
  .pnp-meta{display:flex;gap:6px;flex-wrap:wrap;align-items:center;opacity:.85}
  .pnp-badge{background:#0096fa;color:#fff;border-radius:4px;padding:0 6px;font-weight:600}
  .pnp-badge.pnp-series{background:#7a5cff}
  .pnp-desc{white-space:pre-wrap;max-height:10em;overflow:auto;margin-top:4px}
  .pnp-panel details{margin-top:4px}
  .pnp-panel summary{cursor:pointer;opacity:.85}
  .pnp-orig{white-space:pre-wrap;opacity:.75;max-height:8em;overflow:auto}
  .pnp-toc ol{margin:4px 0 0 20px;padding:0}
  .pnp-size{opacity:.55;margin-left:6px}
  .pnp-sub{opacity:.65;margin-left:6px}
  .pnp-tag-en{opacity:.75;font-size:.92em;margin-left:3px}
  .pnp-mt{font-style:italic}
  .pnp-tags{margin-top:4px;display:flex;flex-wrap:wrap;gap:4px 10px}
  .pnp-btn{cursor:pointer;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;border-radius:4px;
    padding:0 6px;font-size:11px;line-height:18px}
  .pnp-gear{margin-left:auto}
  .pnp-err{color:#e0413a}
  .pnp-title{font-weight:700;margin-bottom:2px}
  .pnp-title a{color:inherit}
  .pnp-links{max-height:420px;overflow:auto}
  .pnp-subpanel{margin:6px 0 0;background:rgba(127,127,127,.09);border-left:3px solid #0096fa}
  .pnp-pop{position:fixed;z-index:2147483000;width:420px;max-width:90vw;box-shadow:0 6px 24px rgba(0,0,0,.35);border-radius:8px}
  .pnp-pop .pnp-panel{margin:0}
  .pnp-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.5);z-index:2147483600;display:flex;align-items:center;justify-content:center}
  .pnp-modal{background:#fff;color:#111;border-radius:10px;padding:16px 18px;width:560px;max-width:92vw;font-size:13px;line-height:1.5}
  .pnp-modal h3{margin:0 0 10px;font-size:15px}
  .pnp-modal label{display:block;margin:8px 0}
  .pnp-modal textarea{width:100%;height:180px;box-sizing:border-box;font-family:monospace;font-size:12px}
  .pnp-modal .pnp-row{display:flex;gap:8px;justify-content:flex-end;margin-top:12px}
  .pnp-modal .pnp-btn{font-size:13px;line-height:26px;padding:0 12px;border-color:#999}
  .pnp-note{opacity:.7;font-size:12px}
  `;
  document.head.appendChild(style);

  // ---------------------------------------------------------------- rendering
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n));
  const idFrom = (href) => { const m = String(href).match(/novel\/show\.php\?id=(\d+)/); return m ? m[1] : null; };
  const tagFromHref = (href) => {
    const m = String(href).match(/\/tags\/([^/?#]+)/);
    try { return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null; }
  };

  function renderPanel(panel, data, root) {
    panel.textContent = '';

    const meta = el('div', 'pnp-meta');
    if (data.links && data.links.length >= 3) meta.appendChild(el('span', 'pnp-badge', 'List of ' + data.links.length + ' novels'));
    else if (data.isComp) meta.appendChild(el('span', 'pnp-badge', 'Compilation'));
    if (data.series) meta.appendChild(el('span', 'pnp-badge pnp-series', 'Series'));
    meta.appendChild(el('span', null, kfmt(data.chars) + ' chars' + (data.pages > 1 ? ' · ' + data.pages + ' pages' : '')));
    const trBtn = el('button', 'pnp-btn', 'Translate');
    const gear = el('button', 'pnp-btn pnp-gear', '⚙');
    gear.title = 'Pixiv Novel Peek settings';
    gear.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openSettings(); });
    meta.appendChild(trBtn);
    meta.appendChild(gear);
    panel.appendChild(meta);

    if (!root) {
      const h = el('div', 'pnp-title');
      const a = el('a', null, data.title);
      a.href = '/novel/show.php?id=' + data.id;
      a.target = '_blank';
      h.appendChild(a);
      panel.insertBefore(h, meta);
    }

    const desc = el('div', 'pnp-desc', data.desc || '(no description)');
    panel.appendChild(desc);
    const orig = el('details');
    orig.appendChild(el('summary', null, 'Original'));
    orig.appendChild(el('div', 'pnp-orig', data.desc));
    orig.style.display = 'none';
    panel.appendChild(orig);

    let tocSubs = [];
    if (data.toc && data.toc.items.length) {
      const toc = el('details', 'pnp-toc');
      const label = { chapters: 'Contents', dividers: 'Contents (split at dividers)', pages: 'Contents (one per page)' }[data.toc.kind];
      toc.appendChild(el('summary', null, label + ' — ' + data.toc.items.length));
      const ol = el('ol');
      for (const it of data.toc.items) {
        const li = el('li', null, it.title);
        const sub = el('span', 'pnp-sub');
        tocSubs.push(sub);
        li.appendChild(sub);
        li.appendChild(el('span', 'pnp-size', kfmt(it.chars)));
        ol.appendChild(li);
      }
      toc.appendChild(ol);
      if (data.isComp) toc.open = true;
      panel.appendChild(toc);
    }

    if (data.links && data.links.length) {
      const box = el('details', 'pnp-links');
      box.appendChild(el('summary', null, 'Linked novels — ' + data.links.length + ' (each shown separately)'));
      for (const l of data.links) {
        const sub = el('div', 'pnp-panel pnp-subpanel');
        if (l.series) {
          const a = el('a', null, 'Series ' + l.id + (l.label ? ' — ' + l.label : ''));
          a.href = '/novel/series/' + l.id;
          a.target = '_blank';
          sub.appendChild(a);
        } else {
          sub.textContent = l.label || ('Novel ' + l.id);
          sub.dataset.pnpLazy = l.id;
          lazyIO.observe(sub);
        }
        box.appendChild(sub);
      }
      if (data.links.length >= 3) box.open = !root || box.open;
      panel.appendChild(box);
    }

    // tags: annotate the card's own tag links; if the card shows none, list them here
    const gloss = parseUserGlossary();
    const tagSlots = [];
    const links = root ? [...root.querySelectorAll('a[href*="/tags/"]')].filter((a) => !panel.contains(a)) : [];
    const shown = new Set();
    for (const a of links) {
      const name = tagFromHref(a.getAttribute('href'));
      const t = data.tags.find((x) => x.tag === name);
      if (!t || shown.has(a)) continue;
      shown.add(a);
      let span = a.querySelector('.pnp-tag-en');
      if (!span) { span = el('span', 'pnp-tag-en'); a.appendChild(span); }
      tagSlots.push({ t, span });
    }
    if (!tagSlots.length && data.tags.length) {
      const row = el('div', 'pnp-tags');
      for (const t of data.tags) {
        const s = el('span', null, '#' + t.tag);
        const span = el('span', 'pnp-tag-en');
        s.appendChild(span);
        row.appendChild(s);
        tagSlots.push({ t, span });
      }
      panel.appendChild(row);
    }
    const needMT = [];
    for (const slot of tagSlots) {
      const en = gloss[slot.t.tag] || slot.t.en;
      if (en) slot.span.textContent = en === slot.t.tag ? '' : en;
      else if (CJK.test(slot.t.tag)) needMT.push(slot);
    }

    async function doTranslate() {
      trBtn.disabled = true;
      trBtn.textContent = 'Translating…';
      try {
        if (data.desc && CJK.test(data.desc)) {
          desc.textContent = await translateText(data.desc);
          orig.style.display = '';
        }
        if (tocSubs.length) {
          const titles = data.toc.items.map((i) => i.title);
          const tr = await translateMany(titles);
          tr.forEach((s, i) => { if (CJK.test(titles[i])) tocSubs[i].textContent = '→ ' + s; });
        }
        if (needMT.length) {
          const tr = await translateMany(needMT.map((s) => s.t.tag));
          tr.forEach((s, i) => {
            needMT[i].span.textContent = '≈' + s;
            needMT[i].span.classList.add('pnp-mt');
            needMT[i].span.title = 'Machine guess (no Pixiv translation for this tag)';
          });
        }
        trBtn.remove();
      } catch (e) {
        trBtn.disabled = false;
        trBtn.textContent = 'Translate';
        const err = el('div', 'pnp-err', String(e.message || e));
        panel.appendChild(err);
      }
    }
    trBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); doTranslate(); });

    const hasCJK = CJK.test(data.desc) || needMT.length || (data.toc && data.toc.items.some((i) => CJK.test(i.title)));
    if (!hasCJK || settings.engine === 'off') trBtn.remove();
    else if (settings.autoTranslate) doTranslate();
  }

  const lazyIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      lazyIO.unobserve(en.target);
      loadInto(en.target, en.target.dataset.pnpLazy, null);
    }
  }, { rootMargin: '200px' });

  function loadInto(panel, id, root) {
    panel.textContent = 'Loading…';
    getNovel(id).then(
      (data) => renderPanel(panel, Object.assign({ id }, data), root),
      (e) => { panel.textContent = ''; panel.appendChild(el('span', 'pnp-err', 'Could not load: ' + (e.message || e))); }
    );
  }

  // ---------------------------------------------------------------- card discovery
  function findCardRoot(a) {
    let best = a.parentElement;
    let node = a;
    for (let i = 0; i < 10 && node.parentElement && node.parentElement !== document.body; i++) {
      const p = node.parentElement;
      const ids = new Set([...p.querySelectorAll('a[href*="novel/show.php?id="]')].map((x) => idFrom(x.href)));
      if (ids.size > 1) break;
      best = p;
      node = p;
      if (p.tagName === 'LI') break;
    }
    return best;
  }

  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      io.unobserve(en.target);
      const root = en.target;
      const panel = root.querySelector(':scope > .pnp-panel');
      if (panel && !panel.dataset.loaded) { panel.dataset.loaded = '1'; loadInto(panel, root.dataset.pnpId, root); }
    }
  }, { rootMargin: '300px' });

  // hover popup for narrow cards (carousels, cover grids)
  let pop = null;
  let hoverTimer = null;
  function showPop(root, id) {
    hidePop();
    pop = el('div', 'pnp-pop');
    const bg = getComputedStyle(document.body).backgroundColor;
    pop.style.background = (!bg || bg === 'rgba(0, 0, 0, 0)' || bg === 'transparent') ? '#fff' : bg;
    pop.style.color = getComputedStyle(document.body).color;
    const panel = el('div', 'pnp-panel');
    pop.appendChild(panel);
    document.body.appendChild(pop);
    const r = root.getBoundingClientRect();
    const left = Math.min(Math.max(8, r.left), window.innerWidth - Math.min(420, window.innerWidth * 0.9) - 8);
    pop.style.left = left + 'px';
    if (r.bottom + 260 < window.innerHeight) pop.style.top = (r.bottom + 6) + 'px';
    else pop.style.bottom = (window.innerHeight - r.top + 6) + 'px';
    pop.addEventListener('mouseenter', () => clearTimeout(hoverTimer));
    pop.addEventListener('mouseleave', () => { hoverTimer = setTimeout(hidePop, 300); });
    loadInto(panel, id, null);
  }
  function hidePop() { if (pop) { pop.remove(); pop = null; } }

  const currentId = () => (location.pathname.startsWith('/novel/show.php') ? new URLSearchParams(location.search).get('id') : null);

  function scan() {
    const here = currentId();
    for (const a of document.querySelectorAll('a[href*="novel/show.php?id="]')) {
      if (a.closest('.pnp-panel, .pnp-pop, .pnp-modal-bg')) continue;
      const id = idFrom(a.href);
      if (!id || id === here) continue;
      const root = findCardRoot(a);
      if (!root || root === document.documentElement) continue;
      if (root.dataset.pnpId === id && (root.querySelector(':scope > .pnp-panel') || root.dataset.pnpHover)) continue;
      // a card React reused for a different novel: clean up
      if (root.dataset.pnpId && root.dataset.pnpId !== id) {
        root.querySelectorAll(':scope > .pnp-panel').forEach((p) => p.remove());
        delete root.dataset.pnpHover;
      }
      root.dataset.pnpId = id;

      const width = root.getBoundingClientRect().width;
      if (width && width < 300) {
        if (!root.dataset.pnpHover) {
          root.dataset.pnpHover = '1';
          root.addEventListener('mouseenter', () => {
            clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => showPop(root, root.dataset.pnpId), 450);
          });
          root.addEventListener('mouseleave', () => { clearTimeout(hoverTimer); hoverTimer = setTimeout(hidePop, 300); });
        }
        continue;
      }
      const panel = el('div', 'pnp-panel');
      panel.addEventListener('click', (e) => { if (e.target.closest('a')) return; e.stopPropagation(); });
      root.appendChild(panel);
      io.observe(root);
    }
  }

  let scanTimer = null;
  new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(scan, 300); })
    .observe(document.body, { childList: true, subtree: true });
  scan();

  // ---------------------------------------------------------------- settings dialog
  function rerenderAll() {
    glossaryList = null;
    document.querySelectorAll('.pnp-panel').forEach((p) => p.remove());
    document.querySelectorAll('.pnp-tag-en').forEach((s) => s.remove());
    document.querySelectorAll('[data-pnp-id]').forEach((r) => { delete r.dataset.pnpId; });
    scan();
  }

  function openSettings() {
    if (document.querySelector('.pnp-modal-bg')) return;
    const bg = el('div', 'pnp-modal-bg');
    const m = el('div', 'pnp-modal');
    bg.appendChild(m);
    m.appendChild(el('h3', null, 'Pixiv Novel Peek'));

    const engLabel = el('label', null, 'Translator: ');
    const eng = el('select');
    for (const [v, t] of [
      ['auto', "Chrome's built-in (free, on your device), else Google"],
      ['chrome', "Chrome's built-in only"],
      ['google', 'Google Translate (free)'],
      ['off', 'Off (original text only)'],
    ]) {
      const o = el('option', null, t);
      o.value = v;
      if (settings.engine === v) o.selected = true;
      eng.appendChild(o);
    }
    engLabel.appendChild(eng);
    m.appendChild(engLabel);

    const autoLabel = el('label');
    const auto = el('input');
    auto.type = 'checkbox';
    auto.checked = settings.autoTranslate;
    autoLabel.appendChild(auto);
    autoLabel.appendChild(document.createTextNode(' Translate automatically (otherwise click Translate on each card)'));
    m.appendChild(autoLabel);

    m.appendChild(el('div', null, 'Your names and terms, one per line (these win over everything else):'));
    const ta = el('textarea');
    ta.placeholder = '# example\n夏油傑 = Geto Suguru\n夢主 = reader-insert heroine\n腐向け = BL';
    ta.value = settings.glossary;
    m.appendChild(ta);
    m.appendChild(el('div', 'pnp-note',
      'Names are swapped in before translating, so the translator never guesses them. ' +
      Object.keys(learned).length + ' names have also been picked up automatically from Pixiv\'s own tag translations.'));

    const row = el('div', 'pnp-row');
    const clear = el('button', 'pnp-btn', 'Clear cache');
    const cancel = el('button', 'pnp-btn', 'Cancel');
    const save = el('button', 'pnp-btn', 'Save');
    row.append(clear, cancel, save);
    m.appendChild(row);

    const close = () => bg.remove();
    bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
    cancel.addEventListener('click', close);
    clear.addEventListener('click', () => {
      novelCache = {}; trCache = {};
      GM_setValue('novelCache', {}); GM_setValue('trCache', {});
      clear.textContent = 'Cleared';
    });
    save.addEventListener('click', () => {
      if (ta.value !== settings.glossary) settings.glossaryVer++;
      settings.engine = eng.value;
      settings.autoTranslate = auto.checked;
      settings.glossary = ta.value;
      saveSettings();
      close();
      rerenderAll();
    });
    document.body.appendChild(bg);
  }

  GM_registerMenuCommand('Settings', openSettings);
})();
