// Unit tests for the Google Sheets helpers (`tab.sheet`), against a fake sheet
// that behaves like the real page in the ways that matter: the Name Box jumps to
// a cell (and to the next visible one past a hidden row), Enter opens the cell
// editor, typing is ignored while the tab is hidden and unfocused (focus emulation
// makes it count), and a typed date is stored
// in Sheets' own format.
//
// Run: make test   (or: node --test tests/)

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { SCRIPTS } from './helpers.mjs';

const { makeSheetApi, parseRef, NAME_BOX } = await import(resolve(SCRIPTS, 'sheets.mjs'));
const { parseKeySpec } = await import(resolve(SCRIPTS, 'tab-control-cli.mjs'));

// --- a fake Google Sheets tab ----------------------------------------------

function fakeSheet({ cells = {}, hiddenRows = [], visible = true, missedJumps = 0 } = {}) {
  const state = {
    cells: { ...cells }, hiddenRows: new Set(hiddenRows), visible, missedJumps,
    at: 'A1', focus: 'grid', typed: '', editor: null, caretAtEnd: false, fronted: 0, edits: 0, focusEmulated: false,
  };
  const split = (ref) => { const [, c, r] = ref.match(/^([A-Z]+)(\d+)$/); return [c, Number(r)]; };
  const store = (text) => (/^Dec 14$/.test(text) ? '12/14/2026' : text);

  function jump(ref) {
    if (state.missedJumps > 0) { state.missedJumps--; return; }
    let [col, row] = split(ref);
    while (state.hiddenRows.has(row)) row++;
    state.at = `${col}${row}`;
  }

  const tab = {
    eval: async (expr, ...args) => {
      if (typeof expr === 'function') {
        // The caret placement in the cell editor: (selector, toEnd).
        if (state.editor === null) throw new Error('the cell editor did not open');
        state.caretAtEnd = args[1];
        return undefined;
      }
      if (expr === 'document.visibilityState') return state.visible ? 'visible' : 'hidden';
      if (expr.includes('.select()')) { state.typed = ''; return undefined; }
      if (expr.includes(NAME_BOX)) return state.at;
      if (expr.includes('formula-bar')) return state.cells[state.at] ?? '';
      throw new Error(`unexpected eval: ${expr}`);
    },
    click: async (selector) => { if (selector === NAME_BOX) state.focus = 'namebox'; },
    type: async (text) => {
      if (!state.visible && !state.focusEmulated) return; // what Sheets does in an unfocused background tab
      if (state.focus === 'namebox') state.typed += text;
      else if (state.editor !== null) state.editor = state.caretAtEnd ? state.editor + text : text;
    },
    key: async (spec) => {
      if (spec === 'Escape') { state.editor = null; state.focus = 'grid'; return; }
      if (spec !== 'Enter') throw new Error(`unexpected key ${spec}`);
      if (state.focus === 'namebox') { if (state.visible || state.focusEmulated) jump(state.typed); state.focus = 'grid'; return; }
      if (state.editor === null) { state.editor = state.cells[state.at] ?? ''; state.caretAtEnd = false; return; }
      state.cells[state.at] = store(state.editor);
      state.editor = null;
      state.edits++;
    },
    front: async () => { state.visible = true; state.fronted++; },
    cdp: async (method, params) => {
      if (method !== 'Emulation.setFocusEmulationEnabled') throw new Error(`unexpected cdp ${method}`);
      state.focusEmulated = params.enabled;
      return {};
    },
  };
  return { tab, state };
}

const noSleep = async () => {};
const sheetOf = (opts, apiOpts) => { const f = fakeSheet(opts); return { ...f, sheet: makeSheetApi(f.tab, noSleep, apiOpts) }; };

// --- parseRef --------------------------------------------------------------

test('parseRef accepts A1 cells in any case and rejects ranges and junk', () => {
  assert.deepEqual(parseRef('k25'), { ref: 'K25', col: 'K', row: 25 });
  for (const bad of ['', 'K', '25', 'K0', 'A1:B2', 'Sheet1!A1', null]) {
    assert.throws(() => parseRef(bad), /expected a cell like "K25"/, String(bad));
  }
});

// --- set / get -------------------------------------------------------------

test('set writes a cell and get reads it back', async () => {
  const { sheet, state } = sheetOf({ cells: { K20: 'Open' } });
  assert.equal(await sheet.set('K20', 'Applied on box'), 'Set K20');
  assert.equal(state.cells.K20, 'Applied on box');
  assert.equal(await sheet.get('K20'), 'Applied on box');
});

test('set leaves a cell that already holds the value alone, so a script can be re-run', async () => {
  const { sheet, state } = sheetOf({ cells: { K20: 'Applied on box' } });
  assert.match(await sheet.set('K20', 'Applied on box'), /already holds/);
  assert.equal(state.edits, 0);
});

test('set fails when the stored value differs, unless verify accepts it', async () => {
  const { sheet } = sheetOf();
  await assert.rejects(sheet.set('C27', 'Dec 14'), /wrote C27 but it holds "12\/14\/2026"/);
  const { sheet: again, state } = sheetOf();
  await again.set('C27', 'Dec 14', { verify: (got) => got === '12/14/2026' });
  assert.equal(state.cells.C27, '12/14/2026');
});

// --- append ----------------------------------------------------------------

test('append keeps the existing text and adds to its end', async () => {
  const { sheet, state } = sheetOf({ cells: { L20: '[max] seen on the kiosk.' } });
  assert.equal(await sheet.append('L20', ' [dagang] Fixed on box.'), 'Appended to L20');
  assert.equal(state.cells.L20, '[max] seen on the kiosk. [dagang] Fixed on box.');
});

test('append does not add the same text twice', async () => {
  const { sheet, state } = sheetOf({ cells: { L20: 'old [dagang] Fixed on box.' } });
  assert.match(await sheet.append('L20', ' [dagang] Fixed on box.'), /already has/);
  assert.equal(state.edits, 0);
});

// --- select ----------------------------------------------------------------

test('select retries when the Name Box ignores a jump', async () => {
  const { sheet, state } = sheetOf({ missedJumps: 2 });
  assert.equal(await sheet.select('K25'), 'K25');
  assert.equal(state.at, 'K25');
});

test('select on a hidden row fails and names the hidden-row cause', async () => {
  const { sheet } = sheetOf({ hiddenRows: [7, 8] });
  await assert.rejects(sheet.select('K7'), /could not go to K7: Sheets went to K9\. A hidden row/);
});

test('editing a background tab stays in the background: focus emulation, never the foreground', async () => {
  const { sheet, state } = sheetOf({ visible: false, cells: { K20: 'Open' } });
  await sheet.set('K20', 'Applied on box');
  assert.equal(state.fronted, 0);
  assert.equal(state.visible, false);
  assert.equal(state.cells.K20, 'Applied on box');
});

test('the foreground is taken only when asked for', async () => {
  const { sheet, state } = sheetOf({ visible: false, cells: { K20: 'Open' } }, { foreground: true });
  await sheet.set('K20', 'Applied on box');
  assert.equal(state.fronted, 1);
  assert.equal(state.cells.K20, 'Applied on box');
});

// --- findRow ---------------------------------------------------------------

test('findRow returns the sheet\'s own row number, skipping hidden rows', async () => {
  const { sheet } = sheetOf({
    hiddenRows: [3, 4],
    cells: { F2: 'Tapping LiveX Try-On...', F3: 'The avatar read a raw page (hidden copy)', F5: 'The avatar read a raw page result aloud' },
  });
  assert.equal(await sheet.findRow('F', 'The avatar read a raw page'), 5);
  assert.equal(await sheet.findRow('f', /raw page result/), 5);
});

test('findRow with "" finds the first empty row, and null when nothing matches', async () => {
  const { sheet } = sheetOf({ cells: { F2: 'a', F3: 'b' } });
  assert.equal(await sheet.findRow('F', ''), 4);
  assert.equal(await sheet.findRow('F', 'zzz', { to: 6 }), null);
});

// --- keys a sheet needs ------------------------------------------------------

test('key accepts function keys, letters and digits for shortcuts such as F2 and Ctrl+A', () => {
  assert.equal(parseKeySpec('F2').def.code, 'F2');
  assert.equal(parseKeySpec('F12').def.keyCode, 123);
  const ctrlA = parseKeySpec('Ctrl+a');
  assert.equal(ctrlA.def.code, 'KeyA');
  assert.equal(ctrlA.def.keyCode, 65);
  assert.equal(ctrlA.modifiers, 2);
  assert.equal(parseKeySpec('7').def.code, 'Digit7');
});

test('a fill that did not land names a background tab as the likely cause, and only then', async () => {
  const { fillMismatchMessage } = await import(resolve(SCRIPTS, 'tab-control-cli.mjs'));
  const hidden = fillMismatchMessage('#t-name-box', 'L7', 'A1', true);
  assert.match(hidden, /element now holds "A1"\. The tab is in the background.*\(front\)/);
  assert.doesNotMatch(fillMismatchMessage('#t-name-box', 'L7', 'A1', false), /background/);
});
