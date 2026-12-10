# Sieve roadmap

What's next for Sieve. Started 2026-12-10. Add new plans here as sections, not as new files.

## Where things stand

| Plan | State |
|---|---|
| Chrome Web Store | 1.0.0 live since 2026-12-09. New screenshots and description sent for review 2026-12-10 |
| Paper lookups (Semantic Scholar) | Being built (2026-12-10) |
| Zotero export | Being built alongside paper lookups (2026-12-10) |
| Archive sources (Wayback Machine) | Being built alongside paper lookups (2026-12-10) |
| "Brief" to "note" in the interface | Suggested for 1.0.1. Needs dabloonery's OK and new screenshots |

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

### 1.0.1: say "note" everywhere

The store and site say Sieve turns tabs into notes, but the panel still says "brief" in places (the Distill step,
the Copy and .md buttons' tooltips). Rename them to "note", then redraw the store screenshots.

## Ideas, not planned

- **Joplin export.** Joplin's desktop app has a local API (port 41184, with a token) that could take a note
  directly, like the Obsidian button. Small and local, but few people would use it. Revisit if someone asks.
- **AI inside the browser (WebLLM or Transformers.js).** Would give Edge, Brave and Vivaldi users AI without
  installing Ollama. It's a large download and a lot of work, and small in-browser models write weaker notes.
  Revisit if Chrome's built-in AI doesn't reach the other browsers.
