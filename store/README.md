# Store images

What the Chrome Web Store and Edge Add-ons listings show. The listing text, permission notes and privacy policy are
in `STORE_SUBMISSION.md`, which stays out of the repo on purpose.

| File | Size | What it shows |
| --- | --- | --- |
| `1-close-and-reopen.png` | 1280 × 800 | Closed Sessions with the "Lisbon trip" set, one video tab left open |
| `2-a-note-for-each-set.png` | 1280 × 800 | The trip group and its Links & Quotes Only note (no AI) |
| `3-compare-with-ai.png` | 1280 × 800 | Three research tabs and a Cross-Tab Comparison from local AI |
| `4-saved-quotes.png` | 1280 × 800 | A highlighted line and the quote in Saved Quotes |
| `5-copy-or-pdf.png` | 1280 × 800 | The clean print page the PDF button opens, light theme |
| `promo-small-440x280.png` | 440 × 280 | Small promo tile |
| `promo-marquee-1400x560.png` | 1400 × 560 | Marquee (only needed to be featured) |

Every page in them is made up (`demo/`: sites ending in `.example`), and each screenshot says so. The browser
window is drawn, with no browser maker's marks.

## Redrawing them

```
store/make/make.sh               # capture the panel again, then frame
store/make/make.sh --no-capture  # reframe the captures already in store/make/raw/
```

Needs Chrome or Chromium, deno, and python3 with Pillow. `make.sh` loads a copy of the extension in headless
Chrome (with access to all sites granted up front, since a headless browser can't answer Chrome's permission
prompt; the store zip is unchanged), opens the pages in `demo/` as tabs and Sieve's panel as a tab beside them,
and drives the real panel (`make/shots.ts`). `make/art.html` frames each pair of captures under its headline.

The comparison in screenshot 3 is real model output, not written by hand: `demo/replay.json` holds the answer
qwen3:4b gave through Sieve's own prompts on the same three pages, recorded by the sieve-eval kit on 20 Nov 2026.
`make/server.ts` serves the pages and stands in for Ollama at `http://127.0.0.1:8080`, replaying that answer, so a
redraw needs no model or GPU. The extension copy's default Ollama address is pointed there too, and `make.sh`
stops if a real Ollama address is left in it, so a redraw can never send work to a model running on your computer.
