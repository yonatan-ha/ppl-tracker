# PPL Workout Tracker

A personal Push/Pull/Legs workout log. Single user, no accounts, no backend —
everything is stored on your own device.

- **Calendar** — month grid with a coloured block per workout (Push red, Pull blue,
  Legs light yellow, Abs light green, Cardio light gray). Abs and cardio are their
  own workouts and get their own smaller blocks.
- **Workouts** — each one is a reusable list of exercises. Sets, reps and weight are
  entered when you log. Each exercise opens with last time's numbers as ghosts behind
  empty fields: tap **+** once to take them as-is, or type over them. Whatever you
  enter turns solid, so you can see what you've done today. Lock a finished exercise
  to freeze it.
- **Stations** — some lifts are done on more than one thing, and the things disagree:
  three cable stacks whose stickers don't match, two preacher curl machines, an incline
  press you do with dumbbells or on the machine. Those exercises carry a chip saying
  which one you're on, and each is only ever offered its own family. Calibrate one
  against another and every logged set lands on a single scale — readings are stored
  exactly as the machine showed them and converted at the point of comparison, so
  recalibrating corrects every past session at once.
- **Stats** — per-exercise progression, weekly volume, and training frequency against
  a weekly target.

Installable as a PWA: open the site on your phone, Share → Add to Home Screen.

## Running it

No build step and no dependencies. Serve the folder over HTTP:

```
python tools/serve.py 8643
```

Then open <http://localhost:8643>. (`tools/serve.py` sends no-cache headers so edits
show up immediately; any static server works.)

## Shipping

GitHub Pages serves `master`, so a push is the deploy. Stamp the release first:

```
python tools/release.py "what shipped"
```

That bumps two things that have to move together. `BUILD` in `js/store.js` is
shown in Settings, so "I don't see the change" can be answered by looking. `CACHE`
in `sw.js` matters more than it looks: the browser decides a service worker is new
by comparing `sw.js` byte for byte, so if that file doesn't change, an installed
PWA never detects an update at all — it keeps serving the old cached JS and the
change looks like it never shipped.

On the phone, reopen the app once after the deploy and check the build stamp in
Settings. If it ever looks stuck on an old build, **Settings -> Force update** throws
away the cached app files and downloads them again; it does not touch your log.

`node tools/sw_test.mjs` runs the service-worker regression tests (no browser, no
dependencies). Run it after touching `sw.js` — that file can fail silently and
permanently, which is why it has tests and the rest of the app does not.

## Layout

```
index.html            app shell
styles.css            design tokens + components
manifest.webmanifest  PWA manifest
sw.js                 offline shell cache
js/
  app.js              router, boot, storage warnings
  storage.js          storage probe + adapter
  store.js            state, persistence, migrations, selectors
  calendar.js         month grid
  editor.js           logging screen
  templates.js        first-run setup + workout builder
  session.js          session detail
  stats.js            stats panels
  charts.js           hand-rolled SVG charts
  settings.js         settings, backup, restore
  machines.js         stations, their families, and calibration
  ui.js               sheets, toasts, icons
  exercises.js        seeded exercise library
tools/
  serve.py            no-cache dev server
  make_icons.py       generates the PWA icons (stdlib only)
  release.py          stamps BUILD + bumps the shell cache, then builds
  sw_test.mjs         service-worker regression tests (node tools/sw_test.mjs)
  build_single.py     inlines everything into dist/ as one file
```

## Data

State lives in one `localStorage` key. The app checks at startup whether storage is
actually durable and warns you if it isn't — inside a framed preview, browsers
partition and clear that storage, so a hosted copy is the one to rely on.

Export and import JSON backups from Settings. If saved data ever fails to load, the
app stops writing and offers to download the original rather than overwriting it.
