# Pixiv Novel Peek

A free userscript that makes Pixiv novel listings easier to browse. No paid APIs.

## What it does
- **Descriptions on listing pages.** Search, tag, ranking and bookmark cards show each novel's description, translated to English.
- **English tags.** Uses Pixiv's own community tag translations (which usually have the official character names), then your own glossary. Tags with no translation get a machine guess, marked with `≈`.
- **Name glossary.** Your `日本語 = English` entries are swapped into the text *before* translating, so names come out right. Character names from Pixiv's tag translations are picked up automatically too.
- **Compilations.** Shows a contents list built from the author's `[chapter:]` headings. For short-story collections and logs (短編集 / まとめ / ログ / 再録 / 合集…), it falls back to splitting at divider lines (◆◇◆, ＊＊＊) or one story per page.
- **Series.** Series cards on listings show the series' full description, episode count and length, and every episode as its own entry with title, tags and description. Episode rows on a series page get the same.
- **List-style novels.** When a novel is a list of links to other Pixiv novels, each linked novel gets its own entry with title, length, tags and description.
- **Narrow cards** (carousels, cover grids) show the same info in a popup when you hover.

## Across all of Pixiv
- **Tag names everywhere.** Tag links on any page (artworks, manga, novels) get their English name. Tags naming the same character or game are merged: the first shows the name, the rest are dimmed.
- **Learns aliases as you browse.** Pixiv's own data includes tag translations, often linking a Japanese tag to its Chinese spellings. The script picks these up from every page you visit, so new characters link up without you listing them.
- **Saved groups.** A group is one character, game or theme with every tag that means it, written `A OR B OR C`. Edit them under **Search → Edit groups…**, or build one from the query box with **Save query as group…**. Their tags are merged across Pixiv.
- **Search composer** (button on the right edge, below the middle; drag it anywhere, and "Reset Search button position" in the userscript menu puts it back). An **Add as: AND / OR / NOT** switch decides how added tags and groups join the query (OR extends the last bracket); the **OR** button turns selected tags in the query into `(A OR B OR C)`. Click groups to insert them as `(tag OR tag …)` blocks, or − to exclude; type in English or romaji and pick from Pixiv's own tag suggestions (added exactly as picked; aliases only come from groups you click); check or edit the finished query, then search novels, artworks or both, with Pixiv's default sort, oldest first, or popular (Premium). Searches made from a search page keep that page's filters.
- **Batch search.** One main query plus a list of tags, each run as its own search in its own tab, opened one at a time at the end of the tab bar so they stay in order (lines are used exactly as written; a saved group's name adds all its tags). A bar at the bottom of each tab steps through them. **Presets** save a list under a name (optionally with the main query) so you can reuse it with any character.
- **"+" on search pages.** Every tag on a search results page, related tags included, gets a small **+**: add it to one of your search's OR groups, add it as a new required term, or exclude it. **Save to group** adds it to one of your saved groups.
- **Your glossary.** `a | b | c = Name` merges tags Pixiv hasn't linked.

## Cards
On novel lists (search, ranking, bookmarks, user pages, series pages) the script replaces Pixiv's cards with its own in Pixiv's style: cover, full and translated title, author, length, likes, date, R-18 mark, full description, merged tags with **+**, contents or episodes, and summary. **Card view / Pixiv view** above the list switches back to Pixiv's own grid; Pixiv's page buttons, headings and a user page's tag filter stay as they are. Carousels are left as they are. ⚙ can instead put the info inside Pixiv's own cards, or in a hover popup.

## Local LLM (optional, off by default)
Summaries and better translation using a model on your own computer: free and private. Turn it on or off with the **AI** pill in any popup, the userscript menu, or ⚙.
- Works with **Ollama** (start it with `OLLAMA_ORIGINS=*` set) or **LM Studio / llama.cpp / KoboldCpp** (OpenAI-compatible server). Set the address and model in ⚙ → Local LLM; **Test & list models** checks the connection.
- Qwen models handle Japanese and Chinese well, e.g. `qwen2.5:7b` (or `14b` with enough memory).
- **Summarize** in a popup: a full plot summary from beginning to end. The whole text is read in parts that fit the model, then combined. Compilations get a full summary per piece; series get one per episode plus an overview. Long works take a while: the button shows progress, and clicking it again stops.
- Names: your groups, glossary and Pixiv's tag translations are swapped in and passed to the model. Names nobody knows yet are left in the original script rather than guessed.
- If it isn't running, the script says so and falls back to the normal translator.

## Translation (free)
- **Chrome's built-in translator** (default): runs on your computer, free, no limits, nothing sent to Google. The first time, a banner offers **Set up Chrome's translator**: one click downloads the Japanese, Simplified Chinese and Traditional Chinese models (Chrome only allows the download from a click). Needs desktop Chrome 138 or newer; in other browsers, use the local LLM or Google.
- **Chrome's translator, Google as backup**, **Google only** (can be rate-limited), or **Off**.

Each title, blurb and tag is translated on its own with its own language, so pages mixing Japanese and Chinese work (this isn't Chrome's whole-page translate). The language comes from kana, from characters only Simplified Chinese, Traditional Chinese or Japanese use, from Chrome's language detector where available, and otherwise from the novel the text belongs to. Requests are batched per language.

If Google starts refusing (too many requests), the script pauses Google for 30 minutes in every tab and says so; Chrome's translator and the local LLM keep working.

## Install
1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open `pixiv-novel-peek.user.js` here, click **Raw**, and accept the install prompt.
3. Settings: the ⚙ button on any card, or the userscript menu.

Novel data is fetched slowly (2 at a time) and only for cards you scroll to, then cached for 7 days.
