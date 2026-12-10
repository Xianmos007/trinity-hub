#!/usr/bin/env python3
"""Trinity Hub icons (Step 4). Python 3 standard library only (no Pillow needed).

Draws the hub mark (four rounded squares on brand green #1d4a3f, same geometry as the in-app mark in index.html) and
writes the four PNGs the manifest and index.html point to:

  icons/apple-touch-icon.png      180x180  full-bleed square (iOS rounds the corners itself; must be opaque)
  icons/icon-192.png              192x192  purpose "any": rounded tile, transparent corners
  icons/icon-512.png              512x512  purpose "any": rounded tile, transparent corners
  icons/icon-maskable-512.png     512x512  purpose "maskable": full-bleed, mark inside the centre 80% safe zone

Run from the repo root:   python3 tools/make_icons.py
It re-reads every PNG it wrote and prints its real pixel size, so you can check the result.
"""
import math
import os
import struct
import sys
import zlib

# Palette tokens from styles.css (light theme; the icon is the same in dark mode).
BRAND = (0x1D, 0x4A, 0x3F)     # --brand
MINT = (0x9F, 0xD8, 0xBD)      # --mint
SAGE = (0xD6, 0xEA, 0xDF)      # --sage
ON_BRAND = (0xD7, 0xE6, 0xDF)  # --on-brand

# Geometry on a 512 canvas (matches the <svg> mark in index.html: tile rx 112, squares 104 at 132/276, rx 28).
TILE_RX = 112
SQ = 104
SQ_RX = 28
SQUARES = [  # (x, y, colour): mint on one diagonal, sage / on-brand on the other
    (132, 132, MINT),
    (276, 132, SAGE),
    (132, 276, ON_BRAND),
    (276, 276, MINT),
]

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "icons")


def rounded_box_sd(px, py, cx, cy, hw, hh, r):
    """Signed distance from (px, py) to a rounded rectangle (negative inside)."""
    qx = abs(px - cx) - (hw - r)
    qy = abs(py - cy) - (hh - r)
    outside = math.hypot(max(qx, 0.0), max(qy, 0.0))
    inside = min(max(qx, qy), 0.0)
    return outside + inside - r


def coverage(sd):
    """Anti-aliased coverage from a signed distance in pixels."""
    return min(1.0, max(0.0, 0.5 - sd))


def render(size, tile_rx, mark_scale=1.0):
    """RGBA rows for one icon. tile_rx = None draws a full-bleed square background."""
    s = size / 512.0
    shapes = []
    for x, y, col in SQUARES:
        # Scale the mark about the canvas centre (mark_scale < 1 pulls it inward).
        cx = 256 + ((x + SQ / 2.0) - 256) * mark_scale
        cy = 256 + ((y + SQ / 2.0) - 256) * mark_scale
        half = SQ / 2.0 * mark_scale
        shapes.append((cx * s, cy * s, half * s, SQ_RX * mark_scale * s, col))
    rows = []
    for j in range(size):
        py = j + 0.5
        row = bytearray()
        for i in range(size):
            px = i + 0.5
            if tile_rx is None:
                a = 1.0
            else:
                a = coverage(rounded_box_sd(px, py, size / 2.0, size / 2.0, size / 2.0, size / 2.0, tile_rx * s))
            r, g, b = BRAND
            for cx, cy, half, rx, col in shapes:
                c = coverage(rounded_box_sd(px, py, cx, cy, half, half, rx))
                if c > 0:
                    r = r + (col[0] - r) * c
                    g = g + (col[1] - g) * c
                    b = b + (col[2] - b) * c
            row += bytes((int(round(r)), int(round(g)), int(round(b)), int(round(a * 255))))
        rows.append(bytes(row))
    return rows


def png_bytes(size, rows, opaque):
    def chunk(kind, data):
        return struct.pack(">I", len(data)) + kind + data + struct.pack(">I", zlib.crc32(kind + data) & 0xFFFFFFFF)

    if opaque:  # RGB (colour type 2): iOS turns any transparency into black
        rows = [bytes(b for k, b in enumerate(row) if k % 4 != 3) for row in rows]
        ihdr = struct.pack(">IIBBBBB", size, size, 8, 2, 0, 0, 0)
    else:       # RGBA (colour type 6)
        ihdr = struct.pack(">IIBBBBB", size, size, 8, 6, 0, 0, 0)
    raw = b"".join(b"\x00" + row for row in rows)  # filter type 0 on every row
    return b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(raw, 9)) + chunk(b"IEND", b"")


def read_size(path):
    with open(path, "rb") as f:
        head = f.read(24)
    if head[:8] != b"\x89PNG\r\n\x1a\n" or head[12:16] != b"IHDR":
        raise ValueError(path + " is not a PNG")
    return struct.unpack(">II", head[16:24])


def main():
    os.makedirs(OUT, exist_ok=True)
    # The maskable mark spans 248/512 px (48%); its corners sit 175 px from the centre, inside the 205 px safe circle.
    jobs = [
        ("apple-touch-icon.png", 180, None, True),
        ("icon-192.png", 192, TILE_RX, False),
        ("icon-512.png", 512, TILE_RX, False),
        ("icon-maskable-512.png", 512, None, True),
    ]
    ok = True
    for name, size, rx, opaque in jobs:
        path = os.path.join(OUT, name)
        with open(path, "wb") as f:
            f.write(png_bytes(size, render(size, rx), opaque))
        w, h = read_size(path)
        good = (w, h) == (size, size)
        ok = ok and good
        print("%-26s %4dx%-4d %7d bytes  %s" % ("icons/" + name, w, h, os.path.getsize(path), "OK" if good else "WRONG SIZE"))
    # Safe-zone check for the maskable icon: farthest mark corner vs the 40% radius circle.
    far = math.hypot(276 + SQ - 256, 276 + SQ - 256)
    print("maskable mark: farthest corner %.0f px from centre, safe-zone radius %.0f px -> %s"
          % (far, 0.4 * 512, "inside" if far <= 0.4 * 512 else "OUTSIDE"))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
