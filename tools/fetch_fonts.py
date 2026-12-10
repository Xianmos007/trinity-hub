#!/usr/bin/env python3
"""Download the self-hosted fonts (Step 4, CLAUDE.md). Python 3 standard library only.

styles.css @font-face rules expect exactly these files (latin subset, woff2):

  fonts/dm-sans-latin-400.woff2          DM Sans 400 (body)
  fonts/dm-sans-latin-500.woff2          DM Sans 500
  fonts/dm-sans-latin-600.woff2          DM Sans 600
  fonts/dm-sans-latin-700.woff2          DM Sans 700
  fonts/source-serif-4-latin-600.woff2   Source Serif 4 600 (headings)

Source: Fontsource's static per-weight files on jsDelivr (the same OFL fonts Google Fonts serves). If that fails, the
script falls back to the latin block of the Google Fonts css2 API. Run once from the repo root, then commit fonts/:

  python3 tools/fetch_fonts.py
"""
import os
import re
import sys
import urllib.request

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
OUT = os.path.join(ROOT, "fonts")
UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36"

# (file name, fontsource id, Google family name, weight)
FONTS = [
    ("dm-sans-latin-400.woff2", "dm-sans", "DM Sans", 400),
    ("dm-sans-latin-500.woff2", "dm-sans", "DM Sans", 500),
    ("dm-sans-latin-600.woff2", "dm-sans", "DM Sans", 600),
    ("dm-sans-latin-700.woff2", "dm-sans", "DM Sans", 700),
    ("source-serif-4-latin-600.woff2", "source-serif-4", "Source Serif 4", 600),
]
GOOGLE_CSS = ("https://fonts.googleapis.com/css2?family=DM+Sans:wght@400;500;600;700"
              "&family=Source+Serif+4:wght@600&display=swap")


def get(url):
    req = urllib.request.Request(url, headers={"User-Agent": UA})
    with urllib.request.urlopen(req, timeout=30) as r:
        return r.read()


def is_woff2(data):
    return data[:4] == b"wOF2"


def google_latin_urls():
    """{(family, weight): url} from the /* latin */ blocks of the Google Fonts CSS."""
    css = get(GOOGLE_CSS).decode("utf-8")
    found = {}
    for m in re.finditer(r"/\*\s*latin\s*\*/\s*@font-face\s*\{(.*?)\}", css, re.S):
        block = m.group(1)
        fam = re.search(r"font-family:\s*'([^']+)'", block)
        wt = re.search(r"font-weight:\s*(\d+)", block)
        src = re.search(r"url\((https://[^)]+\.woff2)\)", block)
        if fam and wt and src:
            found[(fam.group(1), int(wt.group(1)))] = src.group(1)
    return found


def main():
    os.makedirs(OUT, exist_ok=True)
    google = None
    total = 0
    ok = True
    for name, fs_id, family, weight in FONTS:
        data = None
        source = ""
        url = "https://cdn.jsdelivr.net/fontsource/fonts/%s@latest/latin-%d-normal.woff2" % (fs_id, weight)
        try:
            data = get(url)
            source = "fontsource"
        except Exception as e:  # noqa: BLE001 - fall through to Google
            print("  fontsource failed for %s %d (%s); trying Google Fonts" % (family, weight, e))
        if not data or not is_woff2(data):
            try:
                if google is None:
                    google = google_latin_urls()
                data = get(google[(family, weight)])
                source = "google"
            except Exception as e:  # noqa: BLE001
                print("  FAILED %s %d: %s" % (family, weight, e))
                ok = False
                continue
        if not is_woff2(data):
            print("  FAILED %s %d: not a woff2 file" % (family, weight))
            ok = False
            continue
        with open(os.path.join(OUT, name), "wb") as f:
            f.write(data)
        total += len(data)
        print("fonts/%-32s %7d bytes  (%s)" % (name, len(data), source))
    print("total font payload: %d bytes (%.1f KB)" % (total, total / 1024.0))
    return 0 if ok else 1


if __name__ == "__main__":
    sys.exit(main())
