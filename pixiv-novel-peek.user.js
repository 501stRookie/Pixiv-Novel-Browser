// ==UserScript==
// @name         Pixiv Novel Peek
// @namespace    pixiv-novel-peek
// @version      1.27.0
// @description  English tags with merged aliases across Pixiv, alias search, and descriptions plus contents lists on novel listings. Free translation (Chrome's built-in translator or Google), with your own name glossary.
// @match        https://www.pixiv.net/*
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_registerMenuCommand
// @grant        GM_openInTab
// @grant        unsafeWindow
// @connect      translate.googleapis.com
// @connect      localhost
// @connect      127.0.0.1
// @connect      *
// @run-at       document-idle
// ==/UserScript==

(function () {
  'use strict';

  const W = typeof unsafeWindow !== 'undefined' ? unsafeWindow : window;

  // ---------------------------------------------------------------- settings
  const DEFAULTS = {
    engine: 'chrome',      // chrome | auto (Chrome, Google as backup) | google | off
    engineVer: 2,
    autoTranslate: true,   // translate as soon as a card loads
    glossary: '',          // "日本語 = English" one per line (single names and terms)
    glossaryVer: 0,
    display: 'cards',      // cards: the script draws its own cards | card: info inside Pixiv's cards | hover: popup
    displayVer: 3,
    pixivView: false,      // show Pixiv's own list instead of the script's cards
    llm: {
      enabled: false,      // off unless you switch it on
      api: 'ollama',       // ollama | openai (LM Studio, llama.cpp, KoboldCpp, ...)
      url: 'http://localhost:11434',
      model: 'qwen2.5:7b',
      maxChars: 5000,      // story text per request; long works are read in parts of this size
      translate: true,     // also use it for translating titles, blurbs and tags
    },
  };
  const stored = GM_getValue('settings', {});
  const settings = Object.assign({}, DEFAULTS, stored);
  settings.llm = Object.assign({}, DEFAULTS.llm, stored.llm || {});
  if (stored.engineVer !== 2) { if (!stored.engine || stored.engine === 'auto') settings.engine = 'chrome'; settings.engineVer = 2; }
  if (stored.displayVer !== 3) { settings.display = 'cards'; settings.displayVer = 3; } // script-built cards by default
  const saveSettings = () => GM_setValue('settings', settings);

  // Saved groups: one character / game / anything, with every tag that means it.
  let groups = GM_getValue('groups', [
    { name: 'Yixuan', tags: ['イーシェン', '仪玄', '儀玄', 'Yixuan'] },
    { name: 'Remielle', tags: ['レミエール', 'レミエール・ダン', 'RemielleDan', 'Remielle', '蕾米埃尔', 'ラミル'] },
    { name: 'Robin', tags: ['知更鸟', 'ロビン', 'ロビン(スターレイル)', 'Robin'] },
    { name: 'Zenless Zone Zero', tags: ['ゼンレスゾーンゼロ', 'ゼンゼロ', '绝区零', '絕區零', 'ZZZ'] },
    { name: 'Honkai: Star Rail', tags: ['崩壊：スターレイル', 'スターレイル', '崩スタ', 'スタレ', '崩坏：星穹铁道', '星穹铁道', 'HSR'] },
  ]);
  function saveGroups() {
    groups = groups.filter((g) => g.name.trim() && g.tags.length);
    GM_setValue('groups', groups);
    settings.glossaryVer++;
    saveSettings();
    userGlossCache = null;
    glossaryList = null;
    normIndex = null;
  }
  function findGroupFor(terms) {
    const low = new Set(terms.map((t) => t.toLowerCase()));
    return groups.find((g) => low.has(g.name.toLowerCase()) || g.tags.some((t) => low.has(t.toLowerCase())));
  }

  // ---------------------------------------------------------------- caches
  const TTL = 7 * 24 * 3600 * 1000;
  const MAX_NOVELS = 3000;
  const MAX_TR = 6000;
  const MAX_CHARS = 3000000;      // total text kept per cache (summaries can be long)
  const MAX_LEARNED = 20000;      // names learned from Pixiv's tag translations
  let novelCache = GM_getValue('novelCache', {});
  let trCache = GM_getValue('trCache', {});
  let learned = GM_getValue('learnedNames', {}); // from Pixiv's own tag translations
  let saveTimer = null;

  // Drop expired entries, then the oldest until both the count and the total size fit.
  function prune(obj, max) {
    const now = Date.now();
    for (const k of Object.keys(obj)) if (!obj[k] || now - obj[k].t > TTL) delete obj[k];
    const keys = Object.keys(obj).sort((a, b) => obj[a].t - obj[b].t);
    const size = (k) => k.length + JSON.stringify(obj[k]).length;
    let total = 0;
    for (const k of keys) total += size(k);
    let i = 0;
    while (i < keys.length && (keys.length - i > max || total > MAX_CHARS)) {
      total -= size(keys[i]);
      delete obj[keys[i]];
      i++;
    }
  }
  function pruneLearned() {
    const keys = Object.keys(learned); // oldest first (insertion order)
    if (keys.length <= MAX_LEARNED) return;
    for (const k of keys.slice(0, keys.length - MAX_LEARNED)) delete learned[k];
    glossaryList = null;
    normIndex = null;
  }
  // Save only the caches that changed.
  const dirty = new Set();
  function scheduleSave(which) {
    if (which) dirty.add(which); else ['novel', 'tr', 'learned'].forEach((w) => dirty.add(w));
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      if (dirty.has('novel')) { prune(novelCache, MAX_NOVELS); GM_setValue('novelCache', novelCache); }
      if (dirty.has('tr')) { prune(trCache, MAX_TR); GM_setValue('trCache', trCache); }
      if (dirty.has('learned')) { pruneLearned(); GM_setValue('learnedNames', learned); }
      dirty.clear();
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

  let userGlossCache = null;
  function parseUserGlossary() {
    if (userGlossCache) return userGlossCache;
    const map = {};
    for (const line of settings.glossary.split('\n')) {
      const m = line.match(/^\s*(.+?)\s*(?:=|→|->|\t)\s*(.+?)\s*$/);
      if (!m || m[1].startsWith('#')) continue;
      for (const alias of m[1].split(/\s*[|｜]\s*/)) if (alias) map[alias] = m[2];
      map[m[2]] = m[2];
    }
    for (const g of groups) { // saved groups win
      for (const t of g.tags) map[t] = g.name;
      map[g.name] = g.name;
    }
    userGlossCache = map;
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
    const m = tag.match(/^(.+?)\s*[（(【]([^）)】]+)[）)】]$/);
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
  async function translateTitle(title, hint) {
    if (!title || !CJK.test(title)) return title;
    const labels = [];
    const rest = title.replace(LABEL_RE, (m, a, b, c) => { labels.push((a || b || c || '').trim()); return ' '; }).trim();
    const outLabels = [];
    for (const lab of labels) {
      const parts = lab.split(/\s*[/／・,，、]\s*/).filter(Boolean);
      const tr = [];
      for (const part of parts) tr.push(lookupTerm(part) || (CJK.test(part) ? await translateText(part, hint) : part));
      outLabels.push('[' + tr.join(' / ') + ']');
    }
    const main = rest ? await translateText(rest, hint) : '';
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
    if (changed) { glossaryList = null; normIndex = null; scheduleSave('learned'); }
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
  // Which language a piece of text is in: 'ja', 'zh' (Simplified), 'zh-Hant' (Traditional) or null.
  // Kana means Japanese. Kanji-only text is told apart by characters only one
  // writing system uses; if that's still unclear, `hint` (the novel's language) decides.
  // Each list holds characters that only that writing system uses (shared ones like 来, 時, 書 are left out).
  const ONLY_SIMP = new Set('这们说么个时发经过还让给关见现样实问书长门车东为从对开热爱难级战线边谁吗请谢话语读买卖钱银铁错觉电视乐亲爷妈兴应该虽带师顾颜脸负杀伤欢里妈');
  const ONLY_TRAD = new Set('這們說麼來會學發經沒讓關樣實點與從對戰邊嗎讀寫賣錢鐵覺樂媽應雖帶顏臉戀歡裡妳臺灣');
  const ONLY_JA = new Set('気広売読変様沢円駅図団歳労効戦権鉄関々〆込畑峠働辺楽薬険検験継続縦総徳');
  const ZH_PARTICLES = new Set('呢吧啊吗嗎嘛呀哦喔');
  function detectLang(text, hint) {
    if (!text || !CJK.test(text)) return null;
    if (KANA.test(text)) return 'ja';
    let simp = 0, trad = 0, ja = 0;
    let zh = 0;
    for (const ch of text) {
      if (ONLY_SIMP.has(ch)) simp++;
      if (ONLY_TRAD.has(ch)) trad++;
      if (ONLY_JA.has(ch)) ja++;
      if (ZH_PARTICLES.has(ch)) zh++;
    }
    if (ja > simp + trad + zh) return 'ja';
    if (simp > trad) return 'zh';
    if (trad > simp) return 'zh-Hant';
    if (zh) return hint === 'zh-Hant' ? 'zh-Hant' : 'zh';
    return hint || 'zh';
  }
  const strongLang = (text) => KANA.test(text) ||
    [...text].some((ch) => ONLY_SIMP.has(ch) || ONLY_TRAD.has(ch) || ONLY_JA.has(ch) || ZH_PARTICLES.has(ch));

  // Chrome's on-device language detector, when available, for text the rules above can't settle.
  let langDetector;
  function chromeDetector() {
    if (langDetector !== undefined) return langDetector;
    langDetector = (async () => {
      if (!('LanguageDetector' in W)) return null;
      const avail = await withTimeout(W.LanguageDetector.availability(), 5000);
      if (avail !== 'available') return null;
      return withTimeout(W.LanguageDetector.create(), 10000);
    })().catch(() => null);
    return langDetector;
  }
  async function langOf(text, hint) {
    const quick = detectLang(text, hint);
    if (!quick || strongLang(text) || (hint && text.length < 8)) return quick;
    try {
      const det = await chromeDetector();
      if (det) {
        const res = await withTimeout(det.detect(text), 3000);
        const top = res && res.find((r) => /^(ja|zh)/.test(r.detectedLanguage) && r.confidence > 0.5);
        if (top) return top.detectedLanguage === 'ja' ? 'ja' : (/Hant|TW|HK/i.test(top.detectedLanguage) ? 'zh-Hant' : 'zh');
      }
    } catch (e) { /* fall back to the rules */ }
    return quick;
  }
  const GOOGLE_LANG = { ja: 'ja', zh: 'zh-CN', 'zh-Hant': 'zh-TW' };

  const withTimeout = (p, ms) => Promise.race([p, new Promise((_, rej) => setTimeout(() => rej(new Error('timeout')), ms))]);

  // Chrome's built-in translator: on your computer, free, no limits. Each language needs a
  // one-time model download, which Chrome only allows from a click (see setupChromeTranslator).
  const CHROME_LANGS = ['ja', 'zh', 'zh-Hant'];
  const LANG_NAME = { ja: 'Japanese', zh: 'Simplified Chinese', 'zh-Hant': 'Traditional Chinese' };
  const hasChromeTranslator = () => { try { return 'Translator' in W; } catch (e) { return false; } };
  const NO_CHROME_MSG = "This browser doesn't have Chrome's built-in translator (it needs desktop Chrome 138 or newer). " +
    'Turn on the local LLM, or choose Google, in ⚙.';
  function needsSetup(lang) {
    const e = new Error("Chrome's translator needs a one-time download for " + (LANG_NAME[lang] || lang) +
      '. Use "Set up Chrome\'s translator" in the banner at the top.');
    e.code = 'PNP_SETUP';
    return e;
  }
  const chromeTranslators = {}; // language -> translator
  const chromeMissingAt = {};   // language -> when it was last found not downloaded
  async function chromeAvail(lang) {
    try { return await withTimeout(W.Translator.availability({ sourceLanguage: lang, targetLanguage: 'en' }), 5000); }
    catch (e) { return 'unavailable'; }
  }
  // A translator for `src`, only if its model is already downloaded (no prompt, no waiting).
  async function chromeTranslator(src) {
    if (!hasChromeTranslator()) return null;
    if (chromeTranslators[src]) return chromeTranslators[src];
    if (Date.now() - (chromeMissingAt[src] || 0) < 20000) return null;
    let lang = src;
    let avail = await chromeAvail(lang);
    if (avail === 'unavailable' && lang === 'zh-Hant') { lang = 'zh'; avail = await chromeAvail(lang); }
    if (avail !== 'available') { chromeMissingAt[src] = Date.now(); return null; }
    try {
      const tr = await withTimeout(W.Translator.create({ sourceLanguage: lang, targetLanguage: 'en' }), 15000);
      chromeTranslators[src] = tr;
      return tr;
    } catch (e) { chromeMissingAt[src] = Date.now(); return null; }
  }
  // Download the models. Must run from a click: the downloads start straight away.
  async function setupChromeTranslator(onProgress) {
    if (!hasChromeTranslator()) throw new Error(NO_CHROME_MSG);
    const results = await Promise.all(CHROME_LANGS.map((lang) => W.Translator.create({
      sourceLanguage: lang,
      targetLanguage: 'en',
      monitor(m) { m.addEventListener('downloadprogress', (e) => onProgress && onProgress(lang, e.loaded)); },
    }).then((tr) => ({ lang, tr }), (err) => ({ lang, err }))));
    for (const r of results) {
      delete chromeMissingAt[r.lang];
      if (r.tr) chromeTranslators[r.lang] = r.tr;
    }
    if (!results.some((r) => r.tr)) throw new Error("Chrome couldn't download its translator: " + errText(results[0].err));
    return results;
  }

  // One banner per page while the download is needed.
  let setupBanner = null;
  function showSetupBanner() {
    if (setupBanner || !hasChromeTranslator()) return;
    setupBanner = el('div', 'pnp-banner');
    const msg = el('span', null, "Translations use Chrome's built-in translator, which needs a one-time download " +
      '(Japanese and Chinese, on your computer, free).');
    const go = el('button', 'pnp-btn pnp-primary', "Set up Chrome's translator");
    const x = el('button', 'pnp-btn', '×');
    x.title = 'Hide';
    setupBanner.append(msg, go, x);
    x.addEventListener('click', () => { setupBanner.remove(); });
    go.addEventListener('click', async () => {
      go.disabled = true;
      const pct = {};
      const paint = () => { go.textContent = 'Downloading… ' + CHROME_LANGS.map((l) => (LANG_NAME[l] || l) + ' ' + Math.round((pct[l] || 0) * 100) + '%').join(', '); };
      paint();
      try {
        const res = await setupChromeTranslator((lang, frac) => { pct[lang] = frac; paint(); });
        const failed = res.filter((r) => !r.tr).map((r) => LANG_NAME[r.lang] || r.lang);
        msg.textContent = "Chrome's translator is ready." + (failed.length ? ' (Not available: ' + failed.join(', ') + ')' : '');
        go.remove();
        setTimeout(() => { if (setupBanner) setupBanner.remove(); }, 4000);
        rerenderAll();
      } catch (err) {
        go.disabled = false;
        go.textContent = 'Try again';
        msg.textContent = errText(err);
      }
    });
    document.body.appendChild(setupBanner);
  }

  // Turn whatever a failed request hands back into a sentence.
  function errText(e) {
    if (!e) return 'Unknown error';
    if (typeof e === 'string') return e;
    if (e.message) return e.message;
    if (e.status) return 'HTTP ' + e.status + (e.statusText ? ' ' + e.statusText : '');
    if (e.error) return String(e.error);
    try { return JSON.stringify(e).slice(0, 200); } catch (x) { return String(e); }
  }

  // When Google starts refusing (too many requests), stop asking it for 30 minutes,
  // in every tab, instead of retrying on every card.
  const BLOCK_MS = 30 * 60 * 1000;
  const googleBlockedUntil = () => Number(GM_getValue('googleBlockedUntil', 0)) || 0;
  function googleBlockedError() {
    const until = new Date(googleBlockedUntil()).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });
    return new Error('Google is limiting free translations right now, so they are paused until ' + until +
      ". Chrome's translator or the local LLM (⚙) keep working.");
  }
  function blockGoogle() { GM_setValue('googleBlockedUntil', Date.now() + BLOCK_MS); return googleBlockedError(); }

  function googleChunk(text, lang) {
    if (Date.now() < googleBlockedUntil()) return Promise.reject(googleBlockedError());
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method: 'GET',
        url: 'https://translate.googleapis.com/translate_a/single?client=gtx&sl=' + (GOOGLE_LANG[lang] || 'auto') +
          '&tl=en&dt=t&q=' + encodeURIComponent(text),
        timeout: 15000,
        redirect: 'manual', // Google's "unusual traffic" redirect is a block, not something to follow
        onload: (r) => {
          if (r.status === 429 || (r.status >= 300 && r.status < 400) || /\/sorry\//.test(r.finalUrl || '')) {
            reject(blockGoogle());
            return;
          }
          if (r.status !== 200) {
            reject(new Error('Google Translate answered HTTP ' + r.status +
              (r.status === 429 ? ' (too many requests; wait a while, or switch translator in ⚙)' : '')));
            return;
          }
          try {
            const j = JSON.parse(r.responseText);
            resolve(j[0].map((x) => x[0]).join(''));
          } catch (e) { reject(new Error('Google Translate sent back something unexpected')); }
        },
        onerror: (r) => reject(new Error('Could not reach Google Translate' + (r && r.status ? ' (HTTP ' + r.status + ')' : '') +
          '. Check that your userscript manager allowed translate.googleapis.com, and that nothing blocks it.')),
        ontimeout: () => reject(new Error('Google Translate timed out')),
      });
    });
  }
  async function googleTranslate(text, lang) {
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
    for (const c of chunks) out.push(c.trim() ? await googleChunk(c, lang) : c);
    return out.join('\n');
  }

  // ---------------------------------------------------------------- local LLM (Ollama, LM Studio, ...)
  const llmOn = () => settings.llm.enabled;
  let llmDownUntil = 0;
  let llmLastError = '';

  function gmJson(method, url, body, timeout) {
    return new Promise((resolve, reject) => {
      GM_xmlhttpRequest({
        method, url, timeout,
        headers: body ? { 'Content-Type': 'application/json' } : {},
        data: body ? JSON.stringify(body) : undefined,
        onload: (r) => {
          if (r.status === 403 && settings.llm.api === 'ollama') {
            reject(new Error('Ollama refused the request. Start Ollama with OLLAMA_ORIGINS=* set, then try again.'));
            return;
          }
          if (r.status < 200 || r.status >= 300) {
            reject(new Error('Local LLM answered HTTP ' + r.status + ': ' + String(r.responseText || '').slice(0, 160)));
            return;
          }
          try { resolve(JSON.parse(r.responseText)); } catch (e) { reject(new Error('Local LLM sent back something that isn\'t JSON')); }
        },
        onerror: () => reject(new Error("Can't reach the local LLM at " + settings.llm.url + '. Is it running?')),
        ontimeout: () => reject(new Error('The local LLM took too long to answer')),
      });
    });
  }

  let llmChain = Promise.resolve();
  function llmChat(system, user) {
    const run = async () => {
      const c = settings.llm;
      const base = c.url.replace(/\/+$/, '');
      const messages = [{ role: 'system', content: system }, { role: 'user', content: user }];
      let out;
      if (c.api === 'ollama') {
        const j = await gmJson('POST', base + '/api/chat',
          { model: c.model, messages, stream: false, options: { temperature: 0.2, num_ctx: 12288 } }, 240000);
        out = j.message && j.message.content;
      } else {
        const j = await gmJson('POST', base.replace(/\/v1$/, '') + '/v1/chat/completions',
          { model: c.model, messages, temperature: 0.2 }, 240000);
        out = j.choices && j.choices[0] && j.choices[0].message && j.choices[0].message.content;
      }
      if (!out) throw new Error('The local LLM returned an empty answer');
      return out.replace(/<think>[\s\S]*?<\/think>/g, '').trim();
    };
    const p = llmChain.then(run, run); // one request at a time
    llmChain = p.catch(() => {});
    return p;
  }
  async function llmModels() {
    const base = settings.llm.url.replace(/\/+$/, '');
    if (settings.llm.api === 'ollama') {
      const j = await gmJson('GET', base + '/api/tags', null, 8000);
      return (j.models || []).map((m) => m.name);
    }
    const j = await gmJson('GET', base.replace(/\/v1$/, '') + '/v1/models', null, 8000);
    return (j.data || []).map((m) => m.id);
  }

  // Names that appear in `text`, so the model uses them instead of guessing.
  function namesFor(text, extraTags) {
    const map = Object.assign({}, learned, parseUserGlossary());
    for (const t of extraTags || []) if (t.en) map[t.tag] = t.en;
    const out = [];
    for (const [jp, en] of Object.entries(map)) {
      if (jp.length >= 2 && CJK.test(jp) && text.includes(jp) && jp !== en) out.push(jp + ' = ' + en);
      if (out.length >= 60) break;
    }
    return out;
  }
  const LLM_RULES = 'You translate Japanese and Chinese fan fiction (titles, tags, blurbs, story text) into natural English. ' +
    'Use the given name list exactly. Names already written in English stay as they are. ' +
    'If you are not sure how a name is read, leave it in its original script instead of guessing.';

  async function llmTranslate(text) {
    const names = namesFor(text);
    const user = (names.length ? 'Names:\n' + names.join('\n') + '\n\n' : '') +
      'Translate into English. Keep the line breaks. Output only the translation.\n\n' + applyGlossary(text);
    return llmChat(LLM_RULES, user);
  }

  // hint: the language of the novel this text belongs to. force: use this language as is.
  async function translateText(text, hint, force) {
    if (!text || !CJK.test(text)) return text;
    const useLlm = llmOn() && settings.llm.translate && Date.now() > llmDownUntil;
    if (!useLlm && settings.engine === 'off') return text;
    const lang = useLlm ? '' : (force || await langOf(text, hint) || 'ja');
    const key = (useLlm ? 'llm:' + settings.llm.model : settings.engine + ':' + lang) + '|' + settings.glossaryVer + '.' + BUILTIN_VER + '|' + text;
    if (trCache[key]) return trCache[key].v;

    if (useLlm) {
      try {
        const out = await llmTranslate(text);
        trCache[key] = { v: out, t: Date.now() };
        scheduleSave('tr');
        return out;
      } catch (e) {
        llmDownUntil = Date.now() + 60000; // don't keep waiting on it; use the normal translator for a minute
        llmLastError = errText(e);
        if (settings.engine === 'off') throw e;
      }
    }

    const pre = applyGlossary(text);
    let out = null;
    if (settings.engine === 'auto' || settings.engine === 'chrome') {
      if (settings.engine === 'chrome' && !hasChromeTranslator()) throw new Error(NO_CHROME_MSG);
      const tr = await chromeTranslator(lang);
      if (tr) {
        try { out = await withTimeout(tr.translate(pre), 20000); } catch (e) { out = null; }
      }
      if (out == null && settings.engine === 'chrome') {
        showSetupBanner();
        throw needsSetup(lang);
      }
    }
    if (out == null) out = await googleTranslate(pre, lang); // only for "Google" and "Chrome, Google as backup"

    trCache[key] = { v: out, t: Date.now() };
    scheduleSave('tr');
    return out;
  }

  // ---------------------------------------------------------------- summaries (local LLM)
  async function getContent(id) {
    return enqueue(async () => {
      const r = await fetch('/ajax/novel/' + id, { credentials: 'include' });
      const j = await r.json();
      if (j.error) throw new Error(j.message || 'Pixiv returned an error');
      return j.body.content || '';
    });
  }
  function splitPieces(content, kind) {
    if (kind === 'chapters') {
      const parts = content.split(/\[chapter:\s*[^\]]*\]/);
      return parts.slice(countChars(parts[0]) > 200 ? 0 : 1);
    }
    if (kind === 'dividers') {
      const pieces = [];
      let cur = [];
      for (const line of content.split('\n')) {
        if (SEP_LINE.test(line.replace(/\s/g, ''))) { pieces.push(cur.join('\n')); cur = []; } else cur.push(line);
      }
      pieces.push(cur.join('\n'));
      return pieces.filter((p) => countChars(p) > 50);
    }
    return content.split('[newpage]').filter((p) => countChars(p) > 50);
  }
  const plain = (s) => cleanMarkup(s).replace(/\[newpage\]|\[chapter:[^\]]*\]/g, '').replace(/\n{3,}/g, '\n\n').trim();

  // Full plot summaries. The whole text is read in parts that fit the model:
  // each part gets detailed plot notes (with the story so far carried along),
  // then the notes become one beginning-to-end summary.
  const sumKey = (id) => 'sum2|' + id + '|' + settings.llm.model + '|' + settings.llm.maxChars + '|' + settings.glossaryVer;

  function chunkText(text, size) {
    const out = [];
    let cur = '';
    for (const para of text.split('\n')) {
      if (cur && cur.length + para.length + 1 > size) { out.push(cur); cur = ''; }
      if (para.length > size) { for (let i = 0; i < para.length; i += size) out.push(para.slice(i, i + size)); continue; }
      cur = cur ? cur + '\n' + para : para;
    }
    if (cur.trim()) out.push(cur);
    return out;
  }

  async function llmAsk(task, body, tags) {
    const names = namesFor(body, tags);
    const user = (names.length ? 'Names:\n' + names.join('\n') + '\n\n' : '') + task + ' Write in English.\n\n' + applyGlossary(body);
    return llmChat(LLM_RULES, user);
  }

  // One story's text -> full plot summary
  async function plotSummary(title, text, tags, ctl, label) {
    const chunks = chunkText(text, settings.llm.maxChars);
    if (!chunks.length) return '(no text)';
    const head = 'TITLE: ' + title + '\n';
    if (chunks.length === 1) {
      ctl.progress(label);
      return llmAsk('Write a full plot summary of this story from beginning to end: every major event in order, ' +
        'who does what and why, how the characters and their relationships change, and how it ends. Several paragraphs. ' +
        'Output only the summary.', head + '\nSTORY:\n' + chunks[0], tags);
    }
    const notes = [];
    for (let i = 0; i < chunks.length; i++) {
      ctl.check();
      ctl.progress(label + 'part ' + (i + 1) + ' of ' + chunks.length);
      const sofar = notes.join('\n').slice(-2500);
      notes.push(await llmAsk('This is part ' + (i + 1) + ' of ' + chunks.length + ' of a story. Write detailed plot notes ' +
        'for this part only: every significant event in order, who does what, and any change in relationships or situation. ' +
        'Use bullet points. Output only the notes.',
        head + (sofar ? '\nSTORY SO FAR (your earlier notes):\n' + sofar + '\n' : '') + '\nPART ' + (i + 1) + ':\n' + chunks[i], tags));
    }
    ctl.check();
    ctl.progress(label + 'writing the summary');
    return llmAsk('Below are plot notes covering a whole story, part by part. Write a full plot summary of the story from ' +
      'beginning to end in flowing paragraphs: every major event in order, the characters\' motives and how their ' +
      'relationships change, and the ending. Output only the summary.',
      head + '\n' + notes.map((n, i) => 'NOTES FOR PART ' + (i + 1) + ':\n' + n).join('\n\n'), tags);
  }

  async function summarize(data, ctl) {
    const key = sumKey(data.id);
    if (trCache[key]) return trCache[key].v;
    let out;
    if (data.isSeries) {
      const eps = data.episodes;
      const parts = [];
      for (let i = 0; i < eps.length; i++) {
        ctl.check();
        const k = sumKey(eps[i].id);
        let sum = trCache[k] && trCache[k].v;
        if (!sum) {
          const content = await getContent(eps[i].id);
          sum = await plotSummary(eps[i].title, plain(content), data.tags, ctl, 'Episode ' + (i + 1) + '/' + eps.length + ': ');
          trCache[k] = { v: sum, t: Date.now() };
          scheduleSave('tr');
        }
        parts.push('Episode ' + (i + 1) + (eps[i].title ? ' — ' + eps[i].title : '') + '\n' + sum);
      }
      ctl.check();
      ctl.progress('Writing the series overview');
      const overview = await llmAsk('Below are plot summaries of every episode of a series, in order. Write an overview of the ' +
        'whole series in two or three paragraphs: the premise, the main arc, and where it has got to. Output only the overview.',
        'SERIES: ' + data.title + '\nDESCRIPTION: ' + (data.desc || '') + '\n\n' + parts.join('\n\n'), data.tags);
      out = 'Overview\n' + overview + '\n\n' + parts.join('\n\n') +
        (data.count > eps.length ? '\n\n(The first ' + eps.length + ' of ' + data.count + ' episodes are covered.)' : '');
    } else {
      const content = await getContent(data.id);
      if (data.toc && data.toc.items.length > 1) {
        const pieces = splitPieces(content, data.toc.kind);
        const parts = [];
        for (let i = 0; i < pieces.length; i++) {
          ctl.check();
          const title = data.toc.items[i] ? data.toc.items[i].title : '';
          const sum = await plotSummary(title || data.title, plain(pieces[i]), data.tags, ctl, 'Piece ' + (i + 1) + '/' + pieces.length + ': ');
          parts.push((i + 1) + '. ' + (title || 'Piece ' + (i + 1)) + '\n' + sum);
        }
        out = parts.join('\n\n');
      } else {
        out = await plotSummary(data.title, plain(content), data.tags, ctl, '');
      }
    }
    trCache[key] = { v: out, t: Date.now() };
    scheduleSave('tr');
    return out;
  }

  // Several short texts at once, batched per language so Japanese and Chinese
  // never share a request (one language per request would mistranslate the rest).
  async function translateMany(list, hint) {
    if (!list.length) return [];
    const out = new Array(list.length);
    const byLang = new Map();
    for (let i = 0; i < list.length; i++) {
      const lang = await langOf(list[i], hint) || 'ja';
      if (!byLang.has(lang)) byLang.set(lang, []);
      byLang.get(lang).push(i);
    }
    for (const [lang, idx] of byLang) {
      const joined = idx.map((i) => list[i].replace(/\n/g, ' ')).join('\n');
      const res = (await translateText(joined, hint, lang)).split('\n');
      if (res.length === idx.length) idx.forEach((i, k) => { out[i] = res[k].trim(); });
      else for (const i of idx) out[i] = (await translateText(list[i], hint, lang)).trim();
    }
    return out;
  }

  // ---------------------------------------------------------------- pixiv data
  const queue = [];
  let active = 0;
  // `wanted` (optional): checked when the request's turn comes; if it says no
  // (its card left the page), the request is dropped instead of sent.
  const GONE = 'no longer on the page';
  function enqueue(fn, wanted) {
    return new Promise((resolve, reject) => { queue.push({ fn, resolve, reject, wanted }); pump(); });
  }
  function pump() {
    while (active < 2 && queue.length) {
      const { fn, resolve, reject, wanted } = queue.shift();
      if (wanted && !wanted()) { reject(new Error(GONE)); continue; }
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

  // Series ("compilations" on listings): the series' own description plus its episodes.
  async function getSeries(sid, wanted) {
    const key = 's' + sid;
    const hit = novelCache[key];
    if (hit && hit.v === 2 && Date.now() - hit.t < TTL) return hit;
    return enqueue(async () => {
      const r = await fetch('/ajax/novel/series/' + sid, { credentials: 'include' });
      const j = await r.json();
      if (j.error) throw new Error(j.message || 'Pixiv returned an error');
      const b = j.body;
      learnFromAny(b);
      const tags = (b.tags || []).map((t) => (typeof t === 'string'
        ? { tag: t, en: null }
        : { tag: t.tag, en: (t.translation && t.translation.en) || null }));
      learnFromTags(tags);
      let episodes = [];
      try {
        const r2 = await fetch('/ajax/novel/series_content/' + sid + '?limit=30&last_order=0&order_by=asc', { credentials: 'include' });
        const j2 = await r2.json();
        learnFromAny(j2.body);
        const list = (j2.body && ((j2.body.page && j2.body.page.seriesContents) || j2.body.seriesContents)) || [];
        episodes = list.map((e) => ({
          id: String(e.id), title: e.title || '',
          chars: e.textLength || e.characterCount || e.textCount || e.wordCount || 0,
        }));
      } catch (e) { /* fall back below */ }
      if (!episodes.length) {
        try {
          const r3 = await fetch('/ajax/novel/series_titles/' + sid, { credentials: 'include' });
          const j3 = await r3.json();
          episodes = (j3.body || []).filter((e) => e.available !== false).map((e) => ({ id: String(e.id), title: e.title || '', chars: 0 }));
        } catch (e) { /* no episode list */ }
      }
      const count = b.publishedContentCount || b.displaySeriesContentCount || b.total || episodes.length;
      const data = {
        t: Date.now(),
        isSeries: true,
        v: 2,
        url: '/novel/series/' + sid,
        author: b.userName || '', userId: b.userId || '',
        r18: Number(b.xRestrict) || 0,
        cover: (b.cover && b.cover.urls && (b.cover.urls['480mw'] || b.cover.urls['240mw'] || b.cover.urls.original)) || '',
        date: String(b.updateDate || b.lastPublishedContentTimestamp || b.createDate || '').slice(0, 10),
        title: b.title || '',
        desc: htmlToText(b.caption || b.description || ''),
        tags,
        chars: b.publishedTotalCharacterCount || b.totalCharacterCount || b.publishedTotalWordCount || 0,
        pages: 0,
        count,
        episodes,
        isComp: false,
        toc: null,
        links: [],
      };
      novelCache[key] = data;
      scheduleSave('novel');
      return data;
    }, wanted);
  }

  async function getNovel(id, wanted) {
    const hit = novelCache[id];
    if (hit && hit.v === 3 && Date.now() - hit.t < TTL) return hit;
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
        v: 3,
        author: b.userName || '', userId: b.userId || '',
        r18: Number(b.xRestrict) || 0,
        cover: b.coverUrl || '',
        date: String(b.uploadDate || b.createDate || '').slice(0, 10),
        likes: b.bookmarkCount || 0,
        title: b.title || '',
        desc: htmlToText(b.description),
        tags,
        chars: b.characterCount || b.textCount || countChars(content),
        pages: content ? content.split('[newpage]').length : 0,
        series: (b.seriesNavData && b.seriesNavData.title) || null,
        seriesId: (b.seriesNavData && b.seriesNavData.seriesId) ? String(b.seriesNavData.seriesId) : null,
        seriesOrder: (b.seriesNavData && Number(b.seriesNavData.order)) || null,
        isComp: isCompHint || links.length >= 3,
        toc,
        links,
      };
      novelCache[id] = data;
      scheduleSave('novel');
      return data;
    }, wanted);
  }

  // ---------------------------------------------------------------- styles
  // Follow Pixiv's light / dark theme.
  function updateTheme() {
    const pick = (e) => e && getComputedStyle(e).backgroundColor;
    let c = pick(document.body);
    if (!c || /rgba\(0, 0, 0, 0\)|transparent/.test(c)) c = pick(document.documentElement);
    const m = c && c.match(/\d+(\.\d+)?/g);
    let dark;
    if (m && !(m.length === 4 && Number(m[3]) === 0)) dark = (0.299 * m[0] + 0.587 * m[1] + 0.114 * m[2]) < 110;
    else dark = window.matchMedia && matchMedia('(prefers-color-scheme: dark)').matches;
    document.documentElement.classList.toggle('pnp-dark', !!dark);
  }
  const style = document.createElement('style');
  style.textContent = `
  :root{--pnp-bg:#fff;--pnp-surface:#f5f5f5;--pnp-surface2:#e8e8e8;--pnp-text:#1f1f1f;--pnp-sub:#858585;
    --pnp-tag:#3d7699;--pnp-accent:#0096fa;--pnp-accent-hover:#0080d5;--pnp-line:rgba(0,0,0,.08);--pnp-shadow:0 4px 24px rgba(0,0,0,.16)}
  :root.pnp-dark{--pnp-bg:#1f1f1f;--pnp-surface:#2a2a2a;--pnp-surface2:#3a3a3a;--pnp-text:#f5f5f5;--pnp-sub:#999;
    --pnp-tag:#6c9fd4;--pnp-line:rgba(255,255,255,.08);--pnp-shadow:0 4px 24px rgba(0,0,0,.6)}

  /* info under cards */
  .pnp-panel{margin:10px 0 6px;padding:12px 14px;border-radius:8px;background:var(--pnp-surface);color:var(--pnp-text);
    font-size:13px;line-height:1.6;width:100%;box-sizing:border-box;flex-basis:100%;grid-column:1/-1;text-align:left;
    font-family:inherit}
  .pnp-title{margin-bottom:4px}
  .pnp-title a{color:var(--pnp-text);font-weight:700;font-size:14px;text-decoration:none;word-break:break-word}
  .pnp-title a:hover{text-decoration:underline}
  .pnp-title-tr{font-weight:700;color:var(--pnp-text)}
  .pnp-meta{display:flex;gap:8px;flex-wrap:wrap;align-items:center;color:var(--pnp-sub);font-size:12px}
  .pnp-badge{background:var(--pnp-accent);color:#fff;border-radius:999px;padding:0 8px;font-weight:700;font-size:11px;line-height:18px}
  a.pnp-badge{text-decoration:none}
  .pnp-badge.pnp-series{background:var(--pnp-surface2);color:var(--pnp-text)}
  .pnp-desc{white-space:pre-wrap;max-height:12em;overflow:auto;margin-top:6px;color:var(--pnp-text)}
  .pnp-panel details{margin-top:6px}
  .pnp-panel summary{cursor:pointer;color:var(--pnp-sub);font-size:12px;list-style-position:inside}
  .pnp-panel summary:hover{color:var(--pnp-text)}
  .pnp-orig{white-space:pre-wrap;color:var(--pnp-sub);max-height:8em;overflow:auto}
  .pnp-toc ol{margin:4px 0 0 20px;padding:0}
  .pnp-size{color:var(--pnp-sub);margin-left:6px;font-size:12px}
  .pnp-sub{color:var(--pnp-sub);margin-left:6px}
  .pnp-tags{margin-top:6px;display:flex;flex-wrap:wrap;gap:2px 12px;color:var(--pnp-tag)}
  .pnp-tag-en{color:var(--pnp-sub);font-size:.92em;margin-left:4px;font-weight:400}
  .pnp-mt{font-style:italic}
  .pnp-dup{opacity:.4}
  .pnp-alias{color:var(--pnp-sub);font-size:.9em;margin-left:4px}
  .pnp-alias::before{content:'= '}
  .pnp-err{color:#ff4060}
  .pnp-links{max-height:480px;overflow:auto}
  .pnp-subpanel{margin:8px 0 0;background:var(--pnp-bg);border:1px solid var(--pnp-line)}
  .pnp-cardsview{margin:8px 0 16px;width:100%}
  .pnp-viewbar{display:flex;gap:6px;margin:0 0 12px}
  .pnp-viewbar .pnp-btn{line-height:30px;padding:0 16px;font-size:13px}
  .pnp-cards{display:grid;grid-template-columns:repeat(auto-fill,minmax(460px,1fr));gap:16px}
  .pnp-card{display:flex;gap:14px;align-items:flex-start;background:var(--pnp-surface);border-radius:12px;padding:14px;min-width:0}
  .pnp-coverlink{flex:none;display:block}
  .pnp-cover{width:96px;aspect-ratio:96/136;object-fit:cover;border-radius:6px;background:var(--pnp-surface2);display:block}
  .pnp-card > .pnp-panel{margin:0;padding:0;background:transparent;flex:1;min-width:0}
  .pnp-card .pnp-title a{font-size:15px}
  .pnp-card .pnp-desc{max-height:16em}
  .pnp-taglink{color:var(--pnp-tag);text-decoration:none}
  .pnp-taglink:hover{text-decoration:underline}
  .pnp-banner{position:fixed;top:12px;left:50%;transform:translateX(-50%);z-index:2147483300;display:flex;gap:10px;align-items:center;
    background:var(--pnp-bg);color:var(--pnp-text);padding:10px 14px;border-radius:12px;box-shadow:var(--pnp-shadow);font-size:13px;max-width:92vw}
  .pnp-banner .pnp-btn{line-height:30px;padding:0 14px}
  .pnp-r18{color:#ff4060;font-weight:700}
  .pnp-author{color:var(--pnp-text);text-decoration:none;font-weight:700}
  .pnp-author:hover{text-decoration:underline}
  @media (max-width:640px){.pnp-cards{grid-template-columns:1fr}}
  .pnp-incard{position:relative;z-index:1;clear:both;align-self:stretch}
  .pnp-narrow{padding:8px 10px;font-size:12px}
  .pnp-narrow .pnp-desc{max-height:7em}
  .pnp-narrow .pnp-meta{gap:4px}
  .pnp-subpanel .pnp-gear,.pnp-subpanel .pnp-ai{display:none}
  .pnp-btn.pnp-ai{background:transparent;color:var(--pnp-sub);border:1px solid var(--pnp-surface2)}
  .pnp-btn.pnp-ai-on{color:#1db954;border-color:#1db954}
  .pnp-summary{margin-top:8px;max-height:50vh;overflow:auto;padding:10px 12px;border-radius:8px;background:var(--pnp-bg);border-left:3px solid var(--pnp-accent);white-space:pre-wrap}
  .pnp-summary-h{font-weight:700;font-size:12px;color:var(--pnp-sub);margin-bottom:2px}
  .pnp-popbar{display:flex;justify-content:flex-end;gap:6px;padding:8px 10px 0}
  .pnp-popbar .pnp-btn{line-height:22px;padding:0 10px;background:var(--pnp-surface)}
  .pnp-llmbox{margin:10px 0;padding:8px 12px;border-radius:8px;background:var(--pnp-surface)}
  .pnp-llmbox label{margin:6px 0}

  /* buttons: Pixiv's pills */
  .pnp-btn{cursor:pointer;border:none;background:var(--pnp-surface2);color:var(--pnp-text);border-radius:999px;
    padding:0 12px;font-size:12px;font-weight:700;line-height:24px;font-family:inherit;white-space:nowrap}
  .pnp-btn:hover{filter:brightness(.95)}
  :root.pnp-dark .pnp-btn:hover{filter:brightness(1.2)}
  .pnp-btn:disabled{opacity:.5;cursor:default}
  .pnp-primary,.pnp-modal .pnp-primary{background:var(--pnp-accent);color:#fff}
  .pnp-primary:hover{background:var(--pnp-accent-hover);filter:none}
  .pnp-gear{margin-left:auto;background:transparent;color:var(--pnp-sub);padding:0 6px}

  /* hover popup */
  .pnp-pop{position:fixed;z-index:2147483000;width:460px;max-width:92vw;max-height:80vh;overflow:auto;box-shadow:var(--pnp-shadow);border-radius:12px;
    background:var(--pnp-bg) !important;color:var(--pnp-text) !important}
  .pnp-pop .pnp-panel{margin:0;background:var(--pnp-bg)}

  /* dialogs */
  .pnp-modal-bg{position:fixed;inset:0;background:rgba(0,0,0,.6);z-index:2147483600;display:flex;align-items:center;justify-content:center}
  .pnp-modal-top{z-index:2147483700}
  .pnp-modal{background:var(--pnp-bg);color:var(--pnp-text);border-radius:16px;padding:24px;width:620px;max-width:92vw;
    max-height:90vh;overflow:auto;font-size:13px;line-height:1.6;box-shadow:var(--pnp-shadow);box-sizing:border-box}
  .pnp-modal h3{margin:0 0 12px;font-size:20px;font-weight:700}
  .pnp-modal label{display:block;margin:10px 0}
  .pnp-modal input:not([type=checkbox]),.pnp-modal textarea,.pnp-modal select{background:var(--pnp-surface);color:var(--pnp-text);
    border:2px solid transparent;border-radius:8px;padding:6px 10px;font-size:13px;font-family:inherit;outline:none;box-sizing:border-box}
  .pnp-modal input:focus,.pnp-modal textarea:focus,.pnp-modal select:focus{border-color:var(--pnp-accent)}
  .pnp-modal textarea{width:100%;height:180px;font-family:inherit;resize:vertical}
  .pnp-modal .pnp-row{display:flex;gap:8px;justify-content:flex-end;align-items:center;margin-top:16px;flex-wrap:wrap}
  .pnp-modal .pnp-btn{font-size:13px;line-height:36px;padding:0 20px}
  .pnp-modal summary{cursor:pointer;font-weight:700;margin:6px 0}
  .pnp-note{color:var(--pnp-sub);font-size:12px}
  .pnp-search-in{width:100%;font-size:14px;margin:8px 0 4px}
  .pnp-modal .pnp-search-q{height:96px;margin-top:4px}
  .pnp-qhead{display:flex;align-items:center;justify-content:space-between;gap:8px;margin-top:6px}
  .pnp-modal .pnp-qhead .pnp-btn{line-height:26px;padding:0 14px;font-size:12px}
  .pnp-moderow{display:flex;gap:6px;align-items:center;margin:0 0 6px;flex-wrap:wrap}
  .pnp-modal .pnp-moderow .pnp-mode{line-height:26px;padding:0 14px;font-size:12px}
  .pnp-chips{display:flex;flex-wrap:wrap;gap:8px;margin:10px 0;align-items:center}
  .pnp-chip{display:inline-flex;background:var(--pnp-surface);border-radius:999px;overflow:hidden}
  .pnp-chip button{border:none;background:transparent;color:var(--pnp-tag);cursor:pointer;font-size:13px;font-weight:700;
    line-height:30px;padding:0 12px;font-family:inherit}
  .pnp-chip .pnp-chip-neg{color:var(--pnp-sub);padding:0 10px 0 4px}
  .pnp-chip button:hover{background:var(--pnp-surface2)}
  .pnp-chip .pnp-chip-neg:hover{color:#ff4060}
  .pnp-chips .pnp-btn{line-height:30px;padding:0 14px}
  .pnp-addmenu-row{display:flex;gap:8px;align-items:center}
  .pnp-glist{max-height:50vh;overflow:auto;margin:10px 0}
  .pnp-grow{display:flex;gap:6px;margin:6px 0;align-items:center}
  .pnp-gname{width:140px;font-weight:700}
  .pnp-gtags{flex:1}
  .pnp-gadd{width:150px}
  .pnp-batch{margin:14px 0 0;padding-top:10px;border-top:1px solid var(--pnp-line)}
  .pnp-modal .pnp-batch-ta{height:96px}
  .pnp-batch .pnp-primary{margin-top:8px}
  .pnp-presets{margin:6px 0 2px}
  .pnp-presets select{flex:1}
  .pnp-modal .pnp-presets .pnp-btn{line-height:32px;padding:0 14px}

  /* suggestions */
  .pnp-sugwrap{position:relative;flex:1}
  .pnp-sugwrap > input{width:100%}
  .pnp-sug{position:absolute;left:0;right:0;top:calc(100% + 2px);z-index:5;background:var(--pnp-bg);color:var(--pnp-text);
    border-radius:8px;box-shadow:var(--pnp-shadow);max-height:280px;overflow:auto;min-width:240px;padding:4px 0}
  .pnp-sug-item{padding:6px 12px;cursor:pointer;display:flex;gap:10px;justify-content:space-between}
  .pnp-sug-item:hover,.pnp-sug-hi{background:var(--pnp-surface)}
  .pnp-sug-en{color:var(--pnp-sub);font-size:12px}

  /* "+" next to tags on search pages, and its menu */
  .pnp-add{cursor:pointer;border:none;background:var(--pnp-surface2);color:var(--pnp-sub);border-radius:50%;
    width:18px;height:18px;line-height:18px;font-size:13px;font-weight:700;padding:0;margin:0 6px 0 3px;vertical-align:middle}
  .pnp-add:hover{background:var(--pnp-accent);color:#fff}
  .pnp-addmenu{position:fixed;z-index:2147483500;display:flex;flex-direction:column;gap:6px;padding:14px;border-radius:12px;
    box-shadow:var(--pnp-shadow);width:300px;font-size:13px;background:var(--pnp-bg) !important;color:var(--pnp-text) !important}
  .pnp-addmenu .pnp-btn{text-align:left;line-height:30px}
  .pnp-addmenu select{flex:1;background:var(--pnp-surface);color:var(--pnp-text);border:none;border-radius:8px;padding:6px 8px;font-family:inherit}
  .pnp-addmenu-h{font-weight:700;font-size:14px}

  /* floating buttons and batch bar */
  .pnp-search-btn{position:fixed;right:16px;top:60%;cursor:grab;touch-action:none;z-index:2147483000;background:var(--pnp-accent);color:#fff;
    line-height:40px;padding:0 20px;font-size:14px;box-shadow:var(--pnp-shadow)}
  .pnp-search-btn:hover{background:var(--pnp-accent-hover);filter:none}
  .pnp-batchbar{position:fixed;left:50%;transform:translateX(-50%);bottom:16px;z-index:2147482900;display:flex;gap:6px;align-items:center;
    background:var(--pnp-bg);color:var(--pnp-text);padding:8px 12px;border-radius:999px;box-shadow:var(--pnp-shadow);font-size:13px;
    max-width:70vw;overflow-x:auto}
  .pnp-batchbar .pnp-btn{line-height:28px;text-decoration:none}
  .pnp-bitem{padding:0 12px;line-height:28px;border-radius:999px;color:var(--pnp-text);text-decoration:none;white-space:nowrap;font-weight:700}
  .pnp-bitem:hover{background:var(--pnp-surface)}
  .pnp-bcur,.pnp-bcur:hover{background:var(--pnp-accent);color:#fff}
  .pnp-off{opacity:.3;pointer-events:none}
  `;
  document.head.appendChild(style);

  // A dialog closes from its backdrop only when the press started there too,
  // so selecting text and letting go outside the dialog doesn't close it.
  function closeOnBackdrop(bg, close) {
    let downOnBg = false;
    bg.addEventListener('mousedown', (e) => { downOnBg = e.target === bg; });
    bg.addEventListener('click', (e) => { if (e.target === bg && downOnBg) close(); downOnBg = false; });
  }

  // ---------------------------------------------------------------- rendering
  const el = (tag, cls, text) => {
    const e = document.createElement(tag);
    if (cls) e.className = cls;
    if (text != null) e.textContent = text;
    return e;
  };
  const kfmt = (n) => (n >= 1000 ? (n / 1000).toFixed(n >= 10000 ? 0 : 1) + 'k' : String(n));
  const idFrom = (href) => { const m = String(href).match(/novel\/show\.php\?id=(\d+)/); return m ? m[1] : null; };
  const seriesFrom = (href) => { const m = String(href).match(/\/novel\/series\/(\d+)/); return m ? m[1] : null; };
  const NOVEL_SEL = 'a[href*="novel/show.php?id="]';
  const SERIES_SEL = 'a[href*="/novel/series/"]';
  const tagFromHref = (href) => {
    const m = String(href).match(/\/tags\/([^/?#]+)/);
    try { return m ? decodeURIComponent(m[1]) : null; } catch (e) { return null; }
  };

  function renderPanel(panel, data, root) {
    panel.textContent = '';

    const meta = el('div', 'pnp-meta');
    if (data.links && data.links.length >= 3) meta.appendChild(el('span', 'pnp-badge', 'List of ' + data.links.length + ' novels'));
    else if (data.isComp) meta.appendChild(el('span', 'pnp-badge', 'Compilation'));
    if (data.isSeries) meta.appendChild(el('span', 'pnp-badge pnp-series', 'Series · ' + data.count + ' episode' + (data.count === 1 ? '' : 's')));
    else if (data.series) {
      const onThisSeries = data.seriesId && data.seriesId === currentSeries();
      if (!onThisSeries) {
        const sb = el(data.seriesId ? 'a' : 'span', 'pnp-badge pnp-series', (data.seriesOrder ? '#' + data.seriesOrder + ' in series' : 'Part of a series'));
        sb.title = data.series;
        if (data.seriesId) sb.href = '/novel/series/' + data.seriesId;
        meta.appendChild(sb);
      }
    }
    if (data.r18) meta.insertBefore(el('span', 'pnp-r18', data.r18 === 2 ? 'R-18G' : 'R-18'), meta.firstChild);
    if (!root && data.author) {
      const au = el('a', 'pnp-author', data.author);
      if (data.userId) au.href = '/users/' + data.userId;
      meta.appendChild(au);
    }
    if (data.chars) meta.appendChild(el('span', null, kfmt(data.chars) + ' chars' + (data.pages > 1 ? ' · ' + data.pages + ' pages' : '')));
    if (!root && data.likes) meta.appendChild(el('span', null, '♥ ' + data.likes.toLocaleString()));
    if (!root && data.date) meta.appendChild(el('span', null, data.date));
    const trBtn = el('button', 'pnp-btn', 'Translate');
    const aiPill = el('button', 'pnp-btn pnp-ai' + (llmOn() ? ' pnp-ai-on' : ''), llmOn() ? 'AI on' : 'AI off');
    aiPill.title = llmOn() ? 'Local LLM is on: click to turn it off' : 'Local LLM is off: click to turn it on (set it up in ⚙)';
    aiPill.addEventListener('click', (e) => {
      e.preventDefault();
      e.stopPropagation();
      settings.llm.enabled = !settings.llm.enabled;
      llmDownUntil = 0;
      saveSettings();
      renderPanel(panel, data, root);
    });
    const sumBtn = el('button', 'pnp-btn pnp-primary', 'Summarize');
    const gear = el('button', 'pnp-btn pnp-gear', '⚙');
    gear.title = 'Pixiv Novel Peek settings';
    gear.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openSettings(); });
    meta.appendChild(trBtn);
    if (llmOn()) meta.appendChild(sumBtn);
    meta.appendChild(aiPill);
    meta.appendChild(gear);
    panel.appendChild(meta);
    const sumBox = el('div', 'pnp-summary');
    sumBox.style.display = 'none';
    panel.appendChild(sumBox);
    const showSummary = (text) => {
      sumBox.textContent = '';
      sumBox.appendChild(el('div', 'pnp-summary-h', 'Plot summary (local LLM)'));
      sumBox.appendChild(el('div', null, text));
      sumBox.style.display = '';
    };
    const cachedSum = trCache[sumKey(data.id)];
    if (llmOn() && cachedSum) { showSummary(cachedSum.v); sumBtn.remove(); }
    let ctl = null;
    sumBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      e.stopPropagation();
      if (ctl) { ctl.stopped = true; sumBtn.textContent = 'Stopping…'; return; } // second click stops
      ctl = {
        stopped: false,
        check() { if (this.stopped) throw new Error('Stopped.'); },
        progress(t) { sumBtn.textContent = (t ? t + ' · ' : 'Summarizing · ') + 'click to stop'; },
      };
      sumBtn.classList.remove('pnp-primary');
      ctl.progress('Reading the text');
      try {
        showSummary(await summarize(data, ctl));
        sumBtn.remove();
      } catch (err) {
        sumBtn.textContent = 'Summarize';
        sumBtn.classList.add('pnp-primary');
        sumBox.textContent = '';
        sumBox.appendChild(el('div', 'pnp-err', errText(err)));
        sumBox.style.display = '';
      }
      ctl = null;
    });

    // Title: always show the translation; show the full original when the
    // card has none (popups, linked novels) or cuts it off.
    const h = el('div', 'pnp-title');
    const titleTr = el('div', 'pnp-title-tr');
    const cardTitle = root ? findTitleEl(root, data.title) : null;
    if (cardTitle) cardTitle.title = data.title; // hover the card title for the full text
    if (!cardTitle || isTruncated(cardTitle)) {
      const a = el('a', null, (data.seriesOrder && data.seriesId === currentSeries() ? '#' + data.seriesOrder + ' ' : '') + data.title);
      a.href = data.url || '/novel/show.php?id=' + data.id;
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

    if (data.episodes && data.episodes.length) {
      const box = el('details', 'pnp-links pnp-episodes');
      const more = data.count > data.episodes.length ? ' (first ' + data.episodes.length + ' of ' + data.count + ')' : '';
      box.appendChild(el('summary', null, 'Episodes — ' + data.episodes.length + more + ', each shown separately'));
      data.episodes.forEach((ep, i) => {
        const sub = el('div', 'pnp-panel pnp-subpanel');
        sub.textContent = '#' + (i + 1) + ' ' + ep.title + (ep.chars ? ' · ' + kfmt(ep.chars) + ' chars' : '');
        sub.dataset.pnpLazy = ep.id;
        watch(lazyIO, sub);
        box.appendChild(sub);
      });
      panel.appendChild(box);
    }

    if (data.links && data.links.length) {
      const box = el('details', 'pnp-links');
      box.appendChild(el('summary', null, 'Linked novels — ' + data.links.length + ' (each shown separately)'));
      for (const l of data.links) {
        const sub = el('div', 'pnp-panel pnp-subpanel');
        sub.textContent = l.label || ((l.series ? 'Series ' : 'Novel ') + l.id);
        sub.dataset.pnpLazy = (l.series ? 's' : '') + l.id;
        watch(lazyIO, sub);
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
        const s = el('a', 'pnp-taglink', '#' + t.tag);
        s.href = '/tags/' + encodeURIComponent(t.tag) + '/novels';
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
        // the novel's own title, description and tags decide the language of its short pieces
        const novelLang = detectLang(data.title + '\n' + (data.desc || '') + '\n' + data.tags.map((t) => t.tag).join(' '));
        if (CJK.test(data.title)) titleTr.textContent = '→ ' + await translateTitle(data.title, novelLang);
        if (data.desc && CJK.test(data.desc)) {
          desc.textContent = await translateText(data.desc, novelLang);
          orig.style.display = '';
        }
        if (tocSubs.length) {
          const titles = data.toc.items.map((i) => i.title);
          for (let i = 0; i < titles.length; i++) {
            if (CJK.test(titles[i])) tocSubs[i].textContent = '→ ' + await translateTitle(titles[i], novelLang);
          }
        }
        if (needMT.length) {
          const tr = await translateMany(needMT.map((s) => s.t.tag), novelLang);
          tr.forEach((s, i) => {
            needMT[i].span.textContent = '≈' + s;
            needMT[i].span.classList.add('pnp-mt');
            needMT[i].span.title = 'Machine guess (no Pixiv translation for this tag)';
          });
        }
        trBtn.remove();
        if (llmOn() && settings.llm.translate && llmLastError && Date.now() < llmDownUntil) {
          panel.appendChild(el('div', 'pnp-note', 'Local LLM unavailable, used the normal translator: ' + llmLastError));
        }
      } catch (e) {
        trBtn.disabled = false;
        trBtn.textContent = 'Translate';
        panel.querySelectorAll(':scope > .pnp-err, :scope > .pnp-setupnote').forEach((x) => x.remove());
        if (e && e.code === 'PNP_SETUP') panel.appendChild(el('div', 'pnp-note pnp-setupnote', "Waiting for Chrome's translator to be set up (banner at the top)."));
        else panel.appendChild(el('div', 'pnp-err', errText(e)));
      }
    }
    trBtn.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); doTranslate(); });

    const hasCJK = CJK.test(data.title) || CJK.test(data.desc) || needMT.length || (data.toc && data.toc.items.some((i) => CJK.test(i.title)));
    if (!hasCJK || (settings.engine === 'off' && !(llmOn() && settings.llm.translate))) trBtn.remove();
    else if (settings.autoTranslate) doTranslate();
  }

  // Observers keep the elements they watch alive, so every watch is recorded and
  // elements that leave the page (Pixiv swapping pages, cards rebuilt) are let go.
  const watching = new Map(); // element -> Set of observers
  function watch(obs, elx) {
    obs.observe(elx);
    if (!watching.has(elx)) watching.set(elx, new Set());
    watching.get(elx).add(obs);
  }
  function unwatch(obs, elx) {
    obs.unobserve(elx);
    const set = watching.get(elx);
    if (set) { set.delete(obs); if (!set.size) watching.delete(elx); }
  }
  function releaseDetached() {
    for (const [elx, set] of watching) {
      if (elx.isConnected) continue;
      for (const obs of set) obs.unobserve(elx);
      watching.delete(elx);
      growTimers.delete(elx);
    }
    for (const [tag, spans] of mtQueue) {
      const live = spans.filter((sp) => sp.isConnected);
      if (live.length) mtQueue.set(tag, live); else { mtQueue.delete(tag); mtHint.delete(tag); }
    }
  }

  const lazyIO = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      unwatch(lazyIO, en.target);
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
    const key = String(id);
    const wanted = () => panel.isConnected;
    (key.startsWith('s') ? getSeries(key.slice(1), wanted) : getNovel(key, wanted)).then(
      (data) => {
        const d = Object.assign({ id }, data);
        if (!d.seriesOrder && panel.dataset && panel.dataset.num) { d.seriesOrder = Number(panel.dataset.num); d.seriesId = d.seriesId || currentSeries(); }
        renderPanel(panel, d, root);
        if (root) growCard(root);
        if (panel.__onData) panel.__onData(data);
      },
      (e) => {
        if (e && e.message === GONE) return;
        panel.textContent = '';
        panel.appendChild(el('span', 'pnp-err', 'Could not load: ' + errText(e)));
      }
    );
  }

  // ---------------------------------------------------------------- card discovery
  function findCardRoot(a, isSeries) {
    let best = a.parentElement;
    let node = a;
    for (let i = 0; i < 10 && node.parentElement && node.parentElement !== document.body; i++) {
      const p = node.parentElement;
      if (isSeries) {
        // a series card ends where another series or any single novel begins
        if (p.querySelector(NOVEL_SEL)) break;
        const sids = new Set([...p.querySelectorAll(SERIES_SEL)].map((x) => seriesFrom(x.href)));
        if (sids.size > 1) break;
      } else {
        const ids = new Set([...p.querySelectorAll(NOVEL_SEL)].map((x) => idFrom(x.href)));
        if (ids.size > 1) break;
      }
      best = p;
      node = p;
      if (p.tagName === 'LI') break;
    }
    return best;
  }

  const io = new IntersectionObserver((entries) => {
    for (const en of entries) {
      if (!en.isIntersecting) continue;
      unwatch(io, en.target);
      const root = en.target;
      const panel = root.querySelector(':scope > .pnp-panel');
      if (panel && !panel.dataset.loaded) { panel.dataset.loaded = '1'; loadInto(panel, root.dataset.pnpId, root); }
    }
  }, { rootMargin: '300px' });

  // ---------------------------------------------------------------- growing Pixiv's cards
  // Put the info box at the bottom of the card as its own full-width row,
  // then lift the fixed heights that would make it spill over other things.
  function placePanel(root, panel) {
    const cs = getComputedStyle(root);
    if (cs.display.includes('grid')) {
      const tracks = cs.gridTemplateRows && cs.gridTemplateRows !== 'none'
        ? cs.gridTemplateRows.replace(/\[[^\]]*\]/g, ' ').trim().split(/\s+/).filter(Boolean).length : 1;
      panel.style.gridColumn = '1 / -1';
      panel.style.gridRow = String(tracks + 1);
    } else if (cs.display.includes('flex') && !cs.flexDirection.startsWith('column')) {
      root.style.flexWrap = 'wrap';
      panel.style.flex = '0 0 100%';
    }
    root.appendChild(panel);
    if (cardResize) { panelRoot.set(panel, root); watch(cardResize, panel); }
    growCard(root);
  }
  // One observer for every card's info box (not one per card), keyed weakly.
  const panelRoot = new WeakMap();
  const growTimers = new Map();
  const cardResize = window.ResizeObserver ? new ResizeObserver((entries) => {
    for (const en of entries) {
      const root = panelRoot.get(en.target);
      if (!root || !root.isConnected) continue;
      clearTimeout(growTimers.get(en.target));
      growTimers.set(en.target, setTimeout(() => { growTimers.delete(en.target); if (root.isConnected) growCard(root); }, 50));
    }
  }) : null;
  const isCardLink = (n) => n.querySelector && n.querySelector(NOVEL_SEL + ',' + SERIES_SEL);
  function growCard(root) {
    let node = root;
    for (let i = 0; i < 8 && node && node !== document.body; i++) {
      const c = getComputedStyle(node);
      // a box whose content no longer fits was given a fixed size: let it size to its content
      if (node.scrollHeight > node.clientHeight + 2) {
        node.style.height = 'auto';
        node.style.maxHeight = 'none';
        if (c.overflowY !== 'visible') node.style.overflowY = 'visible';
      }
      if (c.maxHeight !== 'none' && node.scrollHeight > node.clientHeight + 2) node.style.maxHeight = 'none';
      const parent = node.parentElement;
      if (!parent) break;
      const pc = getComputedStyle(parent);
      const isList = [...parent.children].filter(isCardLink).length > 1;
      if (pc.display.includes('grid')) {
        parent.style.gridAutoRows = 'auto';
        if (isList) parent.style.gridTemplateRows = 'none';
        node.style.alignSelf = node.style.alignSelf || 'start';
      }
      if (isList) break; // reached the list of cards
      node = parent;
    }
  }

  // hover popup (optional, set in ⚙)
  let pop = null;
  let hoverTimer = null;
  function showPop(root, id) {
    if (pop && pop.dataset.pinned) return; // a pinned popup stays until closed
    hidePop(true);
    pop = el('div', 'pnp-pop');
    const bar = el('div', 'pnp-popbar');
    const pin = el('button', 'pnp-btn', 'Pin');
    pin.title = 'Keep this open';
    const x = el('button', 'pnp-btn', '×');
    x.title = 'Close';
    bar.append(pin, x);
    const panel = el('div', 'pnp-panel');
    pop.append(bar, panel);
    document.body.appendChild(pop);
    const thisPop = pop;
    pin.addEventListener('click', () => {
      thisPop.dataset.pinned = thisPop.dataset.pinned ? '' : '1';
      pin.textContent = thisPop.dataset.pinned ? 'Pinned' : 'Pin';
      pin.classList.toggle('pnp-primary', !!thisPop.dataset.pinned);
    });
    x.addEventListener('click', () => hidePop(true));
    // beside the card if there's room, otherwise below or above it
    const r = root.getBoundingClientRect();
    const W2 = Math.min(460, window.innerWidth * 0.92);
    if (r.right + 10 + W2 < window.innerWidth) { pop.style.left = (r.right + 10) + 'px'; pop.style.top = Math.max(8, Math.min(r.top, window.innerHeight - 320)) + 'px'; }
    else if (r.left - 10 - W2 > 0) { pop.style.left = (r.left - 10 - W2) + 'px'; pop.style.top = Math.max(8, Math.min(r.top, window.innerHeight - 320)) + 'px'; }
    else {
      pop.style.left = Math.max(8, Math.min(r.left, window.innerWidth - W2 - 8)) + 'px';
      if (r.bottom + 300 < window.innerHeight) pop.style.top = (r.bottom + 6) + 'px';
      else pop.style.bottom = (window.innerHeight - r.top + 6) + 'px';
    }
    pop.addEventListener('mouseenter', () => clearTimeout(hoverTimer));
    pop.addEventListener('mouseleave', () => { hoverTimer = setTimeout(() => hidePop(false), 350); });
    loadInto(panel, id, null);
  }
  function hidePop(force) {
    if (!pop) return;
    if (pop.dataset.pinned && !force) return;
    pop.remove();
    pop = null;
  }
  document.addEventListener('keydown', (e) => { if (e.key === 'Escape') hidePop(true); });

  const currentId = () => (location.pathname.startsWith('/novel/show.php') ? new URLSearchParams(location.search).get('id') : null);

  const currentSeries = () => { const m = location.pathname.match(/^\/novel\/series\/(\d+)/); return m ? m[1] : null; };

  function scan() {
    updateTheme();
    const here = currentId();
    const hereSeries = currentSeries();
    const lists = new Map(); // cards mode: list element -> Map(card -> {id, title})
    const anchors = [...document.querySelectorAll(NOVEL_SEL)].map((a) => [a, false])
      .concat([...document.querySelectorAll(SERIES_SEL)].map((a) => [a, true]));
    for (const [a, isSeries] of anchors) {
      if (a.closest('.pnp-panel, .pnp-pop, .pnp-modal-bg, .pnp-batchbar')) continue;
      let id;
      if (isSeries) {
        const sid = seriesFrom(a.href);
        if (!sid || sid === hereSeries) continue;
        // the "series" link inside a single novel's card belongs to that card
        const owner = a.closest('[data-pnp-id]');
        if (owner && !owner.dataset.pnpId.startsWith('s')) continue;
        id = 's' + sid;
      } else {
        id = idFrom(a.href);
        if (!id || id === here) continue;
      }
      const root = findCardRoot(a, isSeries);
      if (!root || root === document.documentElement) continue;
      if (settings.display === 'cards') {
        if (root.closest('.pnp-cardsview')) continue;
        // read the id from the link every time: Pixiv reuses card elements across pages
        const list = root.parentElement;
        if (!lists.has(list)) lists.set(list, new Map());
        const items = lists.get(list);
        const prev = items.get(root);
        if (prev && !prev.id.startsWith('s') && isSeries) continue; // a single novel's card wins over its series link
        const title = a.textContent.trim();
        items.set(root, { id, title: prev && prev.id === id && prev.title ? prev.title : title });
        continue;
      }
      if (root.dataset.pnpId === id && (root.querySelector(':scope > .pnp-panel') || root.dataset.pnpHover)) continue;
      // a card React reused for a different novel: clean up
      if (root.dataset.pnpId && root.dataset.pnpId !== id) {
        root.querySelectorAll(':scope > .pnp-panel').forEach((p) => p.remove());
        delete root.dataset.pnpHover;
      }
      root.dataset.pnpId = id;

      const width = root.getBoundingClientRect().width;
      if (settings.display === 'hover') {
        if (!root.dataset.pnpHover) {
          root.dataset.pnpHover = '1';
          root.addEventListener('mouseenter', () => {
            if (root.querySelector(':scope > .pnp-panel')) return; // inline mode
            clearTimeout(hoverTimer);
            hoverTimer = setTimeout(() => showPop(root, root.dataset.pnpId), 500);
          });
          root.addEventListener('mouseleave', () => { clearTimeout(hoverTimer); hoverTimer = setTimeout(() => hidePop(false), 350); });
        }
        continue;
      }
      const panel = el('div', 'pnp-panel pnp-incard' + (width && width < 300 ? ' pnp-narrow' : ''));
      panel.addEventListener('click', (e) => { if (e.target.closest('a')) return; e.stopPropagation(); });
      placePanel(root, panel);
      watch(io, root);
    }
    if (settings.display === 'cards') {
      for (const [list, items] of lists) {
        if (items.size < 3) continue; // a list, not a single card or a pair
        const ls = getComputedStyle(list);
        if (/auto|scroll/.test(ls.overflowX)) continue; // carousels stay as Pixiv shows them
        if (list.getBoundingClientRect().width < 520 && ls.display !== 'none') continue;
        const entries = [...items.entries()].sort((x, y) =>
          (x[0].compareDocumentPosition(y[0]) & Node.DOCUMENT_POSITION_FOLLOWING) ? -1 : 1);
        buildCards(list, entries);
      }
    }
  }

  // ---------------------------------------------------------------- script-built cards
  function setListHidden(list, hidden) {
    if (hidden) list.style.setProperty('display', 'none', 'important');
    else list.style.removeProperty('display');
  }
  // Hide Pixiv's cards. If the list holds only cards, hide the whole list; if it also
  // holds other things (a "Works" heading, a tag filter...), hide just the cards.
  const hideEl = (n, hidden) => { if (hidden) n.style.setProperty('display', 'none', 'important'); else n.style.removeProperty('display'); };
  function applyHidden(list, view, hidden) {
    if (view.__whole) setListHidden(list, hidden);
    else { setListHidden(list, false); for (const r of view.__roots || []) if (r.isConnected) hideEl(r, hidden); }
  }
  const hasContent = (n) => getComputedStyle(n).display !== 'none' &&
    (n.textContent.trim() || n.querySelector('a, img, button, input, select, svg'));

  function buildCards(list, entries) {
    const sig = entries.map(([, it]) => it.id).join(',');
    let view = list.__pnpView;
    if (!view || !document.contains(view)) {
      view = el('div', 'pnp-cardsview');
      const bar = el('div', 'pnp-viewbar');
      const cardsB = el('button', 'pnp-btn', 'Card view');
      const pixivB = el('button', 'pnp-btn', 'Pixiv view');
      const paint = () => {
        cardsB.classList.toggle('pnp-primary', !settings.pixivView);
        pixivB.classList.toggle('pnp-primary', settings.pixivView);
        view.querySelector('.pnp-cards').style.display = settings.pixivView ? 'none' : '';
        applyHidden(list, view, !settings.pixivView);
      };
      cardsB.addEventListener('click', () => { settings.pixivView = false; saveSettings(); paint(); });
      pixivB.addEventListener('click', () => { settings.pixivView = true; saveSettings(); paint(); });
      bar.append(cardsB, pixivB);
      view.append(bar, el('div', 'pnp-cards'));
      list.__pnpView = view;
      view.__paint = paint;
    }
    // where the cards go: before the list, or (when the list holds other things) where Pixiv's cards are
    const roots = entries.map(([root]) => root);
    const rootSet = new Set(roots);
    const whole = ![...list.children].some((ch) => !rootSet.has(ch) && ch !== view && hasContent(ch));
    if (view.__whole !== whole && view.__roots) for (const r of view.__roots) if (r.isConnected) hideEl(r, false);
    view.__whole = whole;
    view.__roots = roots;
    if (whole) {
      if (view.parentNode !== list.parentNode || view.nextElementSibling !== list) list.parentNode.insertBefore(view, list);
      view.style.gridColumn = ''; view.style.flex = '';
    } else {
      if (view.parentNode !== list || view.nextElementSibling !== roots[0]) list.insertBefore(view, roots[0]);
      view.style.gridColumn = '1 / -1'; view.style.flex = '0 0 100%'; // span the row if the list is a grid or flex row
    }
    view.__paint();
    if (view.dataset.sig === sig) return;
    view.dataset.sig = sig;
    const grid = view.querySelector('.pnp-cards');
    grid.textContent = '';
    for (const [root, it] of entries) {
      const card = el('div', 'pnp-card');
      const img = root.querySelector('img');
      const cover = el('img', 'pnp-cover');
      if (img && img.src && !img.src.startsWith('data:')) cover.src = img.src;
      cover.alt = '';
      const link = el('a', 'pnp-coverlink');
      link.href = it.id.startsWith('s') ? '/novel/series/' + it.id.slice(1) : '/novel/show.php?id=' + it.id;
      link.appendChild(cover);
      const panel = el('div', 'pnp-panel');
      panel.textContent = it.title || 'Loading…';
      const numM = (it.title || '').match(/^#(\d+)\s/);
      if (numM) panel.dataset.num = numM[1];
      panel.dataset.pnpLazy = it.id;
      panel.__onData = (data) => { if (data.cover && !cover.src) cover.src = data.cover; else if (data.cover) cover.src = data.cover; };
      card.append(link, panel);
      grid.appendChild(card);
      watch(lazyIO, panel);
    }
  }

  // English names + merging for tag links anywhere on Pixiv (artworks too).
  const mtQueue = new Map(); // tag -> [spans]
  const mtHint = new Map();  // tag -> language of the card it was found in
  let mtTimer = null;
  // Pixiv shows its own English name next to many tags (inside the link, or as
  // the next element). Returns that name and the element it's in, if any.
  const looksLikeName = (t) => t && t.length <= 80 && /[A-Za-z]/.test(t) && !CJK.test(t) && !t.startsWith('#') && !/^\+$/.test(t);
  function pixivOwnName(a, tag) {
    const own = a.cloneNode(true);
    own.querySelectorAll('.pnp-tag-en').forEach((x) => x.remove());
    const inside = own.textContent.replace(/^#/, '').replace(tag, '').trim();
    if (inside && looksLikeName(inside) && inside !== tag) return { en: inside, after: a };
    const cands = [a.nextElementSibling];
    if (a.parentElement && a.parentElement.children.length === 1) cands.push(a.parentElement.nextElementSibling);
    for (const sib of cands) {
      if (!sib || sib.classList.contains('pnp-add') || sib.classList.contains('pnp-tag-en')) continue;
      if (sib.matches('a[href*="/tags/"]') && tagFromHref(sib.getAttribute('href')) !== tag) continue;
      const t = sib.textContent.trim();
      if (looksLikeName(t)) return { en: t, after: sib };
    }
    return null;
  }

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
      const shown = pixivOwnName(a, tag);
      if (shown && CJK.test(tag)) learnFromTags([{ tag, en: shown.en }]); // Pixiv's name is the right one: remember it
      const en = canonicalTag(tag) || (shown && shown.en);
      if (en) {
        // label only when Pixiv shows nothing, or when your group renames it
        if (en !== tag && !shown) span.textContent = en; // Pixiv's own name, when shown, is the only label
        const box = (a.parentElement && a.parentElement.parentElement) || a.parentElement;
        const key = groupKey(en);
        if (!byBox.has(box)) byBox.set(box, new Map());
        const seen = byBox.get(box);
        if (seen.has(key)) {
          span.textContent = '';
          a.classList.add('pnp-dup');
          a.title = 'Same as ' + seen.get(key);
        } else seen.set(key, en);
      } else if (CJK.test(tag) && !shown && settings.engine !== 'off' && settings.autoTranslate) {
        if (!mtQueue.has(tag)) mtQueue.set(tag, []);
        mtQueue.get(tag).push(span);
        // a tag's language follows the card (or list item) it sits in
        if (!mtHint.has(tag)) {
          const ctx = a.closest('li, [data-pnp-id], article, section');
          mtHint.set(tag, ctx ? detectLang(ctx.textContent.slice(0, 600)) : null);
        }
      }
    }
    if (mtQueue.size) { clearTimeout(mtTimer); mtTimer = setTimeout(flushTagMT, 600); }
  }
  async function flushTagMT() {
    const batch = [...mtQueue.entries()].slice(0, 40);
    for (const [tag] of batch) mtQueue.delete(tag);
    // one request per language, using each tag's card language as the hint
    const byHint = new Map();
    for (const item of batch) {
      const h = mtHint.get(item[0]) || null;
      mtHint.delete(item[0]);
      if (!byHint.has(h)) byHint.set(h, []);
      byHint.get(h).push(item);
    }
    for (const [hint, items] of byHint) {
      try {
        const tr = await translateMany(items.map(([tag]) => tag), hint);
        items.forEach(([, spans], i) => spans.forEach((sp) => {
          sp.textContent = '≈' + tr[i];
          sp.classList.add('pnp-mt');
          sp.title = 'Machine guess (no Pixiv translation for this tag)';
        }));
      } catch (e) { if (e && e.code === 'PNP_SETUP') showSetupBanner(); /* otherwise leave untranslated */ }
    }
    if (mtQueue.size) mtTimer = setTimeout(flushTagMT, 600);
  }

  let scanTimer = null;
  new MutationObserver(() => { clearTimeout(scanTimer); scanTimer = setTimeout(() => { releaseDetached(); scan(); scanTags(); }, 300); })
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
    document.querySelectorAll('.pnp-cardsview').forEach((v) => v.remove());
    document.querySelectorAll('*').forEach((n) => {
      if (!n.__pnpView) return;
      for (const r of n.__pnpView.__roots || []) hideEl(r, false);
      setListHidden(n, false);
      n.__pnpView = null;
    });
    hidePop(true);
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
      ['chrome', "Chrome's built-in translator (on your computer, free, no limits)"],
      ['auto', "Chrome's translator, Google as backup"],
      ['google', 'Google Translate only (free, can be rate-limited)'],
      ['off', 'Off (original text only)'],
    ]) {
      const o = el('option', null, t);
      o.value = v;
      if (settings.engine === v) o.selected = true;
      eng.appendChild(o);
    }
    engLabel.appendChild(eng);
    m.appendChild(engLabel);
    const chromeRow = el('div', 'pnp-addmenu-row');
    const chromeBtn = el('button', 'pnp-btn', "Set up / check Chrome's translator");
    const chromeStatus = el('span', 'pnp-note');
    chromeRow.append(chromeBtn, chromeStatus);
    m.appendChild(chromeRow);
    chromeBtn.addEventListener('click', async (e) => {
      e.preventDefault();
      if (!hasChromeTranslator()) { chromeStatus.textContent = NO_CHROME_MSG; return; }
      const pct = {};
      chromeStatus.textContent = 'Checking…';
      try {
        const res = await setupChromeTranslator((lang, frac) => {
          pct[lang] = frac;
          chromeStatus.textContent = 'Downloading… ' + CHROME_LANGS.map((l) => (LANG_NAME[l] || l) + ' ' + Math.round((pct[l] || 0) * 100) + '%').join(', ');
        });
        chromeStatus.textContent = res.map((r) => (LANG_NAME[r.lang] || r.lang) + (r.tr ? ': ready' : ': not available')).join(' · ');
      } catch (err) { chromeStatus.textContent = errText(err); }
    });

    const autoLabel = el('label');
    const auto = el('input');
    auto.type = 'checkbox';
    auto.checked = settings.autoTranslate;
    autoLabel.appendChild(auto);
    autoLabel.appendChild(document.createTextNode(' Translate automatically (otherwise click Translate on each card)'));
    m.appendChild(autoLabel);

    const dispLabel = el('label', null, 'Show novel info: ');
    const disp = el('select');
    for (const [v, t] of [['cards', 'As the script\'s own cards, replacing Pixiv\'s list'], ['card', 'Inside Pixiv\'s cards (cards grow to fit)'], ['hover', 'In a popup when hovering a card']]) {
      const o = el('option', null, t);
      o.value = v;
      if (settings.display === v) o.selected = true;
      disp.appendChild(o);
    }
    dispLabel.appendChild(disp);
    m.appendChild(dispLabel);

    // local LLM
    const llmBox = el('details', 'pnp-llmbox');
    llmBox.open = settings.llm.enabled;
    llmBox.appendChild(el('summary', null, 'Local LLM (summaries, better translation): ' + (settings.llm.enabled ? 'on' : 'off')));
    const lOnL = el('label');
    const lOn = el('input');
    lOn.type = 'checkbox';
    lOn.checked = settings.llm.enabled;
    lOnL.append(lOn, document.createTextNode(' Use it (also switchable with the AI pill on any popup)'));
    const lApiL = el('label', null, 'Server: ');
    const lApi = el('select');
    for (const [v, t] of [['ollama', 'Ollama'], ['openai', 'LM Studio / llama.cpp / KoboldCpp (OpenAI-compatible)']]) {
      const o = el('option', null, t);
      o.value = v;
      if (settings.llm.api === v) o.selected = true;
      lApi.appendChild(o);
    }
    lApiL.appendChild(lApi);
    const lUrlL = el('label', null, 'Address: ');
    const lUrl = el('input');
    lUrl.value = settings.llm.url;
    lUrl.style.width = '60%';
    lUrlL.appendChild(lUrl);
    lApi.addEventListener('change', () => {
      if (lApi.value === 'ollama' && /:1234/.test(lUrl.value)) lUrl.value = 'http://localhost:11434';
      if (lApi.value === 'openai' && /:11434/.test(lUrl.value)) lUrl.value = 'http://localhost:1234';
    });
    const lModL = el('label', null, 'Model: ');
    const lMod = el('input');
    lMod.value = settings.llm.model;
    lMod.setAttribute('list', 'pnp-models');
    const dl = el('datalist');
    dl.id = 'pnp-models';
    const lTest = el('button', 'pnp-btn', 'Test & list models');
    const lStatus = el('span', 'pnp-note');
    lModL.append(lMod, dl, document.createTextNode(' '), lTest, document.createTextNode(' '), lStatus);
    lTest.addEventListener('click', async (e) => {
      e.preventDefault();
      const saved = Object.assign({}, settings.llm);
      Object.assign(settings.llm, { api: lApi.value, url: lUrl.value.trim(), model: lMod.value.trim() });
      lStatus.textContent = 'Connecting…';
      try {
        const models = await llmModels();
        dl.textContent = '';
        for (const name of models) { const o = el('option'); o.value = name; dl.appendChild(o); }
        lStatus.textContent = 'Connected. ' + models.length + ' model' + (models.length === 1 ? '' : 's') + ' found' +
          (models.length && !models.includes(lMod.value.trim()) ? '; pick one from the Model list' : '') + '.';
      } catch (err) { lStatus.textContent = errText(err); }
      Object.assign(settings.llm, saved);
    });
    const lMaxL = el('label', null, 'Text per request (characters; long works are read in parts this size): ');
    const lMax = el('input');
    lMax.type = 'number';
    lMax.min = '1000';
    lMax.step = '1000';
    lMax.value = settings.llm.maxChars;
    lMax.style.width = '110px';
    lMaxL.appendChild(lMax);
    const lTrL = el('label');
    const lTr = el('input');
    lTr.type = 'checkbox';
    lTr.checked = settings.llm.translate;
    lTrL.append(lTr, document.createTextNode(' Also use it for translating titles, blurbs and tags (slower, better names)'));
    llmBox.append(lOnL, lApiL, lUrlL, lModL, lMaxL, lTrL, el('div', 'pnp-note',
      'Runs on your computer, free. For Japanese and Chinese, Qwen models work well (e.g. qwen2.5:7b, or 14b if you have the memory). ' +
      'Ollama needs OLLAMA_ORIGINS=* set before starting it; in LM Studio, start the local server. ' +
      'Known names (your groups, glossary and Pixiv\'s tag translations) are given to the model; it leaves unknown names untranslated.'));
    m.appendChild(llmBox);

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
    const save = el('button', 'pnp-btn pnp-primary', 'Save');
    row.append(clear, cancel, save);
    m.appendChild(row);

    const close = () => bg.remove();
    closeOnBackdrop(bg, close);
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
      settings.display = disp.value;
      Object.assign(settings.llm, {
        enabled: lOn.checked, api: lApi.value, url: lUrl.value.trim() || DEFAULTS.llm.url,
        model: lMod.value.trim() || DEFAULTS.llm.model, maxChars: Math.max(1000, Number(lMax.value) || 5000), translate: lTr.checked,
      });
      llmDownUntil = 0;
      settings.glossary = ta.value;
      saveSettings();
      userGlossCache = null;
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

  // Search composer: build the query from saved groups and typed names,
  // check or edit it, then send it to Pixiv's search.
  function groupBlock(g, neg) {
    const tags = [...new Map(g.tags.map((t) => [t.replace(/\s+/g, '').toLowerCase(), t.replace(/\s+/g, '')])).values()];
    if (neg) return tags.map((t) => '-' + t).join(' ');
    return tags.length > 1 ? '(' + tags.join(' OR ') + ')' : tags[0];
  }
  function insertAtCursor(ta, text) {
    const a = ta.selectionStart != null ? ta.selectionStart : ta.value.length;
    const b = ta.selectionEnd != null ? ta.selectionEnd : a;
    const before = ta.value.slice(0, a).replace(/\s*$/, '');
    const after = ta.value.slice(b).replace(/^\s*/, '');
    ta.value = (before ? before + ' ' : '') + text + (after ? ' ' + after : '');
    const pos = (before ? before.length + 1 : 0) + text.length;
    ta.focus();
    ta.setSelectionRange(pos, pos);
  }

  // Pixiv's own search-box suggestions. They match English and romaji too,
  // so typing "yixuan" finds 仪玄 / イーシェン.
  async function pixivSuggest(word) {
    const r = await fetch('/rpc/cps.php?keyword=' + encodeURIComponent(word) + '&lang=en', { credentials: 'include' });
    const j = await r.json();
    const out = [];
    for (const c of (j.candidates || [])) {
      const tag = c.tag_name || c.tag;
      if (!tag) continue;
      const en = c.tag_translation || (c.translation && c.translation.en) || '';
      out.push({ tag, en, count: Number(c.access_count) || 0 });
    }
    learnFromTags(out.filter((x) => x.en && !CJK.test(x.en)).map((x) => ({ tag: x.tag, en: x.en })));
    return out.slice(0, 12);
  }
  function attachSuggest(input, onPick) {
    const wrap = el('div', 'pnp-sugwrap');
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    const box = el('div', 'pnp-sug');
    box.style.display = 'none';
    wrap.appendChild(box);
    let items = [];
    let hi = -1;
    let timer = null;
    let seq = 0;
    const hide = () => { box.style.display = 'none'; hi = -1; };
    const paint = () => [...box.children].forEach((c, i) => c.classList.toggle('pnp-sug-hi', i === hi));
    const pick = (it) => { hide(); onPick(it.tag, it); };
    input.addEventListener('input', () => {
      clearTimeout(timer);
      const v = input.value.trim();
      if (v.length < 1) { hide(); return; }
      timer = setTimeout(async () => {
        const my = ++seq;
        let res = [];
        try { res = await pixivSuggest(v); } catch (e) { res = []; }
        if (my !== seq) return;
        // your groups first
        const low = v.toLowerCase();
        const mine = groups.filter((g) => g.name.toLowerCase().includes(low) || g.tags.some((t) => t.toLowerCase().includes(low)))
          .map((g) => ({ tag: g.name, en: 'saved group · ' + g.tags.length + ' tags', group: g }));
        items = mine.concat(res);
        box.textContent = '';
        items.forEach((it) => {
          const row = el('div', 'pnp-sug-item');
          row.appendChild(el('span', null, it.tag));
          const en = it.en || canonicalTag(it.tag) || '';
          if (en && en !== it.tag) row.appendChild(el('span', 'pnp-sug-en', en));
          row.addEventListener('mousedown', (e) => { e.preventDefault(); pick(it); });
          box.appendChild(row);
        });
        hi = -1;
        box.style.display = items.length ? '' : 'none';
      }, 250);
    });
    input.addEventListener('keydown', (e) => {
      if (box.style.display === 'none') return;
      if (e.key === 'ArrowDown') { hi = Math.min(items.length - 1, hi + 1); paint(); e.preventDefault(); }
      else if (e.key === 'ArrowUp') { hi = Math.max(-1, hi - 1); paint(); e.preventDefault(); }
      else if (e.key === 'Enter' && hi >= 0) { e.preventDefault(); e.stopImmediatePropagation(); pick(items[hi]); }
      else if (e.key === 'Escape') hide();
    });
    input.addEventListener('blur', () => setTimeout(hide, 150));
  }

  // A line of the batch list, or a typed name: saved group > known aliases
  // A typed term or batch line is used exactly as written. Only a saved
  // group's exact name expands, into that group's tags.
  function expandTerm(line) {
    const v = line.trim();
    const g = groups.find((x) => x.name.toLowerCase() === v.toLowerCase());
    if (g) return groupBlock(g, false);
    return v;
  }
  const normQ = (q) => q.replace(/\s+/g, ' ').trim();
  // Open tabs in a fixed order: one at a time, each added to the end of the tab bar.
  // (Opened all at once, they can finish in any order.)
  async function openTabsInOrder(urls) {
    for (const u of urls) {
      GM_openInTab(location.origin + u, { active: false, insert: false });
      await new Promise((r) => setTimeout(r, 400));
    }
  }
  const searchUrl = (query, where, params) => '/tags/' + encodeURIComponent(query) + (where ? '/' + where : '') +
    (params ? '?' + params : '');
  // Sort order and filters: taken from the search page you're on, else the last one used.
  // Settings for a new search: the current search page's own settings (they came
  // from Pixiv), page 1, and a sort order only if you picked one.
  function searchParams(order) {
    const onSearch = /^\/tags\//.test(location.pathname);
    const sp = new URLSearchParams(onSearch ? location.search : '');
    sp.delete('p');
    if (order) sp.set('order', order);
    return sp.toString();
  }
  if (/^\/tags\//.test(location.pathname)) {
    const sp = new URLSearchParams(location.search);
    sp.delete('p');
    GM_setValue('searchParams', sp.toString());
  }

  function openSearch() {
    if (document.querySelector('.pnp-modal-bg')) return;
    const bg = el('div', 'pnp-modal-bg');
    const m = el('div', 'pnp-modal');
    bg.appendChild(m);
    m.appendChild(el('h3', null, 'Search'));

    m.appendChild(el('div', 'pnp-note', 'Click a group to add all its tags (joined with OR). Click − to exclude it instead.'));
    // how added things join the query
    let addMode = 'and';
    const modeRow = el('div', 'pnp-moderow');
    modeRow.appendChild(el('span', 'pnp-note', 'Add as:'));
    const modeHint = el('span', 'pnp-note');
    const HINTS = {
      and: 'must also have it',
      or: 'either it or the last term/group in the query, e.g. (A OR B)',
      not: 'exclude it',
    };
    const modeBtns = {};
    for (const [k, label] of [['and', 'AND'], ['or', 'OR'], ['not', 'NOT']]) {
      const bt = el('button', 'pnp-btn pnp-mode', label);
      bt.addEventListener('click', () => { addMode = k; paintMode(); });
      modeBtns[k] = bt;
      modeRow.appendChild(bt);
    }
    modeRow.appendChild(modeHint);
    const paintMode = () => {
      for (const k in modeBtns) modeBtns[k].classList.toggle('pnp-primary', k === addMode);
      modeHint.textContent = HINTS[addMode];
    };
    m.appendChild(modeRow);
    const chips = el('div', 'pnp-chips');
    m.appendChild(chips);
    const q = el('textarea', 'pnp-search-q');
    paintMode();
    // Add tags to the query the way the AND / OR / NOT switch says.
    const addToQuery = (tags, mode) => {
      tags = [...new Set(tags.map((t) => t.replace(/\s+/g, '')).filter(Boolean))];
      if (!tags.length) return;
      mode = mode || addMode;
      if (mode === 'not') { insertAtCursor(q, tags.map((t) => '-' + t).join(' ')); return; }
      if (mode === 'or') {
        const fams = parseQuery(q.value);
        let i = fams.length - 1;
        while (i >= 0 && fams[i].neg) i--;
        if (i >= 0) {
          for (const t of tags) if (!fams[i].terms.includes(t)) fams[i].terms.push(t);
          q.value = serializeQuery(fams);
          q.focus();
          return;
        }
      }
      insertAtCursor(q, tags.length > 1 ? '(' + tags.join(' OR ') + ')' : tags[0]);
    };
    const termTags = (v) => {
      const g = groups.find((x) => x.name.toLowerCase() === v.trim().toLowerCase());
      return g ? g.tags : [v.trim()];
    };

    const renderChips = () => {
      chips.textContent = '';
      for (const g of groups) {
        const c = el('span', 'pnp-chip');
        const add = el('button', 'pnp-chip-add', g.name);
        add.title = g.tags.join(' · ');
        add.addEventListener('click', () => addToQuery(g.tags));
        const neg = el('button', 'pnp-chip-neg', '−');
        neg.title = 'Exclude ' + g.name;
        neg.addEventListener('click', () => insertAtCursor(q, groupBlock(g, true)));
        c.append(add, neg);
        chips.appendChild(c);
      }
      const fromQ = el('button', 'pnp-btn', 'Save query as group…');
      fromQ.title = 'Make a group from the tags in the query box (excluded -tags are left out)';
      fromQ.addEventListener('click', () => {
        const tagsInQ = parseQuery(q.value).filter((f) => !f.neg).flatMap((f) => f.terms);
        const uniq = [...new Set(tagsInQ)];
        if (!uniq.length) { q.focus(); return; }
        const guess = canonicalTag(uniq[0]) || uniq.find((t) => !CJK.test(t)) || uniq[0];
        const name = (prompt('Name for the new group (' + uniq.length + ' tag' + (uniq.length === 1 ? '' : 's') + '):', guess) || '').trim();
        if (!name) return;
        const existing = groups.find((g) => g.name.toLowerCase() === name.toLowerCase());
        if (existing) {
          if (!confirm('Add these tags to the existing group "' + existing.name + '"?')) return;
          for (const t of uniq) if (!existing.tags.includes(t)) existing.tags.push(t);
        } else groups.push({ name, tags: uniq });
        saveGroups();
        renderChips();
      });
      chips.appendChild(fromQ);
      const manage = el('button', 'pnp-btn', 'Edit groups…');
      manage.addEventListener('click', () => openGroups(renderChips));
      chips.appendChild(manage);
    };
    renderChips();

    const nameRow = el('div', 'pnp-addmenu-row');
    const inp = el('input', 'pnp-search-in');
    inp.type = 'text';
    inp.placeholder = 'Type a tag in English, romaji or anything; pick a suggestion or press Add (added as written)';
    const addName = el('button', 'pnp-btn', 'Add');
    nameRow.append(inp, addName);
    m.appendChild(nameRow);
    const doAddName = () => {
      const v = inp.value.trim();
      if (!v) return;
      addToQuery(termTags(v));
      inp.value = '';
    };
    // picking a suggestion adds that tag together with every alias already known for it
    attachSuggest(inp, (tag, it) => { addToQuery(it.group ? it.group.tags : [tag]); inp.value = ''; });
    addName.addEventListener('click', doAddName);
    inp.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); doAddName(); } });

    const qHead = el('div', 'pnp-qhead');
    qHead.appendChild(el('span', null, 'Query that will be sent to Pixiv (edit freely; a space means AND):'));
    // select tags in the query and turn them into one OR bracket
    const orSel = el('button', 'pnp-btn', 'OR');
    orSel.title = 'Select tags in the query, then click: "A B C" becomes "(A OR B OR C)". With nothing selected, inserts OR.';
    orSel.addEventListener('mousedown', (e) => e.preventDefault()); // keep the selection
    orSel.addEventListener('click', () => {
      const a0 = q.selectionStart;
      const b0 = q.selectionEnd;
      if (a0 == null || a0 === b0) { insertAtCursor(q, 'OR'); return; }
      const tags = parseTagList(q.value.slice(a0, b0)).filter((t) => !t.startsWith('-'));
      if (!tags.length) return;
      const rep = tags.length > 1 ? '(' + tags.join(' OR ') + ')' : tags[0];
      q.value = q.value.slice(0, a0) + rep + q.value.slice(b0);
      q.focus();
      q.setSelectionRange(a0, a0 + rep.length);
    });
    qHead.appendChild(orSel);
    m.appendChild(qHead);
    const cur = currentSearch();
    q.value = cur ? cur.query : GM_getValue('lastQuery', '');
    m.appendChild(q);

    // batch: the query above + each line, as separate searches
    const batch = el('details', 'pnp-batch');
    batch.appendChild(el('summary', null, 'Batch: the query above + each of these, as separate searches'));
    const bta = el('textarea', 'pnp-batch-ta');
    bta.placeholder = 'One tag per line, used exactly as written.\nA saved group\'s name adds all of its tags.\ne.g.\n水着\n制服\nZenless Zone Zero';
    bta.value = GM_getValue('batchLines', '');
    const binp = el('input', 'pnp-search-in');
    binp.placeholder = 'Add a line: type and pick a suggestion';
    const bprev = el('div', 'pnp-note pnp-batch-prev');
    const bgo = el('button', 'pnp-btn pnp-primary', 'Run batch');

    // presets: named lists of lines (optionally with the main query)
    let presets = GM_getValue('batchPresets', []);
    const prow = el('div', 'pnp-addmenu-row pnp-presets');
    const psel = el('select');
    const pSave = el('button', 'pnp-btn', 'Save as preset…');
    const pDel = el('button', 'pnp-btn', 'Delete');
    const pQL = el('label', 'pnp-note');
    const pQ = el('input');
    pQ.type = 'checkbox';
    pQL.append(pQ, document.createTextNode(' include the main query'));
    const paintPresets = (selected) => {
      psel.textContent = '';
      const o0 = el('option', null, presets.length ? 'Load a preset…' : 'No presets yet');
      o0.value = '';
      psel.appendChild(o0);
      for (const pr of presets) {
        const o = el('option', null, pr.name + ' (' + pr.lines.split('\n').filter((l) => l.trim()).length + (pr.query ? ', with query' : '') + ')');
        o.value = pr.name;
        psel.appendChild(o);
      }
      psel.value = selected || '';
      pDel.disabled = !psel.value;
    };
    paintPresets();
    psel.addEventListener('change', () => {
      pDel.disabled = !psel.value;
      const pr = presets.find((x) => x.name === psel.value);
      if (!pr) return;
      bta.value = pr.lines;
      if (pr.query) q.value = pr.query;
      paintBatch();
    });
    pSave.addEventListener('click', () => {
      if (!bta.value.trim()) { bprev.textContent = 'Add some lines first.'; return; }
      const name = (prompt('Name for this preset:', psel.value || '') || '').trim();
      if (!name) return;
      const entry = { name, lines: bta.value.trim(), query: pQ.checked ? normQ(q.value) : '' };
      const i = presets.findIndex((x) => x.name === name);
      if (i >= 0) {
        if (!confirm('Replace the preset "' + name + '"?')) return;
        presets[i] = entry;
      } else presets.push(entry);
      GM_setValue('batchPresets', presets);
      paintPresets(name);
    });
    pDel.addEventListener('click', () => {
      if (!psel.value || !confirm('Delete the preset "' + psel.value + '"?')) return;
      presets = presets.filter((x) => x.name !== psel.value);
      GM_setValue('batchPresets', presets);
      paintPresets();
    });
    prow.append(psel, pSave, pDel);
    batch.append(prow, pQL, bta, binp, bprev, bgo);
    if (presets.length || bta.value.trim()) batch.open = true;
    m.appendChild(batch);
    attachSuggest(binp, (tag, it) => {
      bta.value = bta.value.replace(/\s*$/, '') + (bta.value.trim() ? '\n' : '') + (it.group ? it.group.name : tag);
      binp.value = '';
      paintBatch();
    });
    const batchQueries = () => bta.value.split('\n').map((l) => l.trim()).filter(Boolean)
      .map((l) => ({ label: l, query: normQ(q.value + ' ' + expandTerm(l)) }));
    const paintBatch = () => {
      const bq = batchQueries();
      bprev.textContent = bq.length ? bq.length + ' searches. First: ' + bq[0].query : '';
    };
    bta.addEventListener('input', paintBatch);
    q.addEventListener('input', paintBatch);
    paintBatch();

    const row = el('div', 'pnp-row');
    const clearB = el('button', 'pnp-btn', 'Clear');
    const where = el('select');
    for (const [v, t] of [['novels', 'Novels'], ['artworks', 'Illustrations & manga'], ['', 'Everything']]) {
      const o = el('option', null, t);
      o.value = v;
      const want = cur ? cur.section.replace('/', '') : GM_getValue('searchWhere', 'novels');
      if (want === v) o.selected = true;
      where.appendChild(o);
    }
    const sort = el('select');
    for (const [v, t] of [['', "Pixiv's default sort"], ['date', 'Oldest first'], ['popular_d', 'Popular (Premium)']]) {
      const o = el('option', null, t);
      o.value = v;
      if (v === '') o.selected = true;
      sort.appendChild(o);
    }
    const cancel = el('button', 'pnp-btn', 'Cancel');
    const go = el('button', 'pnp-btn pnp-primary', 'Search');
    row.append(clearB, where, sort, cancel, go);
    m.appendChild(row);

    const close = () => bg.remove();
    closeOnBackdrop(bg, close);
    cancel.addEventListener('click', close);
    clearB.addEventListener('click', () => { q.value = ''; q.focus(); });
    bgo.addEventListener('click', () => {
      const bq = batchQueries();
      if (!bq.length) return;
      GM_setValue('batchLines', bta.value);
      GM_setValue('lastQuery', normQ(q.value));
      const params = searchParams(sort.value);
      GM_setValue('batch', { items: bq, where: where.value, params });
      // every search in its own tab, in list order
      openTabsInOrder(bq.map((it) => searchUrl(it.query, where.value, params)));
      close();
    });
    go.addEventListener('click', () => {
      const query = q.value.replace(/\s+/g, ' ').trim();
      if (!query) return;
      GM_setValue('lastQuery', query);
      GM_setValue('searchWhere', where.value);
      location.href = searchUrl(query, where.value, searchParams(sort.value));
    });
    document.body.appendChild(bg);
    q.focus();
  }

  // Groups manager: one row per group, tags separated by |
  // "A OR B OR C", "A | B", "A, B" or "A B": Pixiv tags have no spaces, so any of these separate tags.
  function parseTagList(str) {
    const out = [];
    const count = (x, re) => (x.match(re) || []).length;
    for (const t of String(str).split(/\s+OR\s+|[|｜,，、]|\s+/)) {
      let v = t.trim();
      // strip query brackets around a group "(A OR B)", but keep brackets that belong
      // to a tag, like ロビン(スターレイル)
      while (/^[(（]/.test(v) && count(v, /[(（]/g) > count(v, /[)）]/g)) v = v.slice(1);
      while (/[)）]$/.test(v) && count(v, /[)）]/g) > count(v, /[(（]/g)) v = v.slice(0, -1);
      v = v.trim();
      if (v && v !== 'OR' && !out.includes(v)) out.push(v);
    }
    return out;
  }

  function openGroups(onDone) {
    const bg = el('div', 'pnp-modal-bg pnp-modal-top');
    const m = el('div', 'pnp-modal');
    bg.appendChild(m);
    m.appendChild(el('h3', null, 'Saved groups'));
    m.appendChild(el('div', 'pnp-note', 'Each group is one character, game or theme, with every tag that means it: write them as A OR B OR C (spaces, commas or | work too). ' +
      'Groups are used for search, and their tags are merged under the group name across Pixiv.'));
    const list = el('div', 'pnp-glist');
    m.appendChild(list);
    const rows = [];
    const addRow = (g) => {
      const r = el('div', 'pnp-grow');
      const name = el('input', 'pnp-gname');
      name.value = g.name;
      name.placeholder = 'Name';
      const tags = el('input', 'pnp-gtags');
      tags.value = g.tags.join(' OR ');
      tags.placeholder = 'tag OR tag OR tag';
      const add = el('input', 'pnp-gadd');
      add.placeholder = '+ tag (suggestions)';
      const del = el('button', 'pnp-btn', 'Delete');
      del.addEventListener('click', () => { r.remove(); rows.splice(rows.indexOf(r), 1); });
      r.append(name, tags, add, del);
      attachSuggest(add, (tag) => {
        const cur = parseTagList(tags.value);
        if (!cur.includes(tag)) cur.push(tag);
        tags.value = cur.join(' OR ');
        add.value = '';
      });
      r._get = () => ({ name: name.value.trim(), tags: parseTagList(tags.value) });
      rows.push(r);
      list.appendChild(r);
      return name;
    };
    groups.forEach(addRow);
    const row = el('div', 'pnp-row');
    const newB = el('button', 'pnp-btn', 'New group');
    newB.addEventListener('click', () => addRow({ name: '', tags: [] }).focus());
    const cancel = el('button', 'pnp-btn', 'Cancel');
    const save = el('button', 'pnp-btn pnp-primary', 'Save');
    row.append(newB, cancel, save);
    m.appendChild(row);
    const close = () => bg.remove();
    cancel.addEventListener('click', close);
    save.addEventListener('click', () => {
      groups = rows.map((r) => r._get());
      saveGroups();
      close();
      if (onDone) onDone();
    });
    document.body.appendChild(bg);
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
  function addTagToGroup(tag, g) {
    if (!g.tags.some((t) => t.toLowerCase() === tag.toLowerCase())) g.tags.push(tag);
    saveGroups();
  }

  let addMenu = null;
  function closeAddMenu() { if (addMenu) { addMenu.remove(); addMenu = null; } }
  let downInMenu = false;
  document.addEventListener('mousedown', (e) => { downInMenu = !!(addMenu && addMenu.contains(e.target)); }, true);
  document.addEventListener('click', (e) => {
    if (addMenu && !downInMenu && !addMenu.contains(e.target) && !e.target.closest('.pnp-add')) closeAddMenu();
    downInMenu = false;
  });

  function openAddMenu(btn, tag) {
    closeAddMenu();
    const cur = currentSearch();
    if (!cur) return;
    const fams = parseQuery(cur.query);
    addMenu = el('div', 'pnp-addmenu');
    addMenu.appendChild(el('div', 'pnp-addmenu-h', tag));
    // save to a group
    addMenu.appendChild(el('div', 'pnp-note', 'Save to group:'));
    const grow = el('div', 'pnp-addmenu-row');
    const sel = el('select');
    const already = groups.find((g) => g.tags.some((t) => t.toLowerCase() === tag.toLowerCase()));
    for (const g of groups) {
      const o = el('option', null, g.name + ' (' + g.tags.length + ')');
      o.value = g.name;
      sel.appendChild(o);
    }
    const nw = el('option', null, 'New group…');
    nw.value = '__new__';
    sel.appendChild(nw);
    const guess = findGroupFor(fams.filter((f) => !f.neg).flatMap((f) => f.terms));
    if (guess) sel.value = guess.name;
    if (!groups.length) sel.value = '__new__';
    const saveB = el('button', 'pnp-btn', 'Save');
    grow.append(sel, saveB);
    addMenu.appendChild(grow);
    if (already) addMenu.appendChild(el('div', 'pnp-note', 'Already in: ' + already.name));
    saveB.addEventListener('click', () => {
      let g;
      if (sel.value === '__new__') {
        const name = prompt('Name for the new group:', canonicalTag(tag) || tag);
        if (!name) return;
        g = { name: name.trim(), tags: [] };
        groups.push(g);
      } else g = groups.find((x) => x.name === sel.value);
      addTagToGroup(tag, g);
      // if that group is part of this search, add the tag to the search too
      const i = fams.findIndex((f) => !f.neg && findGroupFor(f.terms) === g);
      if (i >= 0) { fams[i].terms.push(tag); goSearch(serializeQuery(fams), cur.section); }
      else { saveB.textContent = 'Saved ✓'; saveB.disabled = true; }
    });

    addMenu.appendChild(el('div', 'pnp-note', 'This search only:'));
    fams.forEach((f, i) => {
      if (f.neg) return;
      const name = canonicalTag(f.terms[0]) || f.terms[0];
      const b = el('button', 'pnp-btn', 'OR with ' + name + (f.terms.length > 1 ? ' (' + f.terms.length + ' tags)' : ''));
      b.addEventListener('click', () => {
        fams[i].terms.push(tag);
        goSearch(serializeQuery(fams), cur.section);
      });
      addMenu.appendChild(b);
    });
    const andBtn = el('button', 'pnp-btn', 'Add as a new required term');
    andBtn.addEventListener('click', () => { fams.push({ neg: false, terms: [tag] }); goSearch(serializeQuery(fams), cur.section); });
    const notBtn = el('button', 'pnp-btn', 'Exclude');
    notBtn.addEventListener('click', () => { fams.push({ neg: true, terms: [tag] }); goSearch(serializeQuery(fams), cur.section); });
    addMenu.append(andBtn, notBtn);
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
      if (a.dataset.pnpAdd || a.closest('.pnp-modal-bg, .pnp-pop, .pnp-addmenu')) continue;
      const tag = tagFromHref(a.getAttribute('href'));
      if (!tag || /\s/.test(tag) || inQuery.has(tag.toLowerCase())) continue;
      if (!a.textContent.trim()) continue;
      // Pixiv's English name is often a second link to the same tag: one + per tag
      const prev = a.previousElementSibling;
      if (prev && prev.matches('a[href*="/tags/"]') && tagFromHref(prev.getAttribute('href')) === tag) continue;
      a.dataset.pnpAdd = '1';
      const b = el('button', 'pnp-add', '+');
      b.title = 'Add "' + tag + '" to this search';
      b.addEventListener('click', (e) => { e.preventDefault(); e.stopPropagation(); openAddMenu(b, tag); });
      const shown = pixivOwnName(a, tag);
      (shown && shown.after !== a ? shown.after : a).insertAdjacentElement('afterend', b);
    }
  }
  new MutationObserver(() => { clearTimeout(scanAddButtons.t); scanAddButtons.t = setTimeout(scanAddButtons, 350); })
    .observe(document.body, { childList: true, subtree: true });
  scanAddButtons();

  // Batch bar: step through the searches of a batch
  function showBatchBar() {
    const b = GM_getValue('batch', null);
    const cur = currentSearch();
    if (!b || !b.items || !cur) return;
    const idx = b.items.findIndex((it) => normQ(it.query) === normQ(cur.query));
    if (idx < 0) return;
    const bar = el('div', 'pnp-batchbar');
    const prev = el('a', 'pnp-btn', '‹');
    const next = el('a', 'pnp-btn', '›');
    if (idx > 0) prev.href = searchUrl(b.items[idx - 1].query, b.where, b.params); else prev.classList.add('pnp-off');
    if (idx < b.items.length - 1) next.href = searchUrl(b.items[idx + 1].query, b.where, b.params); else next.classList.add('pnp-off');
    bar.appendChild(prev);
    b.items.forEach((it, i) => {
      const a = el('a', 'pnp-bitem' + (i === idx ? ' pnp-bcur' : ''), it.label);
      a.href = searchUrl(it.query, b.where, b.params);
      a.title = it.query;
      bar.appendChild(a);
    });
    bar.appendChild(next);
    const tabs = el('button', 'pnp-btn', 'Open all as tabs');
    tabs.addEventListener('click', () => openTabsInOrder(b.items.filter((it, i) => i !== idx)
      .map((it) => searchUrl(it.query, b.where, b.params))));
    const end = el('button', 'pnp-btn', '×');
    end.title = 'End batch';
    end.addEventListener('click', () => { GM_setValue('batch', null); bar.remove(); });
    bar.append(tabs, end);
    document.body.appendChild(bar);
  }
  showBatchBar();

  // Floating Search button: right edge, a bit below the middle, by default; drag it anywhere and it stays there.
  const searchBtn = el('button', 'pnp-btn pnp-search-btn', 'Search');
  searchBtn.title = 'Click to search · drag to move';
  const placeSearchBtn = () => {
    const pos = GM_getValue('searchBtnPos', null);
    if (!pos) { searchBtn.style.left = ''; searchBtn.style.top = ''; searchBtn.style.bottom = ''; searchBtn.style.right = ''; return; }
    const w = searchBtn.offsetWidth || 90;
    const h = searchBtn.offsetHeight || 40;
    searchBtn.style.left = Math.min(Math.max(0, pos.x * window.innerWidth), window.innerWidth - w) + 'px';
    searchBtn.style.top = Math.min(Math.max(0, pos.y * window.innerHeight), window.innerHeight - h) + 'px';
    searchBtn.style.bottom = 'auto';
    searchBtn.style.right = 'auto';
  };
  let drag = null;
  searchBtn.addEventListener('pointerdown', (e) => {
    const r = searchBtn.getBoundingClientRect();
    drag = { dx: e.clientX - r.left, dy: e.clientY - r.top, sx: e.clientX, sy: e.clientY, moved: false };
    searchBtn.setPointerCapture(e.pointerId);
  });
  searchBtn.addEventListener('pointermove', (e) => {
    if (!drag) return;
    if (!drag.moved && Math.abs(e.clientX - drag.sx) + Math.abs(e.clientY - drag.sy) < 6) return;
    drag.moved = true;
    searchBtn.style.cursor = 'grabbing';
    searchBtn.style.left = Math.min(Math.max(0, e.clientX - drag.dx), window.innerWidth - searchBtn.offsetWidth) + 'px';
    searchBtn.style.top = Math.min(Math.max(0, e.clientY - drag.dy), window.innerHeight - searchBtn.offsetHeight) + 'px';
    searchBtn.style.bottom = 'auto';
    searchBtn.style.right = 'auto';
  });
  searchBtn.addEventListener('pointerup', () => {
    if (!drag) return;
    const moved = drag.moved;
    drag = null;
    searchBtn.style.cursor = '';
    if (moved) {
      const r = searchBtn.getBoundingClientRect();
      GM_setValue('searchBtnPos', { x: r.left / window.innerWidth, y: r.top / window.innerHeight });
    } else openSearch();
  });
  window.addEventListener('resize', placeSearchBtn);
  document.body.appendChild(searchBtn);
  placeSearchBtn();
  GM_registerMenuCommand('Reset Search button position', () => { GM_setValue('searchBtnPos', null); placeSearchBtn(); });

  GM_registerMenuCommand('Search', openSearch);
  GM_registerMenuCommand('Saved groups', () => openGroups());
  GM_registerMenuCommand('Settings', openSettings);
  GM_registerMenuCommand('Local LLM on / off', () => {
    settings.llm.enabled = !settings.llm.enabled;
    llmDownUntil = 0;
    saveSettings();
    rerenderAll();
  });
})();
