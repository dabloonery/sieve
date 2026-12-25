#!/bin/sh
# Redraws Sieve's store images in store/: five 1280x800 screenshots and the two promo tiles.
#   1. Copies the extension to a temp folder (with <all_urls> granted up front, since a headless browser can't answer
#      Chrome's permission prompt; the store zip is unchanged) and loads it in headless Chrome.
#   2. Opens the made-up pages in store/demo/ as tabs, and Sieve's panel as a tab beside them, and drives it
#      (shots.ts). The raw captures go to store/make/raw/.
#   3. Frames each capture under its headline with store/make/art.html.
# Needs google-chrome-stable or chromium, deno, and python3 with Pillow. Usage: store/make/make.sh
# (store/make/make.sh --no-capture redraws the frames from the captures already in store/make/raw/.)
cd "$(dirname "$0")" || exit 1
CHROME="${CHROME_BIN:-$(command -v google-chrome-stable || command -v chromium || echo chromium)}"
TMP="$(mktemp -d)"
if [ "$1" != "--no-capture" ]; then
  EXT="$TMP/ext"; mkdir -p "$EXT" raw
  cp -r ../../manifest.json ../../background.js ../../sidepanel.html ../../sidepanel.css ../../sidepanel.js ../../zotero.js ../../icons ../../fonts "$EXT/"
  python3 - "$EXT/manifest.json" <<'PY'
import json, sys
m = json.load(open(sys.argv[1])); m["host_permissions"].append("<all_urls>"); json.dump(m, open(sys.argv[1], "w"), indent=2)
PY
  # The copy's default Ollama address points at server.ts too, so nothing in this run can reach a real Ollama on this
  # computer (the panel checks its default address once before the seeded settings are in place).
  sed -i 's#127\.0\.0\.1:11434#127.0.0.1:8080#g; s#localhost:11434#127.0.0.1:8080#g' "$EXT"/*.js
  if grep -q 11434 "$EXT"/*.js; then echo "make.sh: a real Ollama address is still in the copy" >&2; exit 1; fi
  deno run -A server.ts >"${SERVER_LOG:-/dev/null}" 2>&1 &
  SRV=$!
  "$CHROME" --headless=new --no-sandbox --disable-gpu --user-data-dir="$TMP/profile" --remote-debugging-port=9224 \
    --enable-unsafe-extension-debugging --no-proxy-server --hide-scrollbars \
    --disable-background-timer-throttling --disable-renderer-backgrounding --disable-backgrounding-occluded-windows \
    --host-resolver-rules="MAP *.example 127.0.0.1:8080" \
    --window-size=1400,900 about:blank >/dev/null 2>&1 &
  CH=$!
  sleep 3
  EXT="$EXT" OUT="$PWD/raw" deno run -A shots.ts; CODE=$?
  kill $CH $SRV 2>/dev/null; wait $CH $SRV 2>/dev/null
  [ $CODE = 0 ] || { rm -rf "$TMP"; exit $CODE; }
fi
# Headless Chrome's viewport is shorter than its window, so each piece is shot in a taller window and cropped.
shoot() { # art width height out
  "$CHROME" --headless=new --no-sandbox --disable-gpu --hide-scrollbars --allow-file-access-from-files --virtual-time-budget=3000 \
    --force-device-scale-factor=1 --user-data-dir="$TMP/art" --screenshot="$TMP/s.png" --window-size="$2,$(($3 + 300))" \
    "file://$PWD/art.html?art=$1" 2>/dev/null
  python3 -c "import sys; from PIL import Image; Image.open(sys.argv[1]).convert('RGB').crop((0,0,int(sys.argv[2]),int(sys.argv[3]))).save(sys.argv[4], optimize=True)" "$TMP/s.png" "$2" "$3" "$4"
  echo "$4"
}
shoot shot1 1280 800 ../1-tick-and-close.png
shoot shot2 1280 800 ../2-the-note.png
shoot shot3 1280 800 ../3-reopen-later.png
shoot shot4 1280 800 ../4-compare-with-ai.png
shoot shot5 1280 800 ../5-saved-quotes.png
shoot small 440 280 ../promo-small-440x280.png
shoot marquee 1400 560 ../promo-marquee-1400x560.png
rm -rf "$TMP"
