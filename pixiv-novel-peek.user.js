// ==UserScript==
// @name         Pixiv Novel Peek
// @namespace    pixiv-novel-peek
// @version      1.5.0
// @description  English tags with merged aliases across Pixiv, alias search, and descriptions plus contents lists on novel listings. Free translation (Chrome's built-in translator or Google), with your own name glossary.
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
    glossary: [            // "日本語 = English" one per line; "a | b | c = English" for many tags of one thing
      '# One character, many tags: list every variant on the left, separated by |',
      'イーシェン | 仪玄 | 儀玄 | Yixuan = Yixuan',
      'レミエール | レミエール・ダン | RemielleDan | Remielle | 蕾米埃尔 | ラミル = Remielle',
      '知更鸟 | ロビン | Robin = Robin',
    ].join('\n'),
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

  // Fandom shorthand that machine translation gets wrong. Used for exact tag
  // matches and 【bracket】 labels; entries of 3+ characters are also swapped
  // into titles and descriptions before translating.
  const BUILTIN_VER = 3;
  const BUILTIN = {
    // Japanese
    '腐向け': 'BL', '腐': 'BL', '夢小説': 'reader-insert', '夢': 'reader-insert', '夢主': 'reader-insert heroine',
    '名前変換': 'name-changeable reader-insert', '女体化': 'genderswap (to female)', '先天性女体化': 'born-female genderswap',
    'にょた': 'genderswap (to female)', '男体化': 'genderswap (to male)', '現パロ': 'modern AU', '学パロ': 'school AU',
    '転生パロ': 'reincarnation AU', '転生': 'reincarnation', 'パロ': 'AU', '死ネタ': 'character death',
    '年齢操作': 'age-swap', '幼児化': 'de-aged', '記憶喪失': 'amnesia', '捏造': 'headcanon', '捏造設定': 'headcanon worldbuilding',
    '自己解釈': 'personal interpretation', '片思い': 'one-sided love', '片想い': 'one-sided love', '両片思い': 'mutual pining',
    '両片想い': 'mutual pining', '両想い': 'mutual love', '付き合ってない': 'not dating', '付き合ってる': 'dating',
    'オメガバース': 'omegaverse', '獣化': 'animal transformation', '擬人化': 'humanized', 'モブ': 'mob (side character)',
    '左右固定': 'fixed top/bottom', 'リバ': 'switch (reversible pairing)', '総受け': 'everyone × character',
    '短編': 'short story', '短編集': 'short story collection', '長編': 'long story', '中編': 'medium-length story',
    '連載': 'serialized', '完結': 'complete', '未完': 'unfinished', '再録': 'reprint', 'ログ': 'log (collected short posts)',
    'まとめ': 'compilation', '詰め合わせ': 'assortment', '小話': 'short piece', '加筆修正': 'revised',
    '前編': 'part 1', '後編': 'final part', '番外編': 'side story', '本編': 'main story', '書き下ろし': 'new content',
    'サンプル': 'sample', '新刊': 'new book', '既刊': 'previous book', '進捗': 'WIP', '続き': 'continuation',
    'ハピエン': 'happy ending', 'メリバ': 'bittersweet ending', 'バドエン': 'bad ending', '救済': 'fix-it',
    '闇堕ち': 'corruption arc', 'ヤンデレ': 'yandere', 'ツンデレ': 'tsundere', '溺愛': 'doting', '執着': 'obsessive',
    '監禁': 'confinement', '嫉妬': 'jealousy', 'すれ違い': 'misunderstandings', 'ギャグ': 'comedy', 'シリアス': 'serious',
    '甘々': 'sweet', '切ない': 'bittersweet', 'ほのぼの': 'slice of life', 'ハッピーエンド': 'happy ending',
    'クロスオーバー': 'crossover', 'オリジナル': 'original', 'オリキャラ': 'OC', '二次創作': 'fanfic',
    // Chinese
    '同人': 'fanfic', '原创': 'original', '短篇': 'short story', '合集': 'collection', '完结': 'complete', '连载': 'serialized',
    '番外': 'side story', '现pa': 'modern AU', '校园pa': 'school AU', '性转': 'genderswap', '年下': 'younger partner',
    '年上': 'older partner', '双向暗恋': 'mutual pining', '暗恋': 'secret crush', '刀': 'angst', '糖': 'fluff',
    '甜文': 'fluff', '虐': 'angst', '梦向': 'reader-insert', '梦女': 'reader-insert', '女主': 'female lead',
    '男主': 'male lead', '乙女向': 'otome', '中篇': 'medium-length story', '长篇': 'long story', '一发完': 'oneshot',
    '破镜重圆': 'reunion', '先婚后爱': 'marriage first, love later', '追妻火葬场': 'groveling', '欢喜冤家': 'bickering lovers',
  };

  // Games and franchises that Pixiv tags under several names.
  const GROUPS = {
    'Honkai: Star Rail': ['崩壊：スターレイル', '崩壊:スターレイル', '崩壊スターレイル', 'スターレイル', '崩スタ', 'スタレ',
      '崩坏：星穹铁道', '崩坏:星穹铁道', '崩坏星穹铁道', '星穹铁道', '星铁', '崩壞：星穹鐵道', '星穹鐵道', 'Honkai: Star Rail', 'HSR'],
    'Zenless Zone Zero': ['ゼンレスゾーンゼロ', 'ゼンゼロ', '绝区零', '絕區零', 'Zenless Zone Zero', 'ZZZ'],
    'Genshin Impact': ['原神', 'Genshin Impact', 'Genshin'],
    'Blue Archive': ['ブルーアーカイブ', 'ブルアカ', '碧蓝档案', '蔚蓝档案', '蔚藍檔案', 'Blue Archive'],
    'Wuthering Waves': ['鳴潮', '鸣潮', 'Wuthering Waves'],
    'Honkai Impact 3rd': ['崩壊3rd', '崩坏3', '崩坏三', '崩壞3rd', 'Honkai Impact 3rd'],
    'Arknights': ['アークナイツ', 'アクナイ', '明日方舟', 'Arknights'],
    'Umamusume': ['ウマ娘', 'ウマ娘プリティーダービー', '赛马娘', '賽馬娘', 'Umamusume'],
    'Fate/Grand Order': ['FGO', 'Fate/GrandOrder', 'Fate/Grand Order', '命运冠位指定'],
    'Jujutsu Kaisen': ['呪術廻戦', '咒术回战', '咒術迴戰', 'Jujutsu Kaisen'],
    'Project Sekai': ['プロセカ', 'プロジェクトセカイ', '世界计划', 'Project Sekai'],
  };
  for (const [canon, aliases] of Object.entries(GROUPS)) for (const a of aliases) BUILTIN[a] = canon;

  // "Remielle Dan", "RemielleDan" and "remielle dan" all compare equal
  const normKey = (s) => String(s).toLowerCase().replace(/[\s・·:：_\-－.]/g, '');
  let normIndex = null; // normKey -> canonical display name
  function getNormIndex() {
    if (!normIndex) {
      normIndex = new Map();
      const add = (k, v) => { if (!normIndex.has(normKey(k))) normIndex.set(normKey(k), v); };
      for (const [k, v] of Object.entries(parseUserGlossary())) add(k, v);
      for (const [k, v] of Object.entries(learned)) add(k, v);
      for (const [k, v] of Object.entries(BUILTIN)) add(k, v);
      for (const v of new Set([...Object.values(learned), ...Object.values(BUILTIN)])) add(v, v);
    }
    return normIndex;
  }

  function parseUserGlossary() {
    const map = {};
    for (const line of settings.glossary.split('\n')) {
      const m = line.match(/^\s*(.+?)\s*(?:=|→|->|\t)\s*(.+?)\s*$/);
      if (!m || m[1].startsWith('#')) continue;
      for (const alias of m[1].split(/\s*[|｜]\s*/)) if (alias) map[alias] = m[2];
      map[m[2]] = m[2];
    }
    return map;
  }
  // Only these built-in terms are swapped into running text: nouns that can't
  // be part of a longer verb or adjective (まとめ would break まとめました).
  const TEXT_SAFE = new Set(['腐向け', '夢小説', '名前変換', '女体化', '先天性女体化', '男体化', '現パロ', '学パロ',
    '転生パロ', '死ネタ', '年齢操作', '幼児化', '記憶喪失', '捏造設定', '自己解釈', '両片思い', '両片想い', 'オメガバース',
    '左右固定', '短編集', '加筆修正', '番外編', '書き下ろし', 'ハピエン', 'メリバ', 'バドエン', 'オリキャラ', '二次創作',
    '双向暗恋', '一发完', '破镜重圆', '先婚后爱', '追妻火葬场']);
  const PURE_HIRAGANA = /^[\u3040-\u309f]+$/;
  function combinedGlossary() {
    const out = {};
    for (const k of TEXT_SAFE) out[k] = BUILTIN[k];
    for (const [k, v] of Object.entries(learned)) {
      // learned tags are mostly names; skip plain words that could sit inside a sentence
      if (PURE_HIRAGANA.test(k) || (BUILTIN[k] && !TEXT_SAFE.has(k))) continue;
      out[k] = v;
    }
    return Object.assign(out, parseUserGlossary()); // yours always wins
  }
  // exact term lookup for tags and bracket labels
  function lookupTerm(term, pixivEn) {
    const t = term.trim();
    const user = parseUserGlossary();
    if (user[t]) return user[t];
    const viaUser = getNormIndex().get(normKey(t));
    if (viaUser && Object.values(user).includes(viaUser)) return viaUser;
    return pixivEn || learned[t] || BUILTIN[t] || viaUser || null;
  }

  // The English name a tag stands for, or null if nothing knows it.
  // ロビン(スターレイル) -> "Robin (Honkai: Star Rail)"
  function canonicalTag(tag, pixivEn) {
    const direct = lookupTerm(tag, pixivEn);
    if (direct) return direct;
    const m = tag.match(/^(.+?)\s*[（(]([^）)]+)[）)]$/);
    if (m) {
      const base = lookupTerm(m[1]);
      if (base) return base + ' (' + (lookupTerm(m[2]) || m[2]) + ')';
    }
    return null;
  }
  const groupKey = (en) => normKey(en.replace(/\s*\([^)]*\)$/, ''));

  // Titles: 【R18】【五悠】 style labels are looked up/translated one by one,
  // then the rest of the title goes through the glossary and the translator.
  const LABEL_RE = /【([^】]*)】|［([^］]*)］|\[([^\]]*)\]/g;
  async function translateTitle(title) {
    if (!title || !CJK.test(title)) return title;
    const labels = [];
    const rest = title.replace(LABEL_RE, (m, a, b, c) => { labels.push((a || b || c || '').trim()); return ' '; }).trim();
    const outLabels = [];
    for (const lab of labels) {
      const parts = lab.split(/\s*[/／・,，、]\s*/).filter(Boolean);
      const tr = [];
      for (const part of parts) tr.push(lookupTerm(part) || (CJK.test(part) ? await translateText(part) : part));
      outLabels.push('[' + tr.join(' / ') + ']');
    }
    const main = rest ? await translateText(rest) : '';
    return (outLabels.join(' ') + ' ' + main).trim();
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
    if (changed) { glossaryList = null; normIndex = null; scheduleSave(); }
  }

  // Pixiv's search and work data carry "tagTranslation" maps like
  //   { "イーシェン": { en: "Yixuan", zh: "仪玄", zh_tw: "儀玄", romaji: "..." } }
  // The zh / zh_tw entries are usually the Chinese tags for the same thing,
  // so they get the same English name: that's how unseen aliases link up.
  function learnFromAny(obj, depth = 0) {
    if (!obj || typeof obj !== 'object' || depth > 8) return;
    if (Array.isArray(obj)) {
      for (const x of obj) {
        if (x && typeof x === 'object' && typeof x.tag === 'string' && x.translation && x.translation.en) {
          learnFromTags([{ tag: x.tag, en: x.translation.en }]);
        } else learnFromAny(x, depth + 1);
      }
      return;
    }
    for (const [k, v] of Object.entries(obj)) {
      if (k === 'tagTranslation' && v && typeof v === 'object' && !Array.isArray(v)) {
        const pairs = [];
        for (const [tag, tr] of Object.entries(v)) {
          if (!tr || !tr.en || CJK.test(tr.en)) continue;
          pairs.push({ tag, en: tr.en });
          for (const alt of [tr.zh, tr.zh_tw]) if (alt && CJK.test(alt)) pairs.push({ tag: alt, en: tr.en });
        }
        learnFromTags(pairs);
      } else if (v && typeof v === 'object') learnFromAny(v, depth + 1);
    }
  }

  // Watch the page's own requests to Pixiv's data API.
  try {
    const origFetch = W.fetch;
    if (origFetch && !W.__pnpWrapped) {
      W.__pnpWrapped = true;
      W.fetch = function (input, init) {
        const p = origFetch.apply(this, arguments);
        try {
          const url = typeof input === 'string' ? input : (input && input.url) || '';
          if (url.includes('/ajax/')) {
            p.then((r) => r.clone().json()).then((j) => learnFromAny(j)).catch(() => {});
          }
        } catch (e) { /* ignore */ }
        return p;
      };
    }
  } catch (e) { /* page fetch not reachable; learning from our own requests still works */ }
  // ... and the data embedded in the first page load
  setTimeout(() => {
    for (const sel of ['#meta-preload-data', '#__NEXT_DATA__']) {
      const n = document.querySelector(sel);
      if (!n) continue;
      try { learnFromAny(JSON.parse(n.getAttribute('content') || n.textContent)); } catch (e) { /* ignore */ }
    }
  }, 0);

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
    const key = settings.engine + '|' + settings.glossaryVer + '.' + BUILTIN_VER + '|' + text;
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
      learnFromAny(b);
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
  .pnp-dup{opacity:.4}
  .pnp-alias{opacity:.55;font-size:.9em;margin-left:4px}
  .pnp-alias::before{content:'= '}
  .pnp-tags{margin-top:4px;display:flex;flex-wrap:wrap;gap:4px 10px}
  .pnp-btn{cursor:pointer;border:1px solid rgba(127,127,127,.4);background:transparent;color:inherit;border-radius:4px;
    padding:0 6px;font-size:11px;line-height:18px}
  .pnp-gear{margin-left:auto}
  .pnp-err{color:#e0413a}
  .pnp-title{font-weight:700;margin-bottom:2px}
  .pnp-title a{color:inherit;word-break:break-word}
  .pnp-title-tr{font-weight:600;opacity:.9}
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
  .pnp-search-in{width:100%;box-sizing:border-box;font-size:14px;padding:6px;margin:8px 0 4px}
  .pnp-modal .pnp-search-q{height:90px}
  .pnp-fams{margin-bottom:8px}
  .pnp-add{cursor:pointer;border:1px solid rgba(127,127,127,.5);background:transparent;color:inherit;border-radius:50%;
    width:16px;height:16px;line-height:13px;font-size:12px;padding:0;margin:0 4px 0 2px;vertical-align:middle;opacity:.55}
  .pnp-add:hover{opacity:1;border-color:#0096fa;color:#0096fa}
  .pnp-addmenu{position:fixed;z-index:2147483500;display:flex;flex-direction:column;gap:5px;padding:10px;border-radius:8px;
    box-shadow:0 6px 24px rgba(0,0,0,.35);width:280px;font-size:12px}
  .pnp-addmenu .pnp-btn{text-align:left;line-height:22px;font-size:12px}
  .pnp-addmenu-h{font-weight:700}
  .pnp-search-btn{position:fixed;right:14px;bottom:14px;z-index:2147483000;background:#0096fa;color:#fff;border:none;
    font-size:12px;line-height:28px;padding:0 12px;border-radius:14px;box-shadow:0 2px 8px rgba(0,0,0,.3)}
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

    // Title: always show the translation; show the full original when the
    // card has none (popups, linked novels) or cuts it off.
    const h = el('div', 'pnp-title');
    const titleTr = el('div', 'pnp-title-tr');
    const cardTitle = root ? findTitleEl(root, data.title) : null;
    if (cardTitle) cardTitle.title = data.title; // hover the card title for the full text
    if (!cardTitle || isTruncated(cardTitle)) {
      const a = el('a', null, data.title);
      a.href = '/novel/show.php?id=' + data.id;
      a.target = '_blank';
      h.appendChild(a);
    }
    h.appendChild(titleTr);
    panel.insertBefore(h, meta);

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
      tagSlots.push({ t, span, host: a, list: false });
    }
    if (!tagSlots.length && data.tags.length) {
      const row = el('div', 'pnp-tags');
      for (const t of data.tags) {
        const s = el('span', null, '#' + t.tag);
        const span = el('span', 'pnp-tag-en');
        s.appendChild(span);
        row.appendChild(s);
        tagSlots.push({ t, span, host: s, list: true });
      }
      panel.appendChild(row);
    }
    // Tags naming the same character or game are merged: the first one shows
    // the shared name, the rest are dimmed (on cards) or folded in (in lists).
    void gloss;
    const needMT = [];
    const heads = new Map();
    for (const slot of tagSlots) {
      const en = canonicalTag(slot.t.tag, slot.t.en);
      if (!en) {
        if (CJK.test(slot.t.tag)) needMT.push(slot);
        continue;
      }
      const key = groupKey(en);
      const head = heads.get(key);
      if (!head) {
        heads.set(key, slot);
        slot.span.textContent = en === slot.t.tag ? '' : en;
        continue;
      }
      slot.span.textContent = '';
      if (slot.list) {
        let alias = head.host.querySelector('.pnp-alias');
        if (!alias) { alias = el('span', 'pnp-alias'); head.host.appendChild(alias); }
        alias.textContent += (alias.textContent ? ' · ' : '') + slot.t.tag;
        slot.host.remove();
      } else {
        slot.host.classList.add('pnp-dup');
        slot.host.title = 'Same as ' + (head.span.textContent || head.t.tag);
      }
    }

    async function doTranslate() {
      trBtn.disabled = true;
      trBtn.textContent = 'Translating…';
      try {
        if (CJK.test(data.title)) titleTr.textContent = '→ ' + await translateTitle(data.title);
        if (data.desc && CJK.test(data.desc)) {
          desc.textContent = await translateText(data.desc);
          orig.style.display = '';
        }
        if (tocSubs.length) {
          const titles = data.toc.items.map((i) => i.title);
          for (let i = 0; i < titles.length; i++) {
            if (CJK.test(titles[i])) tocSubs[i].textContent = '→ ' + await translateTitle(titles[i]);
          }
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

    const hasCJK = CJK.test(data.title) || CJK.test(data.desc) || needMT.length || (data.toc && data.toc.items.some((i) => CJK.test(i.title)));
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

  function findTitleEl(root, title) {
    const head = title.slice(0, 6);
    let best = null;
    for (const e of root.querySelectorAll('a[href*="novel/show.php?id="], h1, h2, h3, h4')) {
      if (e.closest('.pnp-panel')) continue;
      const txt = e.textContent.trim();
      if (txt && head && txt.startsWith(head)) { best = e; break; }
    }
    return best;
  }
  function isTruncated(e) {
    for (const n of [e, ...e.querySelectorAll('*')]) {
      if (n.closest('.pnp-panel')) continue;
      if (n.scrollWidth > n.clientWidth + 1 || n.scrollHeight > n.clientHeight + 1) return true;
      if (/…$|\.\.\.$/.test(n.textContent.trim()) && n.children.length === 0) return true;
    }
    return false;
  }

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

  // English names + merging for tag links anywhere on Pixiv (artworks too).
  const mtQueue = new Map(); // tag -> [spans]
  let mtTimer = null;
  function scanTags() {
    const byBox = new Map();
    for (const a of document.querySelectorAll('a[href*="/tags/"]')) {
      if (a.dataset.pnpTag || a.closest('.pnp-panel, .pnp-modal-bg, .pnp-pop')) continue;
      if (a.querySelector('.pnp-tag-en')) { a.dataset.pnpTag = '1'; continue; }
      const tag = tagFromHref(a.getAttribute('href'));
      if (!tag || /\s/.test(tag)) continue; // multi-word searches, not tags
      const text = a.textContent.replace(/^#/, '').trim();
      if (!text || !text.includes(tag.slice(0, Math.min(tag.length, 4)))) continue; // image links etc.
      a.dataset.pnpTag = '1';
      const span = el('span', 'pnp-tag-en');
      a.appendChild(span);
      const en = canonicalTag(tag);
      if (en) {
        if (en !== tag) span.textContent = en;
        const box = (a.parentElement && a.parentElement.parentElement) || a.parentElement;
        const key = groupKey(en);
        if (!byBox.has(box)) byBox.set(box, new Map());
        const seen = byBox.get(box);
        if (seen.has(key)) {
          span.textContent = '';
          a.classList.add('pnp-dup');
          a.title = 'Same as ' + seen.get(key);
        } else seen.set(key, en);
      } else if (CJK.test(tag) && settings.engine !== 'off' && settings.autoTranslate) {
        if (!mtQueue.has(tag)) mtQueue.set(tag, []);
        mtQueue.get(tag).push(span);
      }
    }
    if (mtQueue.size) { clearTimeout(mtTimer); mtTimer = setTimeout(flushTagMT, 600); }
  }
  async function flushTagMT() {
    const batch = [...mtQueue.entries()].slice(0, 40);
    for (const [tag] of batch) mtQueue.delete(tag);
    try {
      const tr = await translateMany(batch.map(([tag]) => tag));
      batch.forEach(([, spans], i) => spans.forEach((sp) => {
        sp.textContent = '≈' + tr[i];
        sp.classList.add('pnp-mt');
        sp.title = 'Machine guess (no Pixiv translation for this tag)';
      }));
    } catch (e) { /* leave untranslated */ }
    if (mtQueue.size) mtTimer = setTimeout(flushTagMT, 600);
  }

  let scanTimer = null;
  new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(() => { scan(); scanTags(); }, 300); })
    .observe(document.body, { childList: true, subtree: true });
  scan();
  scanTags();

  // ---------------------------------------------------------------- settings dialog
  function rerenderAll() {
    glossaryList = null;
    normIndex = null;
    document.querySelectorAll('.pnp-panel').forEach((p) => p.remove());
    document.querySelectorAll('.pnp-tag-en').forEach((s) => s.remove());
    document.querySelectorAll('[data-pnp-tag]').forEach((a) => { delete a.dataset.pnpTag; a.classList.remove('pnp-dup'); });
    document.querySelectorAll('[data-pnp-id]').forEach((r) => { delete r.dataset.pnpId; });
    scan();
    scanTags();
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

    m.appendChild(el('div', null, 'Your names and terms, one per line (these win over everything else). ' +
      'Put several tags for the same character on one line with | between them, and they will be merged on cards:'));
    const ta = el('textarea');
    ta.placeholder = '# examples\n夏油傑 = Geto Suguru\nイーシェン | 仪玄 | 儀玄 = Yixuan';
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

  // ---------------------------------------------------------------- alias search
  // Every tag known to mean the same thing as `term`: your glossary lines,
  // names picked up from Pixiv's tag translations, and the built-in groups.
  function aliasesFor(term) {
    const t = term.trim();
    const canon = canonicalTag(t) || t;
    const key = groupKey(canon);
    const out = new Set([t]);
    const consider = (k, v) => { if (groupKey(v) === key) out.add(k); };
    for (const [k, v] of Object.entries(parseUserGlossary())) consider(k, v);
    for (const [k, v] of Object.entries(learned)) consider(k, v);
    for (const [k, v] of Object.entries(BUILTIN)) consider(k, v);
    out.add(canon);
    // Pixiv tags can't contain spaces: "Honkai: Star Rail" -> "HonkaiStarRail"
    const cleaned = new Map(); // Pixiv search ignores letter case
    for (const a of out) {
      const c = a.replace(/[\s:：]+/g, '');
      if (c && !cleaned.has(c.toLowerCase())) cleaned.set(c.toLowerCase(), c);
    }
    return { canon, aliases: [...cleaned.values()] };
  }
  function buildQuery(input) {
    const families = input.split(/[,，、+]/).map((x) => x.trim()).filter(Boolean);
    const parts = families.map((f) => {
      if (/^-/.test(f)) { // "-term": exclude every alias
        return aliasesFor(f.slice(1)).aliases.map((a) => '-' + a).join(' ');
      }
      const al = aliasesFor(f).aliases;
      return al.length > 1 ? '(' + al.join(' OR ') + ')' : al[0];
    });
    return parts.join(' ');
  }

  function openSearch() {
    if (document.querySelector('.pnp-modal-bg')) return;
    const bg = el('div', 'pnp-modal-bg');
    const m = el('div', 'pnp-modal');
    bg.appendChild(m);
    m.appendChild(el('h3', null, 'Alias search'));
    m.appendChild(el('div', null, 'Names to search for, separated by commas. Each name matches any of its aliases; ' +
      'every name must match. Put - in front of a name to exclude it. Example: Yixuan, ZZZ, -BL'));
    const inp = el('input', 'pnp-search-in');
    inp.type = 'text';
    inp.value = GM_getValue('lastSearch', '');
    m.appendChild(inp);
    const fam = el('div', 'pnp-note pnp-fams');
    m.appendChild(fam);
    m.appendChild(el('div', null, 'Pixiv query (you can edit it):'));
    const q = el('textarea', 'pnp-search-q');
    m.appendChild(q);
    const row = el('div', 'pnp-row');
    const cancel = el('button', 'pnp-btn', 'Cancel');
    const where = el('select');
    for (const [v, t] of [['novels', 'Novels'], ['artworks', 'Illustrations & manga'], ['', 'Everything']]) {
      const o = el('option', null, t);
      o.value = v;
      if (GM_getValue('searchWhere', 'novels') === v) o.selected = true;
      where.appendChild(o);
    }
    const more = el('button', 'pnp-btn', 'Find more aliases');
    more.title = 'Ask Pixiv which related tags translate to the same name';
    const go = el('button', 'pnp-btn', 'Search');
    row.append(more, where, cancel, go);
    m.appendChild(row);

    const update = () => {
      q.value = buildQuery(inp.value);
      fam.textContent = inp.value.split(/[,，、+]/).map((x) => x.trim()).filter(Boolean).map((f) => {
        const neg = f.startsWith('-');
        const r = aliasesFor(neg ? f.slice(1) : f);
        return (neg ? 'not ' : '') + r.canon + ': ' + r.aliases.length + ' tag' + (r.aliases.length === 1 ? '' : 's');
      }).join('  ·  ');
    };
    inp.addEventListener('input', update);
    update();
    const close = () => bg.remove();
    bg.addEventListener('click', (e) => { if (e.target === bg) close(); });
    cancel.addEventListener('click', close);
    const run = () => {
      const query = q.value.trim();
      if (!query) return;
      GM_setValue('lastSearch', inp.value);
      GM_setValue('searchWhere', where.value);
      location.href = '/tags/' + encodeURIComponent(query) + (where.value ? '/' + where.value : '');
    };
    go.addEventListener('click', run);
    more.addEventListener('click', async () => {
      more.disabled = true;
      more.textContent = 'Asking Pixiv…';
      const families = inp.value.split(/[,，、+]/).map((x) => x.replace(/^-/, '').trim()).filter(Boolean);
      for (const f of families) {
        // look up the family's CJK spellings; their search data lists related tags with translations
        const probes = aliasesFor(f).aliases.filter((a) => CJK.test(a)).slice(0, 3);
        if (!probes.length) probes.push(f);
        for (const probe of probes) {
          try {
            const r = await enqueue(() => fetch('/ajax/search/novels/' + encodeURIComponent(probe) +
              '?word=' + encodeURIComponent(probe) + '&order=date_d&mode=all&p=1&s_mode=s_tag', { credentials: 'include' }));
            learnFromAny(await r.json());
          } catch (e) { /* keep going */ }
        }
      }
      more.disabled = false;
      more.textContent = 'Find more aliases';
      update();
    });
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') run(); });
    document.body.appendChild(bg);
    inp.focus();
  }

  // ---------------------------------------------------------------- "+" on search pages
  // Turns "(a OR b) c -d" into [{neg:false, terms:[a,b]}, {neg:false, terms:[c]}, {neg:true, terms:[d]}] and back.
  function parseQuery(q) {
    const fams = [];
    const re = /(-?)\(([^)]*)\)|(\S+)/g;
    let m;
    while ((m = re.exec(q))) {
      if (m[2] != null) {
        fams.push({ neg: !!m[1], terms: m[2].split(/\s+OR\s+|\s+or\s+/).map((x) => x.trim()).filter(Boolean) });
      } else if (m[3] !== 'OR') {
        const neg = m[3].startsWith('-');
        fams.push({ neg, terms: [neg ? m[3].slice(1) : m[3]] });
      }
    }
    return fams;
  }
  function serializeQuery(fams) {
    const parts = [];
    for (const f of fams) {
      if (f.neg) for (const t of f.terms) parts.push('-' + t);
      else parts.push(f.terms.length > 1 ? '(' + f.terms.join(' OR ') + ')' : f.terms[0]);
    }
    return parts.join(' ');
  }
  function currentSearch() {
    const m = location.pathname.match(/^\/tags\/([^/]+)(\/[^/]*)?/);
    if (!m) return null;
    try { return { query: decodeURIComponent(m[1]), section: m[2] || '' }; } catch (e) { return null; }
  }
  function goSearch(query, section) {
    location.href = '/tags/' + encodeURIComponent(query) + (section || '') + location.search;
  }
  function rememberAlias(tag, fam) {
    const canon = canonicalTag(fam.terms[0]) || fam.terms.find((t) => !CJK.test(t)) || fam.terms[0];
    if (canonicalTag(tag) === canon) return;
    settings.glossary = settings.glossary.replace(/\s*$/, '') + '\n' + tag + ' = ' + canon;
    settings.glossaryVer++;
    saveSettings();
    glossaryList = null;
    normIndex = null;
  }

  let addMenu = null;
  function closeAddMenu() { if (addMenu) { addMenu.remove(); addMenu = null; } }
  document.addEventListener('click', (e) => { if (addMenu && !addMenu.contains(e.target) && !e.target.closest('.pnp-add')) closeAddMenu(); });

  function openAddMenu(btn, tag) {
    closeAddMenu();
    const cur = currentSearch();
    if (!cur) return;
    const fams = parseQuery(cur.query);
    addMenu = el('div', 'pnp-addmenu');
    const bgc = getComputedStyle(document.body).backgroundColor;
    addMenu.style.background = (!bgc || bgc === 'rgba(0, 0, 0, 0)') ? '#fff' : bgc;
    addMenu.style.color = getComputedStyle(document.body).color;
    addMenu.appendChild(el('div', 'pnp-addmenu-h', tag));
    const remLabel = el('label', 'pnp-note');
    const rem = el('input');
    rem.type = 'checkbox';
    rem.checked = true;
    remLabel.append(rem, document.createTextNode(' Remember as an alias (for alias search and merging)'));
    fams.forEach((f, i) => {
      if (f.neg) return;
      const name = canonicalTag(f.terms[0]) || f.terms[0];
      const b = el('button', 'pnp-btn', 'OR with ' + name + (f.terms.length > 1 ? ' (' + f.terms.length + ' tags)' : ''));
      b.addEventListener('click', () => {
        if (rem.checked) rememberAlias(tag, f);
        fams[i].terms.push(tag);
        goSearch(serializeQuery(fams), cur.section);
      });
      addMenu.appendChild(b);
    });
    const andBtn = el('button', 'pnp-btn', 'Add as a new required term');
    andBtn.addEventListener('click', () => { fams.push({ neg: false, terms: [tag] }); goSearch(serializeQuery(fams), cur.section); });
    const notBtn = el('button', 'pnp-btn', 'Exclude');
    notBtn.addEventListener('click', () => { fams.push({ neg: true, terms: [tag] }); goSearch(serializeQuery(fams), cur.section); });
    addMenu.append(andBtn, notBtn, remLabel);
    document.body.appendChild(addMenu);
    const r = btn.getBoundingClientRect();
    addMenu.style.left = Math.min(r.left, window.innerWidth - 300) + 'px';
    addMenu.style.top = (r.bottom + 4) + 'px';
  }

  function scanAddButtons() {
    const cur = currentSearch();
    if (!cur) return;
    const inQuery = new Set(parseQuery(cur.query).flatMap((f) => f.terms.map((t) => t.toLowerCase())));
    for (const a of document.querySelectorAll('a[href*="/tags/"]')) {
      if (a.dataset.pnpAdd || a.closest('.pnp-panel, .pnp-modal-bg, .pnp-pop, .pnp-addmenu')) continue;
      const tag = tagFromHref(a.getAttribute('href'));
      if (!tag || /\s/.test(tag) || inQuery.has(tag.toLowerCase())) continue;
      if (!a.textContent.trim()) continue;
      a.dataset.pnpAdd = '1';
      const b = el('button', 'pnp-add', '+');
      b.title = 'Add "' + tag + '" to this search';
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openAddMenu(b, tag); });
      a.insertAdjacentElement('afterend', b);
    }
  }
  new MutationObserver(() => { clearTimeout(scanAddButtons.t); scanAddButtons.t = setTimeout(scanAddButtons, 350); })
    .observe(document.body, { childList: true, subtree: true });
  scanAddButtons();

  const searchBtn = el('button', 'pnp-btn pnp-search-btn', 'Alias search');
  searchBtn.addEventListener('click', openSearch);
  document.body.appendChild(searchBtn);

  GM_registerMenuCommand('Alias search', openSearch);
  GM_registerMenuCommand('Settings', openSettings);
})();
