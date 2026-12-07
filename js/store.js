/* State + persistence + selectors. Everything lives in one localStorage blob. */

import { SEED_EXERCISES, EXERCISE_GEAR } from './exercises.js';
import {
  initStorage, readRaw, writeRaw, requestPersistence,
  hadPreviousVisit, stampVisit, isDurable, canPersist, IS_FRAMED
} from './storage.js';

const STORAGE_KEY = 'ppl.v1';
const SCHEMA_VERSION = 7;

/* Shown in Settings. Bumped on every ship so "I don't see it" can be answered
   by looking, instead of guessing whether a device is running old code. */
export const BUILD = '2026-12-07 · station groups';

/* Every type is a workout in its own right. MAIN_TYPES are the lifting days
   that count toward the weekly target; abs and cardio stand on their own. */
export const TYPES = ['push', 'pull', 'legs', 'abs', 'cardio'];
export const MAIN_TYPES = ['push', 'pull', 'legs'];
export const TYPE_LABEL = { push: 'Push', pull: 'Pull', legs: 'Legs', abs: 'Abs', cardio: 'Cardio' };

/* Cardio is logged in minutes and kilometres; everything else in reps and kg.
   Both share the same {reps, weight} set shape so history and prefill stay simple. */
export const UNITS = {
  cardio: { a: 'MIN', b: 'KM', stepA: 5, stepB: 0.5 },
  default: { a: 'REPS', b: 'KG', stepA: 1, stepB: 2.5 }
};

export function unitsFor(type) {
  return UNITS[type] || UNITS.default;
}

export let state = null;

export function uid() {
  return Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
}

function blankState() {
  return {
    version: SCHEMA_VERSION,
    settings: { unit: 'kg', weeklyTarget: 5, lastExportAt: null, sessionsSinceExport: 0, setupDone: false },
    sessions: [],
    templates: [],
    exerciseLibrary: SEED_EXERCISES.map((e) => ({ name: e.name, type: e.type })),
    machineGroups: seedGroups(),
    machines: SEED_MACHINES.map((m) => ({ id: uid(), ...m })),
    stackExercises: seedStack(),
    draft: null
  };
}

function migrate(data) {
  const base = blankState();
  const out = {
    ...base,
    ...data,
    settings: { ...base.settings, ...(data.settings || {}) }
  };

  // v1 -> v2: abs/cardio used to hang off a session as an "addon". They are
  // standalone workouts now, so lift each one out into its own session.
  if ((data.version || 1) < 2) {
    const extra = [];
    for (const s of out.sessions) {
      const addon = s.addon;
      delete s.addon;
      if (!addon) continue;

      if (addon.kind === 'cardio') {
        const mins = parseFloat(addon.minutes);
        extra.push({
          id: uid(), date: s.date, type: 'cardio',
          templateId: null, templateName: null,
          notes: addon.note || '',
          exercises: [{
            id: uid(), name: addon.note ? String(addon.note).trim() : 'Cardio',
            sets: [{ id: uid(), reps: Number.isFinite(mins) ? String(mins) : '', weight: '' }]
          }],
          createdAt: s.createdAt || Date.now(), updatedAt: Date.now()
        });
      } else if ((addon.exercises || []).length) {
        extra.push({
          id: uid(), date: s.date, type: 'abs',
          templateId: null, templateName: null, notes: '',
          exercises: addon.exercises,
          createdAt: s.createdAt || Date.now(), updatedAt: Date.now()
        });
      }
    }
    out.sessions = out.sessions.concat(extra);

    // Templates now hold only an exercise list — set and rep counts are chosen
    // when you log, not baked into the workout.
    out.templates = (out.templates || []).map((t) => {
      delete t.defaultAddon;
      return { ...t, exercises: (t.exercises || []).map((e) => ({ id: e.id || uid(), name: e.name })) };
    });

    out.templates = collapseAbVariants(out.templates);

    // Abs and cardio are workouts you can log from now, so seed one of each
    // from what you were already doing as an add-on.
    for (const kind of ['abs', 'cardio']) {
      if (out.templates.some((t) => t.type === kind)) continue;
      const latest = out.sessions.filter((s) => s.type === kind).pop();
      if (!latest) continue;
      out.templates.push({
        id: uid(), name: TYPE_LABEL[kind], type: kind, order: out.templates.length,
        exercises: latest.exercises.map((e) => ({ id: uid(), name: e.name })),
        updatedAt: Date.now()
      });
    }

    if (out.draft && out.draft.addon) delete out.draft.addon;
  }

  // v2 -> v3: prefill used to write last session's numbers straight into the
  // set fields, so in an old draft a value you typed and one the app guessed
  // are indistinguishable. Fields open empty now with last time behind them as
  // a ghost, so drop the stale draft rather than resume it full of numbers
  // nobody entered. Only ever costs one unsaved, in-progress session.
  if ((data.version || 1) < 3) out.draft = null;

  // v3 -> v4: the cable stacks become real, each with a factor converting its
  // readings to the reference stack's scale. Sessions logged before this stay
  // untagged rather than being asserted onto a stack nobody recorded — they
  // count 1:1, and you can set the right one by editing the session.
  if ((data.version || 1) < 4) {
    if (!Array.isArray(out.machines) || !out.machines.length) {
      out.machines = SEED_MACHINES.map((m) => ({ id: uid(), ...m }));
    }
    if (!Array.isArray(out.stackExercises)) out.stackExercises = seedStack();
  }

  // v5 -> v6: bind by wording instead of exact text, and adopt whatever you
  // actually call each movement. Scanning your own log means the cables attach
  // to "Tricep Pushdowns" without anyone having to retype anything.
  if ((data.version || 1) < 6) {
    const seeds = seedStack();
    const kept = (out.stackExercises || [])
      .filter((x) => x && typeof x === 'object' && Array.isArray(x.match))
      .filter((x) => !seeds.some((s) => s.name === x.name));
    out.stackExercises = seeds.concat(kept);
    adoptLoggedNames(out, out.stackExercises);   // call them what you call them
  }

  // v6 -> v7: stations come in families. The cables were one flat list, so
  // every exercise that asked anything was offered every cable — fine while
  // cables were all there was. Preacher curl has two machines of its own, and
  // the incline press is dumbbells or the machine, so a station now belongs to
  // a group and an exercise is only ever offered its own group's.
  if ((data.version || 1) < 7) {
    out.machineGroups = mergeGroups(out.machineGroups);

    // Everything already saved was a cable — that was the only kind there was.
    out.machines = (out.machines || []).map((m) => ({ ...m, group: m.group || DEFAULT_GROUP }));
    out.stackExercises = (out.stackExercises || []).map((e) => (
      typeof e === 'string'
        ? { group: DEFAULT_GROUP, name: e, match: groupsFromName(e) }
        : { ...e, group: e.group || DEFAULT_GROUP }));

    // Bind the new families' exercises. An exercise already bound to the cables
    // by wording moves to the family it belongs to rather than being duplicated.
    const fresh = [];
    for (const seed of SEED_STACK_EXERCISES) {
      if (seed.group === DEFAULT_GROUP) continue;
      const i = out.stackExercises.findIndex((e) => entryMatches(e, seed.name));
      if (i >= 0) { out.stackExercises[i].group = seed.group; continue; }
      const entry = { group: seed.group, name: seed.name, match: seed.match.map((g) => [...g]) };
      out.stackExercises.push(entry);
      fresh.push(entry);
    }
    adoptLoggedNames(out, fresh);

    for (const seed of SEED_MACHINES) {
      if (seed.group === DEFAULT_GROUP) continue;
      if (out.machines.some((m) => (m.group || DEFAULT_GROUP) === seed.group && m.name === seed.name)) continue;
      out.machines.push({ id: uid(), ...seed });
    }

    stampHistoricStations(out);
  }

  out.version = SCHEMA_VERSION;
  return out;
}

/* v1 shipped Push A/Push B and Pull A/Pull B as defaults. There's one workout
   per type now, so fold those pairs back together — but only where the lists
   are still exactly as shipped, so a workout you actually edited is never lost. */
const V1_DEFAULTS = {
  'Push A': ['Bench Press', 'Overhead Press', 'Incline Dumbbell Press', 'Lateral Raise', 'Triceps Pushdown'],
  'Push B': ['Incline Bench Press', 'Machine Chest Press', 'Seated Dumbbell Shoulder Press', 'Cable Lateral Raise', 'Overhead Triceps Extension'],
  'Pull A': ['Pull-Up', 'Barbell Row', 'Seated Cable Row', 'Face Pull', 'Barbell Curl'],
  'Pull B': ['Deadlift', 'Lat Pulldown', 'Chest-Supported Row', 'Rear Delt Fly', 'Hammer Curl']
};

function collapseAbVariants(templates) {
  const untouched = (t) => {
    const shipped = V1_DEFAULTS[t.name];
    if (!shipped) return false;
    const names = (t.exercises || []).map((e) => e.name.trim().toLowerCase());
    return names.length === shipped.length &&
           names.every((n, i) => n === shipped[i].toLowerCase());
  };

  let out = templates;
  for (const base of ['Push', 'Pull']) {
    const a = out.find((t) => t.name === `${base} A`);
    const b = out.find((t) => t.name === `${base} B`);
    if (a && untouched(a)) {
      a.name = base;
      if (b && untouched(b)) out = out.filter((t) => t !== b);
    }
  }
  return out;
}

/* Rename bindings to whatever the log actually calls each movement. The same
   lift gets written a dozen ways, and making someone retype the app's spelling
   to get a feature is a bad trade — so read back what they have written and
   adopt it. Weighted: a logged session is better evidence than a template. */
function adoptLoggedNames(data, entries) {
  if (!entries || !entries.length) return;

  const seen = new Map();
  const note = (n, weight) => {
    const k = String(n || '').trim();
    if (k) seen.set(k, (seen.get(k) || 0) + weight);
  };
  for (const s of data.sessions || []) for (const x of s.exercises || []) note(x.name, 3);
  for (const t of data.templates || []) for (const x of t.exercises || []) note(x.name, 2);

  for (const entry of entries) {
    if (!entry || !Array.isArray(entry.match)) continue;
    let best = null, bestScore = 0;
    for (const [name, score] of seen) {
      if (score > bestScore && matchesGroups(name, entry.match)) { best = name; bestScore = score; }
    }
    if (best) entry.name = best;
  }
}

/* Say which station the already-logged sets of a newly grouped exercise were
   done on. Months of preacher curls were all on the kilogram machine and every
   incline press was with dumbbells, so recording that is simply true — whereas
   leaving them blank would show no station at all on every past session.

   Only ever fills a blank, and only for the families added here: the cables
   deliberately left their own history untagged, because back then nobody had
   written down which stack anything was on. */
function stampHistoricStations(data) {
  const refOf = new Map();
  for (const m of data.machines || []) {
    const g = m.group || DEFAULT_GROUP;
    if (m.reference && !refOf.has(g)) refOf.set(g, m.id);
  }

  const bindings = (data.stackExercises || []).filter((e) => (e.group || DEFAULT_GROUP) !== DEFAULT_GROUP);
  if (!bindings.length) return;

  const stationFor = (name) => {
    for (const e of bindings) {
      if (entryMatches(e, name)) return refOf.get(e.group || DEFAULT_GROUP) || null;
    }
    return null;
  };

  const lists = (data.sessions || []).map((s) => s.exercises || []);
  if (data.draft) lists.push(data.draft.exercises || []);

  for (const exercises of lists) {
    for (const ex of exercises) {
      if (!ex || ex.machineId) continue;
      const id = stationFor(ex.name);
      if (id) ex.machineId = id;
    }
  }
}

/* Set when saved data existed but could not be read or migrated. While this is
   set the app runs read-only in memory and refuses to write, so a bad read can
   never overwrite a good save. The raw text is kept so it can be exported. */
export let loadFailure = null;

export function loadState() {
  initStorage();
  requestPersistence();

  let raw = null;
  try {
    raw = readRaw(STORAGE_KEY);
  } catch (err) {
    raw = null;
    loadFailure = { reason: 'read', error: String(err), raw: null };
  }

  if (!raw) {
    state = blankState();
    // Storage worked before but is empty now: it was cleared between visits.
    if (!loadFailure && hadPreviousVisit()) {
      loadFailure = { reason: 'evicted', error: null, raw: null };
    }
    stampVisit();
    return state;
  }

  try {
    state = migrate(JSON.parse(raw));
    saveNow();                 // persist the migrated shape
    stampVisit();
  } catch (err) {
    // Never fall back to a blank state and then save over the real thing.
    console.error('Saved data could not be read:', err);
    loadFailure = { reason: 'corrupt', error: String(err && err.message || err), raw };
    state = blankState();
  }
  return state;
}

let saveTimer = null;
export function save() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(saveNow, 300);
}

let saveError = false;

export function saveNow() {
  clearTimeout(saveTimer);
  if (loadFailure && loadFailure.reason === 'corrupt') return;   // protect the original
  const ok = writeRaw(STORAGE_KEY, JSON.stringify(state));
  if (!ok) saveError = true;
  return ok;
}

export function hasSaveError() { return saveError; }

/* Give up on the unreadable payload and start clean. Only ever called from an
   explicit choice in the UI, never automatically. */
export function discardCorruptData() {
  loadFailure = null;
  state = blankState();
  saveNow();
}

/* ---------------- dates ---------------- */

export function isoDate(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

export function todayISO() { return isoDate(new Date()); }

export function parseISO(s) {
  const [y, m, d] = s.split('-').map(Number);
  return new Date(y, m - 1, d);
}

/* Sunday-based week start — weeks run Sunday through Saturday, matching the
   calendar grid. Everything weekly (stats, streaks, targets) keys off this. */
export function weekStart(d) {
  const x = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  x.setDate(x.getDate() - x.getDay()); // Sun = 0
  return x;
}

export function fmtDate(iso, opts) {
  return parseISO(iso).toLocaleDateString(undefined, opts || { weekday: 'short', day: 'numeric', month: 'short' });
}

/* ---------------- session helpers ---------------- */

export function sessionsByDate() {
  const map = new Map();
  for (const s of state.sessions) {
    if (!map.has(s.date)) map.set(s.date, []);
    map.get(s.date).push(s);
  }
  // Lifting days first, so the main workout leads the day cell.
  for (const list of map.values()) {
    list.sort((a, b) => rankType(a.type) - rankType(b.type));
  }
  return map;
}

export function rankType(type) {
  const i = TYPES.indexOf(type);
  return i < 0 ? 99 : i;
}

export function getSession(id) {
  return state.sessions.find((s) => s.id === id) || null;
}

export function sortedSessions() {
  return [...state.sessions].sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
}

export function upsertSession(session) {
  const i = state.sessions.findIndex((s) => s.id === session.id);
  session.updatedAt = Date.now();
  if (i >= 0) {
    state.sessions[i] = session;
  } else {
    session.createdAt = Date.now();
    state.sessions.push(session);
    state.settings.sessionsSinceExport = (state.settings.sessionsSinceExport || 0) + 1;
  }
  saveNow();
}

export function deleteSession(id) {
  state.sessions = state.sessions.filter((s) => s.id !== id);
  saveNow();
}

/* Volume for one exercise entry: sum of reps x weight over its sets, with the
   weights converted onto the reference scale so a set on a mislabelled stack
   doesn't inflate the total. */
export function exerciseVolume(ex) {
  const f = machineFactor(ex && ex.machineId);
  return (ex.sets || []).reduce((t, s) => t + (num(s.reps) * num(s.weight) * f), 0);
}

/* Cardio has no meaningful load, so it never contributes volume. */
export function sessionVolume(session) {
  if (session.type === 'cardio') return 0;
  return (session.exercises || []).reduce((t, ex) => t + exerciseVolume(ex), 0);
}

export function sessionSetCount(session) {
  return (session.exercises || []).reduce((t, ex) => t + (ex.sets || []).length, 0);
}

/* Total minutes logged in a cardio session (minutes live in the reps field). */
export function sessionMinutes(session) {
  if (session.type !== 'cardio') return 0;
  return (session.exercises || []).reduce(
    (t, ex) => t + (ex.sets || []).reduce((n, s) => n + num(s.reps), 0), 0);
}

export function num(v) {
  const n = parseFloat(v);
  return Number.isFinite(n) ? n : 0;
}

/* Epley estimated 1RM. */
export function est1RM(weight, reps) {
  const w = num(weight), r = num(reps);
  if (!w || !r) return 0;
  return w * (1 + r / 30);
}

/* The heaviest set of an exercise entry, by weight then reps. */
export function topSet(ex) {
  let best = null;
  for (const s of ex.sets || []) {
    if (!best || num(s.weight) > num(best.weight) ||
       (num(s.weight) === num(best.weight) && num(s.reps) > num(best.reps))) best = s;
  }
  return best;
}

/* Most recent logged performance of a named exercise.
   excludeId skips the session you're editing, so it shows the *previous* time. */
export function lastPerformance(name, beforeDate, excludeId) {
  const key = name.trim().toLowerCase();
  let found = null;
  for (const s of state.sessions) {
    if (excludeId && s.id === excludeId) continue;
    if (beforeDate && s.date > beforeDate) continue;
    for (const ex of s.exercises || []) {
      if (ex.name.trim().toLowerCase() !== key) continue;
      if (!found || s.date > found.date || (s.date === found.date && (s.createdAt || 0) > found.createdAt)) {
        found = { date: s.date, createdAt: s.createdAt || 0, sets: ex.sets || [] };
      }
    }
  }
  return found;
}

/* Every exercise name that appears in history or the library. */
export function allExerciseNames() {
  const seen = new Map();
  for (const e of state.exerciseLibrary) seen.set(e.name.toLowerCase(), { name: e.name, type: e.type, uses: 0 });
  for (const s of state.sessions) {
    for (const ex of s.exercises || []) {
      const k = ex.name.trim().toLowerCase();
      if (!k) continue;
      const hit = seen.get(k) || { name: ex.name.trim(), type: s.type, uses: 0 };
      hit.uses += 1;
      seen.set(k, hit);
    }
  }
  return [...seen.values()];
}

export function rememberExercise(name, type) {
  const key = name.trim().toLowerCase();
  if (!key) return;
  if (state.exerciseLibrary.some((e) => e.name.trim().toLowerCase() === key)) return;
  state.exerciseLibrary.push({ name: name.trim(), type });
  save();
}

/* ---------------- templates ---------------- */

export function getTemplate(id) {
  return state.templates.find((t) => t.id === id) || null;
}

export function sortedTemplates() {
  return [...state.templates].sort((a, b) => (rankType(a.type) - rankType(b.type)) || (a.order || 0) - (b.order || 0));
}

export function upsertTemplate(tpl) {
  const i = state.templates.findIndex((t) => t.id === tpl.id);
  tpl.updatedAt = Date.now();
  if (i >= 0) state.templates[i] = tpl;
  else {
    tpl.order = state.templates.length;
    state.templates.push(tpl);
  }
  saveNow();
}

export function deleteTemplate(id) {
  state.templates = state.templates.filter((t) => t.id !== id);
  saveNow();
}

/* Build a ready-to-log session from a template.
   A template only lists exercises — sets and reps come from what you did last
   time, or start as one blank row the first time you log something. */
export function sessionFromTemplate(tpl, date) {
  return {
    id: uid(),
    date: date || todayISO(),
    type: tpl ? tpl.type : 'push',
    templateId: tpl ? tpl.id : null,
    templateName: tpl ? tpl.name : null,
    notes: '',
    exercises: (tpl ? tpl.exercises : []).map((te) => prefillExercise(te, date, tpl ? tpl.type : 'push'))
  };
}

/* How many set rows an exercise opens with. Two everywhere you lift — that's
   the standard — and one for cardio, where a second line means nothing. */
export function defaultSetCount(type) {
  return type === 'cardio' ? 1 : 2;
}

/* Opens an exercise with the *shape* of last time — the same number of set
   rows — but every field empty. Last time's numbers show as ghosts in the
   editor instead, so a row you never touch stays blank and gets dropped on
   save. Prefilling real values meant an untouched exercise recorded a workout
   you never actually did. */
export function prefillExercise(te, date, type) {
  const last = lastPerformance(te.name, date);
  // Never fewer rows than you actually do. Sets can't be added by hand any
  // more, so an exercise logged once with a single set must not stay stuck there.
  const rows = Math.max(last ? last.sets.length : 0, defaultSetCount(type));
  const sets = [];
  for (let i = 0; i < rows; i++) sets.push({ id: uid(), reps: '', weight: '' });

  const ex = { id: uid(), name: te.name, sets };
  // On an exercise with more than one station, open on the one you used last
  // time — the chip shows which, so switching is a tap rather than a thing to
  // remember. A remembered station from another family is ignored: that can
  // only happen if the exercise has been rebound since, and offering a cable
  // for an incline press would be worse than offering nothing.
  const group = groupForExercise(te.name);
  if (group) {
    const last = getMachine(lastMachineFor(te.name, date));
    const ref = referenceMachine(group);
    ex.machineId = (last && machineGroupOf(last) === group ? last.id : null) || (ref ? ref.id : null);
  }
  return ex;
}

/* Does this session's exercise list still match its template? */
export function matchesTemplate(session, tpl) {
  if (!tpl) return true;
  const a = (session.exercises || []).map((e) => e.name.trim().toLowerCase()).join('|');
  const b = (tpl.exercises || []).map((e) => e.name.trim().toLowerCase()).join('|');
  return a === b;
}

/* ---------------- stations ---------------- */

/* Some exercises are done on more than one thing, and the things disagree.
   Three cable stacks whose labels don't match. Two preacher curl machines, one
   marked in kilograms and one not. An incline press you do with dumbbells, or
   on the machine when the bench is taken.

   A group is one such family: the stations the exercises bound to it can be
   on. Each station carries a factor converting its readings to its group's
   reference, so a set logged anywhere lands on one scale — and a group only
   ever offers its own, so the pushdown is never asked about a bench.

   factor null means "not calibrated yet": readings are still logged exactly as
   shown, they just aren't converted, and the UI says so instead of quietly
   implying the chart is comparable. */
export const DEFAULT_GROUP = 'cable';

export const SEED_MACHINE_GROUPS = [
  { id: 'cable', name: 'Cables', noun: 'cable',
    blurb: 'Three stations, three ideas of what a kilogram is.' },
  { id: 'preacher', name: 'Preacher curl', noun: 'machine',
    blurb: 'Two machines whose numbers don’t mean the same thing.' },
  { id: 'incline', name: 'Incline press', noun: 'press',
    blurb: 'Dumbbells, or the machine when the bench is taken.' }
];

export const SEED_MACHINES = [
  { group: 'cable', name: 'Cable Main', factor: 1, reference: true },
  { group: 'cable', name: 'Cable Co-Main', factor: null, reference: false },
  { group: 'cable', name: 'Cable 2', factor: null, reference: false },
  { group: 'cable', name: 'Cable 3', factor: null, reference: false },

  // The kilogram machine is the reference: every preacher curl in the log so
  // far was done on it, so taking it as the scale leaves that history correct
  // without reconverting a single set.
  { group: 'preacher', name: 'Machine KG', factor: 1, reference: true },
  { group: 'preacher', name: 'Machine Coco', factor: null, reference: false },

  // Same reasoning — the dumbbells are what has been logged, so they are the scale.
  { group: 'incline', name: 'Incline Dumbbell Press', factor: 1, reference: true },
  { group: 'incline', name: 'Machine Incline Press', factor: null, reference: false }
];

/* Exercises performed on those stacks.

   Bound by wording, not exact text. The same movement gets written a dozen
   ways — "Tricep Pushdowns", "Triceps Pushdown", "Rope Push Down" — and making
   you retype the app's spelling to get a feature is a bad trade. An entry
   matches when the exercise has at least one word from each of its groups. */
export const SEED_STACK_EXERCISES = [
  { group: 'cable', name: 'Triceps Pushdown', match: [['pushdown']] },
  { group: 'cable', name: 'Overhead Triceps Extension', match: [['overhead'], ['extension', 'ext']] },
  { group: 'cable', name: 'Single-Arm Lat Pulldown',
    match: [['single', 'one', 'unilateral'], ['arm'], ['lat', 'pulldown', 'pull']] },

  // Preacher is distinctive on its own — nothing else in a log is called that —
  // so the one word catches every way the curl gets written.
  { group: 'preacher', name: 'Preacher Curl', match: [['preacher']] },

  // Needs the dumbbell or machine word as well as incline and press, so a
  // barbell "Incline Bench Press" is left alone: that is a different lift.
  { group: 'incline', name: 'Incline Dumbbell Press',
    match: [['incline'], ['dumbbell', 'dumbell', 'db', 'machine'], ['press']] }
];

function seedStack() {
  return SEED_STACK_EXERCISES.map(
    (s) => ({ group: s.group || DEFAULT_GROUP, name: s.name, match: s.match.map((g) => [...g]) }));
}

function seedGroups() {
  return SEED_MACHINE_GROUPS.map((g) => ({ ...g }));
}

/* Keep whatever groups exist and add any shipped one that is missing, so a
   backup from before groups gains them and a group you made yourself survives. */
function mergeGroups(existing) {
  const out = (Array.isArray(existing) ? existing : []).filter((g) => g && g.id);
  for (const seed of SEED_MACHINE_GROUPS) {
    if (!out.some((g) => g.id === seed.id)) out.push({ ...seed });
  }
  return out;
}

/* Words in a name, singularised, plus adjacent pairs joined — so "push down"
   and "pushdown" are the same thing, and so are "1 arm" and "one arm". */
function wordsOf(name) {
  const list = String(name || '')
    .toLowerCase()
    .replace(/\b1\b/g, 'one')
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter(Boolean)
    .map(singular);
  const set = new Set(list);
  for (let i = 0; i < list.length - 1; i++) set.add(list[i] + list[i + 1]);
  return set;
}

function singular(w) {
  if (w.endsWith('ses')) return w.slice(0, -2);            // presses -> press
  if (w.endsWith('ss')) return w;                          // press stays press
  return w.endsWith('s') && w.length > 3 ? w.slice(0, -1) : w;
}

function matchesGroups(name, groups) {
  if (!groups || !groups.length) return false;
  const words = wordsOf(name);
  return groups.every((g) => g.some((w) => words.has(w)));
}

/* A pattern from a name you typed: every significant word has to be there. */
function groupsFromName(name) {
  return String(name || '')
    .toLowerCase()
    .replace(/\b1\b/g, 'one')
    .replace(/[^a-z]+/g, ' ')
    .trim()
    .split(/\s+/)
    .filter((w) => w.length > 2)
    .map((w) => [singular(w)]);
}

function entryMatches(entry, name) {
  if (!entry) return false;
  if (typeof entry === 'string') return matchesGroups(name, groupsFromName(entry));
  return matchesGroups(name, entry.match && entry.match.length ? entry.match : groupsFromName(entry.name));
}

function entryGroup(e) {
  return (e && typeof e === 'object' && e.group) || DEFAULT_GROUP;
}

/* Which family of stations this exercise asks about — the cables, the preacher
   machines, the two inclines. null for everything that never asks. */
export function groupForExercise(name) {
  const hit = (state.stackExercises || []).find((e) => entryMatches(e, name));
  return hit ? entryGroup(hit) : null;
}

/* The bindings as shown on the stations screen, in whatever wording they
   settled on. */
export function stackEntries() {
  return (state.stackExercises || []).map((e) => (
    typeof e === 'string'
      ? { name: e, group: DEFAULT_GROUP }
      : { name: e.name, group: entryGroup(e) }));
}

export function setUsesStack(name, on, group) {
  const clean = String(name || '').trim();
  if (!clean) return;
  const list = state.stackExercises || (state.stackExercises = []);
  const i = list.findIndex((e) => entryMatches(e, clean));

  if (!on) { if (i >= 0) list.splice(i, 1); saveNow(); return; }

  if (i < 0) {
    list.push({ group: group || DEFAULT_GROUP, name: clean, match: groupsFromName(clean) });
  } else if (group) {
    // Already bound, only to another family — move it rather than leave two
    // entries fighting over the same wording.
    const e = list[i];
    if (typeof e === 'string') list[i] = { group, name: e, match: groupsFromName(e) };
    else e.group = group;
  }
  saveNow();
}

/* ---------------- groups ---------------- */

export function machineGroups() {
  return [...(state.machineGroups || [])];
}

export function getMachineGroup(id) {
  const list = state.machineGroups || [];
  return list.find((g) => g.id === (id || DEFAULT_GROUP)) || list[0] || null;
}

/* What to call one station of this family when asking which you were on. */
export function groupNoun(id) {
  const g = getMachineGroup(id);
  return (g && g.noun) || 'station';
}

export function upsertMachineGroup(g) {
  const list = state.machineGroups || (state.machineGroups = []);
  const i = list.findIndex((x) => x.id === g.id);
  if (i >= 0) list[i] = g;
  else list.push(g);
  saveNow();
}

/* Removing a family takes its stations and its bindings with it. Sets already
   logged keep their numbers and simply stop being converted. */
export function deleteMachineGroup(id) {
  if (!id || id === DEFAULT_GROUP) return;          // the cables are the fallback
  state.machineGroups = (state.machineGroups || []).filter((g) => g.id !== id);
  state.machines = (state.machines || []).filter((m) => machineGroupOf(m) !== id);
  state.stackExercises = (state.stackExercises || []).filter((e) => entryGroup(e) !== id);
  saveNow();
}

export function machineGroupOf(m) {
  return (m && m.group) || DEFAULT_GROUP;
}

/* ---------------- stations ---------------- */

/* Reference first, then the order they were added. With a group, only that
   family's stations; without one, every station there is. */
export function sortedMachines(group) {
  return (state.machines || [])
    .filter((m) => !group || machineGroupOf(m) === group)
    .sort((a, b) => (a.reference ? 0 : 1) - (b.reference ? 0 : 1));
}

export function getMachine(id) {
  return (state.machines || []).find((m) => m.id === id) || null;
}

/* The station a group's numbers are expressed in. */
export function referenceMachine(group) {
  const list = sortedMachines(group);
  return list.find((m) => m.reference) || list[0] || null;
}

export function upsertMachine(m) {
  const i = (state.machines || []).findIndex((x) => x.id === m.id);
  if (i >= 0) state.machines[i] = m;
  else state.machines.push(m);
  saveNow();
}

export function deleteMachine(id) {
  const m = getMachine(id);
  if (!m || m.reference) return;          // its group's scale can't be removed
  state.machines = state.machines.filter((x) => x.id !== id);
  saveNow();
}

/* A calibrated stack knows what its numbers are worth; the reference defines
   the scale, so it is calibrated by definition. */
export function isCalibrated(m) {
  return !!m && (m.reference || (typeof m.factor === 'number' && m.factor > 0));
}

/* What one reading on this stack is worth on the reference scale. An unknown
   or uncalibrated stack counts 1:1 — wrong, but honestly wrong, and it costs
   nothing later because raw readings are what gets stored. */
export function machineFactor(id) {
  const m = getMachine(id);
  return isCalibrated(m) ? (m.reference ? 1 : m.factor) : 1;
}

/* Which stack an exercise was on last time, so logging it again defaults to
   the one you actually used rather than making you pick every session. */
export function lastMachineFor(name, beforeDate, excludeId) {
  const key = String(name || '').trim().toLowerCase();
  let found = null;
  for (const s of state.sessions) {
    if (excludeId && s.id === excludeId) continue;
    if (beforeDate && s.date > beforeDate) continue;
    for (const ex of s.exercises || []) {
      if (!ex.machineId || ex.name.trim().toLowerCase() !== key) continue;
      if (!found || s.date > found.date) found = { date: s.date, machineId: ex.machineId };
    }
  }
  return found ? found.machineId : null;
}

/* ---------------- weight, on one scale ---------------- */

/* What a logged set is worth on the reference stack's scale.

   Readings are stored exactly as the machine showed them and converted here,
   at the point of comparison — so recalibrating a stack corrects every past
   session at once. Storing converted numbers instead would make that
   impossible to undo. */
export function effectiveWeight(set, ex) {
  return num(set && set.weight) * machineFactor(ex && ex.machineId);
}

/* ---------------- weight increments ---------------- */

/* Dumbbells go up in 2 kg jumps, a barbell in 2.5, a stack a plate at a time. */
const GEAR_STEP = { dumbbell: 2, barbell: 2.5, cable: 5, machine: 5 };

export function stepFor(type, name) {
  const u = unitsFor(type);
  if (type === 'cardio') return u;
  const stepB = GEAR_STEP[EXERCISE_GEAR[String(name || '').trim().toLowerCase()]];
  return stepB ? { ...u, stepB } : u;
}

/* ---------------- saving a file ---------------- */

/* On an ordinary origin an <a download> is all it takes. Inside the artifact
   viewer the page is framed and framed pages are never allowed to download
   anything, so that link silently does nothing — which made Export look like it
   worked while producing no file at all. There the file has to go through the
   viewer's downloads capability, which asks before saving.

   Resolves 'saved' | 'declined' | 'failed'. Never claim a backup exists on a
   guess: the whole point of this file is being able to trust it. */
export async function saveFile(filename, text) {
  const downloads = await downloadsCapability();

  if (downloads) {
    try {
      await downloads.save({ filename, data: text });
      return 'saved';
    } catch (err) {
      if (err && err.code === 'declined') return 'declined';
      console.error('Save refused:', err);
      return 'failed';
    }
  }

  // No capability here. A link works on a real origin; inside a frame it does
  // nothing, and saying "downloaded" would be the exact lie this replaces.
  if (IS_FRAMED) return 'failed';
  try {
    linkDownload(filename, text);
    return 'saved';
  } catch (err) {
    console.error('Save failed:', err);
    return 'failed';
  }
}

/* The viewer's downloads capability, or null when this copy isn't running in
   one (a hosted origin, localhost, a saved file). Asked for once and reused —
   it resolves asynchronously and only after the viewer has answered. */
let downloadsPromise;
function downloadsCapability() {
  if (downloadsPromise === undefined) {
    downloadsPromise = (async () => {
      try {
        const claude = typeof window !== 'undefined' ? window.claude : null;
        if (!claude || typeof claude.use !== 'function') return null;
        return await claude.use('downloads');
      } catch (err) {
        return null;
      }
    })();
  }
  return downloadsPromise;
}

function linkDownload(filename, text) {
  const blob = new Blob([text], { type: 'application/json' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

/* ---------------- export / import ---------------- */

export async function exportJSON() {
  const result = await saveFile(`ppl-backup-${todayISO()}.json`, JSON.stringify(state, null, 2));
  // Only count it as a backup once the file actually reached you — otherwise
  // "last export" would go on reassuring you about a file that never existed.
  if (result === 'saved') {
    state.settings.lastExportAt = Date.now();
    state.settings.sessionsSinceExport = 0;
    saveNow();
  }
  return result;
}

export function importJSON(text) {
  const data = JSON.parse(text);
  if (!data || !Array.isArray(data.sessions)) throw new Error('Not a PPL backup file');
  const next = migrate(data);
  loadFailure = null;          // an explicit restore clears the read-only lock
  state = next;
  saveNow();
}

/* Download whatever is sitting in storage, readable or not — the escape hatch
   when the app can't parse it but you don't want to lose it. */
export function exportRawBackup() {
  const text = (loadFailure && loadFailure.raw) || JSON.stringify(state, null, 2);
  return saveFile(`ppl-raw-${todayISO()}.json`, text);
}

export function resetAll() {
  loadFailure = null;
  state = blankState();
  saveNow();
}
