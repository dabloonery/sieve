"""Draws the toolbar icons: open tabs narrowing down into a note, on a turquoise tile. This is the dabloonery icon
family shared with Tirekick and Easement: a tile in the product's color, corners 10 on a 96 tile, with the product's symbol centered on it.
The 128 px icon keeps 16 px clear on each side (Chrome Web Store rule); smaller sizes fill nearly the whole square. The
16 px icon uses its own simpler drawing (scripts/mark/mark-16.svg). Adapted from Phosphor Icons (MIT, see NOTICE).
store/make/art.html uses these PNGs. The side panel's header draws the same shapes without the tile (sidepanel.html), so
change both together.
Run: python3 scripts/make-icons.py [out-dir]  (needs cairosvg and Pillow)."""
import io
import pathlib
import sys

import cairosvg
from PIL import Image

ROOT = pathlib.Path(__file__).resolve().parent.parent
OUT = pathlib.Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "icons"
# size: (source drawing, tile inset in px).
TILE = {16: ("mark-16.svg", 0), 32: ("mark.svg", 1), 48: ("mark.svg", 2), 128: ("mark.svg", 16)}

for size, (name, inset) in TILE.items():
    svg = (ROOT / "scripts" / "mark" / name).read_bytes()
    side = size - 2 * inset
    k = 8  # draw large, then shrink for clean edges
    png = cairosvg.svg2png(bytestring=svg, output_width=side * k, output_height=side * k)
    tile = Image.open(io.BytesIO(png)).convert("RGBA").resize((side, side), Image.LANCZOS)
    img = Image.new("RGBA", (size, size), (0, 0, 0, 0))
    img.alpha_composite(tile, (inset, inset))
    img.save(OUT / f"icon{size}.png")
    print("wrote", size)
