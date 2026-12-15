# Pixiv Novel Peek

A free userscript that makes Pixiv novel listings easier to browse. No paid APIs.

## What it does
- **Descriptions on listing pages.** Search, tag, ranking and bookmark cards show each novel's description, translated to English.
- **English tags.** Uses Pixiv's own community tag translations (which usually have the official character names), then your own glossary. Tags with no translation get a machine guess, marked with `≈`.
- **Name glossary.** Your `日本語 = English` entries are swapped into the text *before* translating, so names come out right. Character names from Pixiv's tag translations are picked up automatically too.
- **Compilations.** Shows a contents list built from the author's `[chapter:]` headings. For short-story collections and logs (短編集 / まとめ / ログ / 再録 / 合集…), it falls back to splitting at divider lines (◆◇◆, ＊＊＊) or one story per page.
- **List-style novels.** When a novel is a list of links to other Pixiv novels, each linked novel gets its own entry with title, length, tags and description.
- **Narrow cards** (carousels, cover grids) show the same info in a popup when you hover.

## Across all of Pixiv
- **Tag names everywhere.** Tag links on any page (artworks, manga, novels) get their English name. Tags naming the same character or game are merged: the first shows the name, the rest are dimmed.
- **Learns aliases as you browse.** Pixiv's own data includes tag translations, often linking a Japanese tag to its Chinese spellings. The script picks these up from every page you visit, so new characters link up without you listing them.
- **Alias search** (button at bottom right). Type `Yixuan, ZZZ, -BL` and it builds `(all Yixuan tags) (all ZZZ tags) -BL tags` as a Pixiv search for novels, artworks or both. **Find more aliases** asks Pixiv for related tags with the same English name.
- **"+" on search pages.** Every tag on a search results page, related tags included, gets a small **+**: add it to one of your search's OR groups, add it as a new required term, or exclude it. Ticking "remember" saves it as an alias for next time.
- **Your glossary.** `a | b | c = Name` merges tags Pixiv hasn't linked.

## Translation (free)
- **Auto** (default): Chrome's built-in on-device translator if its language model is already downloaded, otherwise Google Translate's free endpoint.
- **Chrome only**: waits for the model to download the first time.
- **Google only** / **Off**.

## Install
1. Install [Tampermonkey](https://www.tampermonkey.net/) or [Violentmonkey](https://violentmonkey.github.io/).
2. Open `pixiv-novel-peek.user.js` here, click **Raw**, and accept the install prompt.
3. Settings: the ⚙ button on any card, or the userscript menu.

Novel data is fetched slowly (2 at a time) and only for cards you scroll to, then cached for 7 days.
