/* Stations, and their calibration.

   Some exercises are done on more than one thing, and the things disagree.
   Three cable stacks whose stickers don't match. Two preacher curl machines,
   one marked in kilograms and one in whatever the Coco one counts in. An
   incline press you do with dumbbells, or on the machine when the bench is
   taken.

   Nothing here recovers a true weight — nobody knows what the sticker on a
   worn stack really means. What it does is make the numbers comparable: inside
   each family one station is the reference, every other one records how its
   readings translate, and the same lift logged anywhere lands on one scale. */

import {
  uid, machineGroups, getMachineGroup, upsertMachineGroup, deleteMachineGroup,
  sortedMachines, getMachine, referenceMachine, upsertMachine, deleteMachine,
  isCalibrated, setUsesStack, stackEntries, DEFAULT_GROUP, num
} from './store.js';
import { esc, icon, toast, openSheet, closeSheet, confirmSheet, fmtNum } from './ui.js';
import { back } from './app.js';
import { pickExerciseSheet } from './editor.js';

export function renderMachines(view) {
  const groups = machineGroups();
  const bound = stackEntries();

  view.innerHTML = `
    <header class="screen-head bordered">
      <button class="icon-btn plain" data-back aria-label="Back">${icon('back')}</button>
      <div class="screen-title">Stations</div>
    </header>

    <div class="pad tiny muted" style="padding-top:10px;line-height:1.6">
      A family is one set of things the same exercise gets done on. Say what you
      do on one and what you do on another for the same effort, and every logged
      set lands on one scale.
    </div>

    ${groups.map((g) => groupBlock(g, bound)).join('')}

    <div class="pad" style="padding-top:26px">
      <button class="btn ghost" data-add-group>${icon('plus')} Add a family</button>
    </div>

    <div class="pad tiny muted" style="padding:16px 16px 30px;line-height:1.6">
      Only the exercises listed above ask which one you used, and each is only
      ever offered its own family. Everything else — the dumbbells, the barbell,
      the fixed machines — never asks.
    </div>
  `;

  view.querySelector('[data-back]').addEventListener('click', () => back('#/settings'));

  view.querySelectorAll('[data-grp]').forEach((b) =>
    b.addEventListener('click', () => groupSheet(getMachineGroup(b.dataset.grp), view)));

  view.querySelectorAll('[data-m]').forEach((b) =>
    b.addEventListener('click', () => calibrateSheet(getMachine(b.dataset.m), view)));

  view.querySelectorAll('[data-add-m]').forEach((b) => b.addEventListener('click', () => {
    const group = b.dataset.addM;
    const g = getMachineGroup(group);
    const n = sortedMachines(group).length + 1;
    const created = {
      id: uid(), group, factor: null, reference: false,
      name: `${capitalise((g && g.noun) || 'Station')} ${n}`
    };
    upsertMachine(created);
    calibrateSheet(created, view);
  }));

  view.querySelectorAll('[data-add-ex]').forEach((b) => b.addEventListener('click', async () => {
    const group = b.dataset.addEx;
    const g = getMachineGroup(group);
    const name = await pickExerciseSheet({ title: `Which exercise is on the ${g ? g.name.toLowerCase() : 'these'}?` });
    if (!name) return;
    setUsesStack(name, true, group);
    renderMachines(view);
  }));

  view.querySelectorAll('[data-drop]').forEach((b) => b.addEventListener('click', () => {
    setUsesStack(b.dataset.drop, false);
    renderMachines(view);
  }));

  view.querySelectorAll('[data-add-group]').forEach((b) =>
    b.addEventListener('click', () => groupSheet(null, view)));
}

/* One family: its stations, then the exercises that ask about them. */
function groupBlock(g, bound) {
  const stations = sortedMachines(g.id);
  const ref = referenceMachine(g.id);
  const mine = bound.filter((e) => e.group === g.id);
  const one = capitalise(g.noun || 'station');

  return `
    <div class="grp-head">
      <span class="section-label">${esc(g.name)}</span>
      <button class="mini-btn" data-grp="${esc(g.id)}">Edit</button>
    </div>

    ${g.blurb ? `<div class="pad tiny muted" style="padding-bottom:10px;line-height:1.6">${esc(g.blurb)}</div>` : ''}

    ${stations.length ? stations.map((m) => `
      <button class="list-row ${m.reference ? 'c-pull' : isCalibrated(m) ? 'c-abs' : 'c-legs'}" data-m="${m.id}">
        <span class="swatch">${m.reference ? '&#9733;' : isCalibrated(m) ? icon('check') : '?'}</span>
        <span class="lr-main">
          <span class="lr-title">${esc(m.name)}</span>
          <span class="lr-sub">${esc(statusLine(m, ref))}</span>
        </span>
        <span class="chev">${icon('chev')}</span>
      </button>`).join('') : `
      <div class="pad tiny muted center" style="padding:14px 8px">Nothing in this family yet.</div>`}

    ${mine.length ? `
      <div class="grp-chips">
        ${mine.map((e) => `
          <span class="grp-chip">${esc(e.name)}<button class="chip-x" data-drop="${esc(e.name)}"
            aria-label="Stop asking on ${esc(e.name)}">${icon('close')}</button></span>`).join('')}
      </div>` : `
      <div class="pad tiny muted" style="padding:10px 16px 0">No exercises ask about these yet.</div>`}

    <div class="grp-actions">
      <button class="btn ghost" data-add-m="${esc(g.id)}">${icon('plus')} ${esc(one)}</button>
      <button class="btn ghost" data-add-ex="${esc(g.id)}">${icon('plus')} Exercise</button>
    </div>`;
}

function capitalise(s) {
  const t = String(s || '');
  return t.charAt(0).toUpperCase() + t.slice(1);
}

function statusLine(m, ref) {
  if (m.reference) return 'Reference — everything converts to this';
  if (!isCalibrated(m)) return 'Not calibrated — counts 1:1 for now';
  return `Counts as ${fmtNum(m.factor * 100, 0)}% of ${ref ? ref.name : 'reference'}`;
}

/* Naming a family, and what to call one of its things — the second one is the
   word the logging screen uses when it asks which you were on. */
function groupSheet(g, view) {
  const creating = !g;
  const fixed = !creating && g.id === DEFAULT_GROUP;

  openSheet({
    title: creating ? 'New family' : g.name,
    bodyHTML: `
      <div class="pad stack" style="padding-bottom:10px">
        <input class="field" id="g-name" value="${esc(creating ? '' : g.name)}"
               placeholder="Preacher curl" autocapitalize="words" autocomplete="off">

        <div class="cal-pair">
          <label>Call one a</label>
          <input class="field" id="g-noun" value="${esc(creating ? '' : (g.noun || ''))}"
                 placeholder="machine" autocapitalize="none" autocomplete="off">
        </div>

        <p class="tiny muted" style="line-height:1.6">
          That word is what the logging screen asks with — “Which machine?”,
          “Which cable?”. Leave it empty for “station”.
        </p>

        <button class="btn primary" data-save>${icon('check')} Save</button>
        ${creating || fixed ? '' : `
          <button class="btn danger" data-del>${icon('trash')} Remove family</button>`}
      </div>`,

    onMount(sheet) {
      const nameEl = sheet.querySelector('#g-name');
      const nounEl = sheet.querySelector('#g-noun');

      sheet.querySelector('[data-save]').addEventListener('click', () => {
        const name = nameEl.value.trim();
        if (!name) { toast('Give the family a name', 'error'); return; }
        const noun = nounEl.value.trim().toLowerCase() || 'station';
        upsertMachineGroup(creating
          ? { id: uid(), name, noun, blurb: '' }
          : { ...g, name, noun });
        closeSheet();
        toast(`${name} saved`, 'ok');
        renderMachines(view);
      });

      const del = sheet.querySelector('[data-del]');
      if (del) del.addEventListener('click', async () => {
        closeSheet();
        const ok = await confirmSheet({
          title: `Remove ${g.name}?`,
          message: 'Its stations go with it, and the exercises on them stop asking. ' +
                   'Sets already logged keep their numbers and stop being converted.',
          confirmLabel: 'Remove', danger: true
        });
        if (!ok) return;
        deleteMachineGroup(g.id);
        toast(`${g.name} removed`, 'ok');
        renderMachines(view);
      });
    }
  });
}

/* Calibration asks the only question you can actually answer standing in the
   gym: the same set, on two of them, reads what and what? */
function calibrateSheet(m, view) {
  if (!m) return;
  const group = m.group || DEFAULT_GROUP;
  const ref = referenceMachine(group);
  const isRef = !!m.reference;

  // Seed the pair from any factor already set, so reopening shows your answer.
  const seedRef = 40;
  const seedHere = m.factor ? String(Math.round((seedRef / m.factor) * 10) / 10) : '';

  openSheet({
    title: m.name,
    bodyHTML: `
      <div class="pad stack" style="padding-bottom:10px">
        <input class="field" id="m-name" value="${esc(m.name)}" placeholder="Name"
               autocapitalize="words" autocomplete="off">

        ${isRef ? `
          <p class="tiny muted" style="line-height:1.6">
            This is the reference for this family. Its numbers are the scale, so
            there is nothing to calibrate — every other one is expressed in these.
          </p>` : `
          <p class="tiny muted" style="line-height:1.6">
            Same exercise, same effort, two of them. What does each one read?
          </p>

          <div class="cal-pair">
            <label>${esc(ref ? ref.name : 'Reference')}</label>
            <input class="field" id="m-ref" inputmode="decimal" value="${seedRef}" placeholder="40">
          </div>
          <div class="cal-pair">
            <label>${esc(m.name)}</label>
            <input class="field" id="m-here" inputmode="decimal" value="${esc(seedHere)}" placeholder="90">
          </div>

          <div class="cal-out" id="m-out"></div>`}

        <button class="btn primary" data-save>${icon('check')} Save</button>
        ${isRef ? '' : `
          <button class="btn" data-clear>Mark not calibrated</button>
          <button class="btn danger" data-del>${icon('trash')} Remove</button>`}
      </div>`,

    onMount(sheet) {
      const nameEl = sheet.querySelector('#m-name');
      const refEl = sheet.querySelector('#m-ref');
      const hereEl = sheet.querySelector('#m-here');
      const out = sheet.querySelector('#m-out');

      const factorNow = () => {
        const a = num(refEl && refEl.value);
        const b = num(hereEl && hereEl.value);
        return a > 0 && b > 0 ? a / b : null;
      };

      const draw = () => {
        if (!out) return;
        const f = factorNow();
        const here = num(hereEl.value);
        out.innerHTML = f
          ? `<b>${esc(nameEl.value.trim() || m.name)}</b> counts as <b>${fmtNum(f * 100, 0)}%</b> — ` +
            `${fmtNum(here)} on it is ${fmtNum(here * f)} on ${esc(ref ? ref.name : 'the reference')}.`
          : 'Fill in both numbers to see the conversion.';
      };
      if (refEl) refEl.addEventListener('input', draw);
      if (hereEl) hereEl.addEventListener('input', draw);
      if (nameEl) nameEl.addEventListener('input', draw);
      draw();

      sheet.querySelector('[data-save]').addEventListener('click', () => {
        const next = { ...m, name: nameEl.value.trim() || m.name };
        if (!isRef) {
          const f = factorNow();
          if (!f) { toast('Enter both numbers, or mark it not calibrated', 'error'); return; }
          next.factor = f;
        }
        upsertMachine(next);
        closeSheet();
        toast(`${next.name} saved`, 'ok');
        renderMachines(view);
      });

      const clear = sheet.querySelector('[data-clear]');
      if (clear) clear.addEventListener('click', () => {
        upsertMachine({ ...m, name: nameEl.value.trim() || m.name, factor: null });
        closeSheet();
        renderMachines(view);
      });

      const del = sheet.querySelector('[data-del]');
      if (del) del.addEventListener('click', async () => {
        closeSheet();
        const ok = await confirmSheet({
          title: `Remove ${m.name}?`,
          message: 'Sets already logged on it keep their numbers and stop being converted.',
          confirmLabel: 'Remove', danger: true
        });
        if (!ok) return;
        deleteMachine(m.id);
        toast(`${m.name} removed`, 'ok');
        renderMachines(view);
      });
    }
  });
}
