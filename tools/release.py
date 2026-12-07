"""Stamp a release: build label, shell cache, and the single-file builds.

Two things have to move together on every ship, and forgetting either one is
silent:

  js/store.js  BUILD   shown in Settings, so "I don't see it" is answerable
  sw.js        CACHE   the browser decides a service worker is new by comparing
                       sw.js byte for byte. Leave it alone and the phone never
                       detects an update at all — it keeps serving the old
                       cached JS and the change looks like it never shipped.

    python tools/release.py "station groups"

Then commit and push. GitHub Pages serves master, so the push is the deploy.
"""

import datetime
import os
import re
import subprocess
import sys

ROOT = os.path.normpath(os.path.join(os.path.dirname(os.path.abspath(__file__)), ".."))

STORE = os.path.join(ROOT, "js", "store.js")
SW = os.path.join(ROOT, "sw.js")

BUILD_RE = re.compile(r"(export const BUILD = ')([^']*)(';)")
CACHE_RE = re.compile(r"(const CACHE = 'ppl-shell-v)(\d+)(';)")


def read(path):
    with open(path, encoding="utf-8") as f:
        return f.read()


def write(path, text):
    with open(path, "w", encoding="utf-8", newline="") as f:
        f.write(text)


def stamp_build(label):
    src = read(STORE)
    m = BUILD_RE.search(src)
    if not m:
        sys.exit("BUILD constant not found in js/store.js")
    today = datetime.date.today().isoformat()
    new = "%s · %s" % (today, label) if label else today
    write(STORE, src[: m.start(2)] + new + src[m.end(2) :])
    return m.group(2), new


def bump_cache():
    src = read(SW)
    m = CACHE_RE.search(src)
    if not m:
        sys.exit("CACHE constant not found in sw.js")
    nxt = int(m.group(2)) + 1
    write(SW, src[: m.start(2)] + str(nxt) + src[m.end(2) :])
    return "ppl-shell-v%s" % m.group(2), "ppl-shell-v%d" % nxt


def main():
    label = " ".join(sys.argv[1:]).strip()
    if not label:
        sys.exit('usage: python tools/release.py "what shipped"')

    was_build, now_build = stamp_build(label)
    was_cache, now_cache = bump_cache()

    print("BUILD  %s  ->  %s" % (was_build or "(empty)", now_build))
    print("CACHE  %s  ->  %s" % (was_cache, now_cache))

    subprocess.check_call([sys.executable, os.path.join(ROOT, "tools", "build_single.py")])

    print("\nStamped. Commit and push — Pages serves master, so the push is the deploy.")
    print("On the phone: reopen the app, then check Settings shows %s." % now_build)


if __name__ == "__main__":
    main()
