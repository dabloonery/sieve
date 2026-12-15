# Sieve

Turn open tabs into notes.

Sieve is a Chrome extension that lives in the side panel. Tick the tabs you are done with and Sieve writes a short Markdown note of them. Then it closes the tabs and keeps the set in Closed Sessions, so you can reopen all of them later in one click.

![Sieve's side panel with a note of five trip tabs: each link, a highlighted line, and a button to save the note and close the tabs.](store/1-save-as-a-note.png)

- **Works with any OpenAI-compatible server, including llama.cpp.** Sieve can compare what the pages say, list dates and to-dos, or pull claims into a table. Point it at llama.cpp's `llama-server`, LM Studio, vLLM or anything else that serves `/v1/chat/completions`, or use Ollama or the model built into Chrome. Hosted services such as OpenRouter work too, with your own key.
- **No AI needed.** Links & Quotes Only saves the titles, links and any lines you highlighted.
- **Saved quotes.** Highlight a line on any page and press Alt+S, or right-click and save it.
- **Paper details, if you want them.** Turn on Look up papers in Settings and, when a tab is an arXiv, DOI, PubMed or journal page, Sieve adds a citation, the authors, the year and the abstract to the note.
- **Send it to Zotero.** Turn on I use Zotero in Settings and a ZOTERO button sends the note's papers (with their details) and pages to the collection you have open in Zotero. If Zotero isn't open, you get a .ris file instead.
- **Archive your sources.** Turn on Archive sources in Settings and an ARCHIVE button saves each page in the note to the Wayback Machine and puts a link to the archived copy next to the original.
- **Take the note anywhere.** Copy it into Google Docs, Word or Notion with the headings and links kept, save it as a PDF, download a .md file, or send it to Obsidian.

Sieve is free. It has no account, no server and no analytics.

More at [dabloonery.com/sieve](https://dabloonery.com/sieve).

![The comparison Sieve wrote of three research tabs with a local model.](store/3-compare-with-ai.png)

The pages in these screenshots are made up.

## Install

Get it from the [Chrome Web Store](https://chromewebstore.google.com/detail/sieve-turn-open-tabs-into/pihpbhjfabecphgoflbmjeckbgglecil). It works in Edge, Brave and Vivaldi from there too.

To run the code as it is here instead:

1. Download this repo (Code, then Download ZIP) and unzip it, or `git clone https://github.com/dabloonery/sieve`.
2. Open `chrome://extensions` and turn on Developer mode (top right).
3. Click **Load unpacked** and pick the folder that has `manifest.json` in it.
4. Click the Sieve icon in the toolbar, or press Alt+Shift+S, to open the side panel.

It works in Chrome, Edge, Brave and Vivaldi (version 116 or newer). There is nothing to build: the folder is the extension.

After you change a file, press the reload arrow on Sieve's card in `chrome://extensions`, then close and reopen the side panel.

## Setting up AI

The first time you open Sieve it checks what you have (Ollama, llama.cpp, LM Studio, Chrome's built-in model) and suggests one. You can change it any time in Settings.

### llama.cpp, LM Studio, vLLM or any OpenAI-compatible server

Sieve talks to the OpenAI chat completions API with streaming, so any server that offers it works. In Settings, pick "OpenAI-compatible server" and press the button for your server to fill in its usual address, or type your own (it ends in `/v1`). Press REFRESH and Sieve lists the server's models from `/v1/models`. If the server has one model loaded, Sieve picks it. Leave the API key empty if your server doesn't use one.

| Server | Address Sieve fills in | Start it with |
| --- | --- | --- |
| llama.cpp | `http://127.0.0.1:8080/v1` | `llama-server -m your-model.gguf -c 16384` |
| LM Studio | `http://127.0.0.1:1234/v1` | Developer tab, Start server |
| vLLM | `http://127.0.0.1:8000/v1` | `vllm serve <model>` |
| OpenRouter | `https://openrouter.ai/api/v1` | Needs your OpenRouter key |

Give the server a context of 16,384 tokens or more (`-c 16384` for llama-server, Context Length in LM Studio) so several tabs fit. If the pages are still too long, Sieve shortens the page text to the size the server reports and says so when it's done.

The first time Sieve talks to a server, Chrome asks you to let it reach that address. You don't need to turn on CORS in your server. The same qwen3 4B model that works well in Ollama is a good start here too.

### Ollama

[Ollama](https://ollama.com) runs models on your own computer, so page text never leaves it.

1. Install Ollama and open it (or run `ollama serve`).
2. Get a model. Sieve's default is a good fit for most laptops:

   ```
   ollama pull qwen3:4b-instruct-2507
   ```

   `qwen3:8b` writes better notes if you have the memory for it. `llama3.2:3b` is a smaller option for older machines.
3. In Sieve's Settings, pick Ollama and press refresh next to the model list.

Sieve sets Ollama's context size (`num_ctx`) on every request to fit the pages, up to 16,384 tokens. You can raise that limit in Settings, Advanced. Past it, Sieve shortens each page evenly instead of letting Ollama cut off the start of the text.

You don't need to set `OLLAMA_ORIGINS`. Ollama turns away requests from extensions, so Sieve sets a local Origin header on its own requests to `127.0.0.1:11434` and `localhost:11434`, and only on those (see `background.js`). If you run Ollama at another address, enter it in Settings and Chrome will ask for access to it.

### Chrome's built-in AI

Recent versions of Chrome on desktop include a small model (Gemini Nano). If your computer meets Google's requirements, Sieve can use it with no setup. Chrome downloads the model the first time it is used. Edge, Brave and Vivaldi don't have it.

## Privacy

Sieve reads a page only when you ask it to: when you tick tabs and press Save note & close (or write a note without closing), or save a quote. Page text goes only to the AI you picked. With a server on your own computer (llama.cpp, LM Studio, Ollama) or Chrome's built-in AI, it stays on your computer. An API key you enter is kept only in your browser.

Your settings, saved quotes and closed sessions are kept in your browser's extension storage. Nothing is sent to dabloonery.

The Zotero button talks only to the Zotero app on your own computer (`127.0.0.1:23119`). Chrome asks for access to it when you turn the button on.

Archive sources is off until you turn it on. The ARCHIVE button sends the addresses of the note's pages (never their text) to the Internet Archive, which saves public copies. It skips local and private-network addresses, and reuses a copy from the last 7 days when there is one.

Look up papers is off until you turn it on. When it's on and a tab is a paper, Sieve sends that paper's DOI, arXiv ID or PubMed ID (never the page, its address, or your other tabs) to [Semantic Scholar](https://www.semanticscholar.org/product/api). If Semantic Scholar is busy or doesn't know the paper, Sieve asks [OpenAlex](https://openalex.org) instead. Chrome asks for access to those two sites when you turn it on. If neither answers, the note is written without the paper details.

Sieve asks for access to all sites only the first time you include more than one tab, because it then needs to read pages other than the one in front of you. You can take that access away any time in `chrome://extensions`.

The full policy is at [dabloonery.com/sieve-privacy](https://dabloonery.com/sieve-privacy).

## How the code is laid out

Plain JavaScript, HTML and CSS. No framework, no bundler, no build step.

| File | What it does |
| --- | --- |
| `manifest.json` | Permissions, the side panel, and keyboard shortcuts. |
| `background.js` | Opens the side panel, adds the right-click menu and the Alt+S shortcut, and sets up the Ollama Origin rule. It keeps no state. |
| `sidepanel.html`, `sidepanel.css` | The panel. |
| `zotero.js` | Sends items to the Zotero app through its local connector, or saves them as a .ris file. It has nothing Sieve-specific in it, so other extensions can copy it. |
| `sidepanel.js` | Everything else: reading tabs, talking to the AI, writing the note, export, saved quotes and Closed Sessions. All data is kept in `chrome.storage.local`. |

With more than one tab, Sieve asks the model for a short note on each page first, then writes the final note from those. That keeps small local models (3B to 8B) on track.

Every feature is free. Sieve has no paid tier, no license key and no payments.

| Also here | What it's for |
| --- | --- |
| `scripts/pack.mjs` | `node scripts/pack.mjs` checks the package and writes `dist/sieve-<version>.zip` for the stores. GitHub Actions runs it, and a syntax check, on every pull request. |
| `store/` | The store screenshots and promo tiles, and the script that redraws them from the real panel (see `store/README.md`). |

## Bugs and ideas

Open an [issue](https://github.com/dabloonery/sieve/issues). If you send a pull request, keep to the no-build, no-dependency setup above.

## License

Apache License 2.0. See [LICENSE](LICENSE) and [NOTICE](NOTICE).

Copyright 2026 dabloonery.
