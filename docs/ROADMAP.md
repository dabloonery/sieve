# Sieve roadmap

What's next for Sieve. Started 2026-12-10. Add new plans here as sections, not as new files.

## Where things stand

| Plan | State |
|---|---|
| Chrome Web Store | 1.0.0 live since 2026-12-09. New screenshots and description sent for review 2026-12-10 |
| Paper lookups (Semantic Scholar) | Merged for 1.0.1 (PR 8) |
| Zotero export | Merged for 1.0.1 (PR 9) |
| Archive sources (Wayback Machine) | Merged for 1.0.1 (PR 10) |
| OpenAI-compatible servers up front (llama.cpp, LM Studio, vLLM) | Merged for 1.0.1 (PR 11) |
| "Brief" to "note" in the interface | Merged for 1.0.1 (PR 12, and the store summary in `manifest.json`) |
| One-press Save note & close, formats under More options | Merged for 1.0.1 (PR 12) |
| Store screenshots of the 1.0.1 panel | Redrawn (PR 13), not uploaded to the store yet |

## Ground rules

- Free. No account, no server of dabloonery's, no analytics.
- Sieve reads a page only when the person asks. Page text goes only to the AI they picked.
- Anything else that sends data out (a paper lookup, an archive request) is off until the person turns it on,
  sends as little as it can (a title or a link, never page text), and is named in the privacy policy, the README's
  Privacy section and the store listing in the same change.
- Plain JavaScript, no build step, no dependencies. `scripts/pack.mjs` ships only the files in its list.

## Next

### Paper lookups and Zotero

Find the paper behind a tab (DOI, title) through Semantic Scholar and add its citation to the note. Send the
sources of a note to Zotero through the Zotero connector on the person's own computer, so nothing leaves it.
Easement will reuse the same Zotero code for its citations, so keep it in one small file that can be copied.

### Archive sources

An opt-in "Archive sources" button saves each link in a note to the Internet Archive's Wayback Machine and adds the
archived copy next to the original, so links in old notes still work after pages change or vanish. Only the URLs
go to archive.org. It should handle the Archive's rate limits by going slowly and saying so, and it should show
which links didn't save.

### 1.0.1: OpenAI-compatible servers up front

People with their own llama.cpp or vLLM setup couldn't tell Sieve already worked with them: the option was called
"My own server" and the docs led with Ollama. 1.0.1 names it "OpenAI-compatible server (llama.cpp, LM Studio,
vLLM)", adds buttons that fill in each server's usual address, lists the server's models from `/v1/models`, finds
llama.cpp and LM Studio on the first screen, and shortens page text to fit when a server says the prompt is too long
for its context. Ollama requests already set `num_ctx`; past the "Longest input" setting the text is now shortened
evenly instead of Ollama cutting off its start without saying so. The README and store listing say "works with any
OpenAI-compatible server, including llama.cpp" first.

### 1.0.1: say "note" everywhere

The store and site say Sieve turns tabs into notes, but the panel still says "brief" in places (the Distill step,
the Copy and .md buttons' tooltips). Rename them to "note", then redraw the store screenshots.

### 1.0.1: one press to save and close

Simulated runs of a researcher with llama-server and a person with 40 tabs and no AI (2026-12-15) showed where
people got stuck: after ticking tabs you faced a four-way format grid and two big buttons, and Save & close kept only
links unless you pressed Distill first. Now one main button, SAVE NOTE & CLOSE, writes the note, saves it in Closed
Sessions and closes the tabs; if the note fails or is stopped, nothing is closed. With no AI it saves the links and
quotes instead, never a dead end. The kind of note and "write the note, keep the tabs" sit under More options,
which remembers whether it was open. The note no longer appears a few words at a time: the status line counts the
words and the finished note shows at once. Shift-click ticks a range of tabs. After a save, the old note leaves the
screen at the next tick. Closed Sessions are named after their first three tabs and get a find box at 8 or more.

## Ideas, not planned

- **Joplin export.** Joplin's desktop app has a local API (port 41184, with a token) that could take a note
  directly, like the Obsidian button. Small and local, but few people would use it. Revisit if someone asks.
- **AI inside the browser (WebLLM or Transformers.js).** Would give Edge, Brave and Vivaldi users AI without
  installing Ollama. It's a large download and a lot of work, and small in-browser models write weaker notes.
  Revisit if Chrome's built-in AI doesn't reach the other browsers.
