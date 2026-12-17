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
import { runInNewContext } from 'node:vm';
import { resolve } from 'node:path';
import { SCRIPTS } from './helpers.mjs';

const {
  makeSheetApi, readExportCsv, replacementSteps, parseRef, NAME_BOX, columnIndex, columnName, parseCsv, sheetLocation, cellMatcher, matchingRows,
  qualifyRange, replacedCount, countMatches, DIALOG_PROBE, OTHER_DIALOG_PROBE, NAME_BOX_FOCUSED, gridState, tagSheetTab, inspectFindReplace, MAX_JUMPS, SheetStopError,
} = await import(resolve(SCRIPTS, 'sheets.mjs'));
const { parseKeySpec } = await import(resolve(SCRIPTS, 'tab-control-cli.mjs'));

// --- a fake Google Sheets tab ----------------------------------------------

function fakeSheet({
  cells = {}, hiddenRows = [], visible = true, missedJumps = 0, nameBoxKeepsText = false, nameBoxRefusesFocus = false,
  nameBoxIgnoresClear = false, jumpDialog = '',
} = {}) {
  const state = {
    cells: { ...cells }, hiddenRows: new Set(hiddenRows), visible, missedJumps, nameBoxKeepsText, nameBoxRefusesFocus, nameBoxIgnoresClear, jumpDialog,
    dialog: '', dialogs: 0,
    at: 'A1', focus: 'grid', typed: '', editor: null, caretAtEnd: false, fronted: 0, edits: 0, focusEmulated: false,
    jumps: 0, tabName: 'Gaps', gid: '0', readyAfter: 0, selected: false, keys: [],
  };
  // A Name Box that keeps its text shows the current cell, as the real one does.
  if (nameBoxKeepsText) state.typed = state.at;
  const split = (ref) => { const [, c, r] = ref.match(/^([A-Z]+)(\d+)$/); return [c, Number(r)]; };
  const store = (text) => (/^Dec 14$/.test(text) ? '12/14/2026' : text);

  function jump(ref) {
    state.jumps++;
    // What the real Name Box does with text that is not a cell or range.
    if (!/^[A-Z]+[1-9][0-9]*$/.test(ref)) { state.dialog = 'Invalid range'; state.dialogs++; return; }
    if (state.jumpDialog) { state.dialog = state.jumpDialog; state.dialogs++; return; }
    if (state.missedJumps > 0) { state.missedJumps--; return; }
    let [col, row] = split(ref);
    while (state.hiddenRows.has(row)) row++;
    state.at = `${col}${row}`;
  }

  const tab = {
    eval: async (expr, ...args) => {
      if (expr === gridState) {
        if (state.readyAfter-- > 0) return null;
        return { name: state.tabName, gid: state.gid, cell: state.at, formula: state.cells[state.at] ?? '' };
      }
      if (expr === tagSheetTab) {
        if (!['Gaps', 'Results'].includes(args[0])) throw new Error('expected one visible sheet tab');
        state.targetTab = args[0]; return;
      }
      if (typeof expr === 'function') {
        const editor = state.editor === null ? null : { contains: () => false };
        return runInNewContext(`(${expr.toString()})(...args)`, {
          args,
          document: {
            activeElement: state.editorUnfocused ? {} : editor,
            querySelector: () => editor,
            createRange: () => ({ selectNodeContents: () => { state.caretAtEnd = false; },
              collapse: () => { state.caretAtEnd = true; } }),
          },
          getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
        });
      }
      if (expr === 'document.visibilityState') return state.visible ? 'visible' : 'hidden';
      if (expr === DIALOG_PROBE || expr === OTHER_DIALOG_PROBE) return state.dialog;
      if (expr === NAME_BOX_FOCUSED) return state.focus === 'namebox';
      if (typeof expr === 'string' && expr.includes("box.value = ''")) { if (!state.nameBoxIgnoresClear) state.typed = ''; return state.typed; }
      // The Name Box's text: what is being typed while it has focus, else the current cell.
      if (expr.includes(NAME_BOX)) return state.focus === 'namebox' ? state.typed : state.at;
      if (expr.includes('formula-bar')) return state.cells[state.at] ?? '';
      throw new Error(`unexpected eval: ${expr}`);
    },
    click: async (selector) => {
      if (state.dialog) return;
      if (selector.includes('sheet-tab')) { state.tabName = state.targetTab; state.gid = '1'; state.readyAfter = 4; state.cells = { C1: 'new tab' }; }
      if (selector === NAME_BOX && !state.nameBoxRefusesFocus) state.focus = 'namebox';
    },
    type: async (text) => {
      if (!state.visible && !state.focusEmulated) return; // what Sheets does in an unfocused background tab
      if (state.focus === 'namebox') state.typed += text;
      else if (state.editor !== null) state.editor = state.caretAtEnd ? state.editor + text : text;
    },
    info: async () => ({ url: `https://docs.google.com/spreadsheets/d/test/edit#gid=${state.gid}` }),
    key: async (spec) => {
      state.keys.push(spec);
      if (spec === 'Home') return;
      if (spec === 'Shift+End') { state.selected = true; return; }
      if (spec === 'Backspace') { if (state.selected && !state.nameBoxIgnoresClear) state.typed = ''; return; }
      if (state.dialog) { if (spec === 'Escape') state.dialog = ''; return; } // a dialog takes every key
      if (spec === 'Escape') { state.editor = null; state.focus = 'grid'; return; }
      if (spec !== 'Enter') throw new Error(`unexpected key ${spec}`);
      if (state.focus === 'namebox') {
        if (state.visible || state.focusEmulated) jump(state.typed);
        state.focus = 'grid';
        if (state.nameBoxKeepsText) state.typed = state.at;
        return;
      }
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

// The tab as the real export gives it: every row, hidden ones included, quoted CSV.
function exportOf(cells) {
  const refs = Object.keys(cells).map((ref) => ref.match(/^([A-Z]+)(\d+)$/));
  const lastRow = Math.max(0, ...refs.map((m) => Number(m[2])));
  const lastCol = Math.max(0, ...refs.map((m) => columnIndex(m[1])));
  const quote = (text) => `"${String(text).replaceAll('"', '""')}"`;
  const lines = [];
  for (let row = 1; row <= lastRow; row++) {
    const line = [];
    for (let col = 0; col <= lastCol; col++) line.push(quote(cells[`${columnName(col)}${row}`] ?? ''));
    lines.push(line.join(','));
  }
  return lines.join('\r\n');
}

const noSleep = async () => {};
const sheetOf = (opts, apiOpts = {}) => {
  const f = fakeSheet(opts);
  const readCsv = apiOpts.readCsv ?? (async () => exportOf(f.state.cells));
  return { ...f, sheet: makeSheetApi(f.tab, noSleep, { ...apiOpts, readCsv }) };
};
const noExport = { readCsv: async () => { throw new Error('the sheet export answered 403'); } };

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

// --- stopping instead of flooding the user with dialogs -----------------------

test('a jump that makes Sheets show a dialog stops the run after one dialog, and preserves it', async () => {
  const { sheet, state } = sheetOf({ jumpDialog: 'Invalid range' });
  await assert.rejects(sheet.select('K25'), (error) => error instanceof SheetStopError && /Invalid range/.test(error.message));
  assert.equal(state.dialogs, 1);
  assert.equal(state.dialog, 'Invalid range');
});

test('findRow stops at the first dialog instead of trying row after row', async () => {
  const { sheet, state } = sheetOf({ jumpDialog: 'Invalid range', cells: { B2: '1', B3: '2' } }, noExport);
  await assert.rejects(sheet.findRow('B', /^2$/), SheetStopError);
  assert.equal(state.dialogs, 1);
});

test('a Name Box that keeps its old cell text still jumps, instead of typing "C1J3"', async () => {
  const { sheet, state } = sheetOf({ nameBoxKeepsText: true, cells: { J3: 'x', C1: 'Rows pass' } });
  await sheet.select('J3');
  assert.equal(await sheet.get('C1'), 'Rows pass');
  assert.equal(state.at, 'C1');
  assert.equal(state.dialogs, 0);
});

test('text other than the cell in the Name Box is never entered: Escape, no jump, no named range', async () => {
  const { sheet, state } = sheetOf({ nameBoxKeepsText: true, nameBoxIgnoresClear: true });
  await assert.rejects(sheet.select('K25'), (error) => error instanceof SheetStopError && /did not clear/.test(error.message));
  assert.equal(state.jumps, 0);
  assert.equal(state.at, 'A1');
  assert.equal(state.focus, 'namebox');
});

test('nothing is typed when the Name Box does not take focus, so no cell gets the text', async () => {
  const { sheet, state } = sheetOf({ nameBoxRefusesFocus: true, cells: { A1: 'header' } });
  await assert.rejects(sheet.get('K25'), /did not take focus/);
  assert.equal(state.cells.A1, 'header');
  assert.equal(state.typed, '');
});

test('a dialog already open stops the run before any key is pressed', async () => {
  const { sheet, state } = sheetOf();
  state.dialog = 'Invalid range';
  await assert.rejects(sheet.select('K25'), /before going to K25/);
  assert.equal(state.jumps, 0);
});

test(`one sheet API stops after ${MAX_JUMPS} Name Box jumps`, async () => {
  const { sheet } = sheetOf({ hiddenRows: Array.from({ length: 400 }, (_, i) => i + 2) }, noExport);
  await assert.rejects(sheet.findRow('B', /^8$/), new RegExp(`more than ${MAX_JUMPS} Name Box jumps`));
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

test('findRow without the export still finds rows one by one, skipping hidden rows', async () => {
  const { sheet } = sheetOf({ hiddenRows: [3], cells: { B3: '8', B4: '8' } }, noExport);
  assert.equal(await sheet.findRow('B', /^8$/), 4);
});

test('findRow jumps only to the rows the export names, not through every row', async () => {
  const cells = Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`B${i + 2}`, String(i + 1)]));
  const { sheet, state } = sheetOf({ cells });
  assert.equal(await sheet.findRow('B', /^46$/), 47);
  assert.ok(state.jumps <= 2, `jumped ${state.jumps} times`);
});

test('findRow passes over a hidden match the export includes and returns the visible one', async () => {
  const { sheet } = sheetOf({ hiddenRows: [5], cells: { B5: '28', B9: '28' } });
  assert.equal(await sheet.findRow('B', /^28$/), 9);
});

test('findRow is right even when the export numbers rows differently from the sheet', async () => {
  const shifted = { readCsv: async () => ',ID\r\n,28\r\n' }; // says B2; the sheet has it at B6
  const { sheet } = sheetOf({ cells: { B6: '28' } }, shifted);
  assert.equal(await sheet.findRow('B', /^28$/, { to: 10 }), 6);
});

test('findRow trusts an export with no match, and finds an empty row past its end', async () => {
  const { sheet, state } = sheetOf({ cells: { B2: '1', B3: '2' } });
  assert.equal(await sheet.findRow('B', /^99$/), null);
  assert.equal(state.jumps, 0);
  assert.equal(await sheet.findRow('B', ''), 4);
});

test('findRows lists every matching row from one export', async () => {
  const { sheet, state } = sheetOf({ cells: { K2: 'Open', K3: 'Ready for retest', K4: 'Open', K9: 'Open' } });
  assert.deepEqual(await sheet.findRows('K', 'Open'), [2, 4, 9]);
  assert.equal(state.jumps, 0);
});

test('table returns the tab as rows of cells, row 1 first', async () => {
  const { sheet } = sheetOf({ cells: { A1: 'ID', B2: 'x, "y"' } });
  assert.deepEqual(await sheet.table(), [['ID', ''], ['', 'x, "y"']]);
});

test('lookups share one export until a write changes the sheet', async () => {
  let exports = 0;
  const f = fakeSheet({ cells: { K2: 'Open', K3: 'Open' } });
  const sheet = makeSheetApi(f.tab, noSleep, { readCsv: async () => { exports++; return exportOf(f.state.cells); } });
  assert.deepEqual(await sheet.findRows('K', 'Open'), [2, 3]);
  assert.equal(await sheet.findRow('K', 'Open'), 2);
  assert.equal(exports, 1);
  await sheet.set('K2', 'Ready for retest');
  assert.deepEqual(await sheet.findRows('K', 'Open'), [3]);
  assert.equal(exports, 2);
  await sheet.table({ fresh: true });
  assert.equal(exports, 3);
});

test('a rate-limited export is retried after a wait; other failures are not', async () => {
  const waits = [];
  const limited = (times) => {
    let calls = 0;
    return async () => {
      if (calls++ < times) throw Object.assign(new Error('the sheet export failed: 429'), { status: 429 });
      return 'ID\r\n8\r\n';
    };
  };
  const sleepy = async (ms) => { waits.push(ms); };
  const sheet = makeSheetApi(fakeSheet().tab, sleepy, { readCsv: limited(2) });
  assert.deepEqual(await sheet.table(), [['ID'], ['8']]);
  assert.equal(waits.length, 2);
  const tooMany = makeSheetApi(fakeSheet().tab, noSleep, { readCsv: limited(9) });
  await assert.rejects(tooMany.table(), /429/);
  let calls = 0;
  const forbidden = makeSheetApi(fakeSheet().tab, noSleep, {
    readCsv: async () => { calls++; throw Object.assign(new Error('the sheet export failed: 403'), { status: 403 }); },
  });
  await assert.rejects(forbidden.table(), /403/);
  assert.equal(calls, 1);
});

// --- pure helpers ------------------------------------------------------------

test('columnIndex and columnName convert both ways and reject junk', () => {
  for (const [name, index] of [['A', 0], ['K', 10], ['Z', 25], ['AA', 26], ['AZ', 51], ['ZZ', 701], ['AAA', 702]]) {
    assert.equal(columnIndex(name), index, name);
    assert.equal(columnName(index), name, String(index));
  }
  assert.equal(columnIndex('k'), 10);
  for (const bad of ['', 'K1', 'ABCD', null]) assert.throws(() => columnIndex(bad), /expected a column/, String(bad));
  assert.throws(() => columnName(-1), /expected a column index/);
});

test('parseCsv handles quotes, commas, newlines inside a cell and CRLF line ends', () => {
  assert.deepEqual(parseCsv('a,"b, c","say ""hi"""\r\n"line1\nline2",,x\r\n'), [
    ['a', 'b, c', 'say "hi"'],
    ['line1\nline2', '', 'x'],
  ]);
  assert.deepEqual(parseCsv('a,b'), [['a', 'b']]);
  assert.deepEqual(parseCsv(''), []);
});

test('sheetLocation reads the spreadsheet id and tab from any Sheets URL', () => {
  assert.deepEqual(sheetLocation('https://docs.google.com/spreadsheets/d/1_FiC-x/edit#gid=123'), { id: '1_FiC-x', gid: '123' });
  assert.deepEqual(sheetLocation('https://docs.google.com/spreadsheets/d/abc/edit?gid=7#gid=7'), { id: 'abc', gid: '7' });
  assert.deepEqual(sheetLocation('https://docs.google.com/spreadsheets/d/abc/edit'), { id: 'abc', gid: '0' });
  assert.throws(() => sheetLocation('https://example.com/'), /not a Google Sheets URL/);
});

test('cellMatcher: prefix, empty cell, and a /g RegExp that gives the same answer every time', () => {
  assert.equal(cellMatcher('Open')('Open item'), true);
  assert.equal(cellMatcher('')('  '), true);
  assert.equal(cellMatcher('')('x'), false);
  const global = cellMatcher(/^28$/g);
  assert.deepEqual([global('28'), global('28'), global('28')], [true, true, true]);
});

test('matchingRows numbers rows from 1 and honours from/to', () => {
  const rows = [['ID'], ['1'], ['2'], ['1'], ['1']];
  assert.deepEqual(matchingRows(rows, 'A', /^1$/), [2, 4, 5]);
  assert.deepEqual(matchingRows(rows, 'A', /^1$/, { from: 3, to: 4 }), [4]);
  assert.deepEqual(matchingRows(rows, 'B', ''), [2, 3, 4, 5]);
});

// --- readExportCsv ------------------------------------------------------------

function fakeLoader({ chunks = [], success = true, status = 200, failRead = false } = {}) {
  const calls = [];
  let next = 0;
  const tab = {
    info: async () => ({ url: 'https://docs.google.com/spreadsheets/d/SHEET1/edit#gid=42', title: 'UAT' }),
    cdp: async (method, params) => {
      calls.push([method, params]);
      if (method === 'Page.getFrameTree') return { frameTree: { frame: { id: 'F1' } } };
      if (method === 'Network.loadNetworkResource') return { resource: { success, httpStatusCode: status, stream: 'S1' } };
      if (method === 'IO.read') {
        if (failRead) throw new Error('stream gone');
        const chunk = chunks[next++];
        return { ...chunk, eof: next >= chunks.length };
      }
      if (method === 'IO.close') return {};
      throw new Error(`unexpected cdp ${method}`);
    },
  };
  return { tab, calls };
}

test('readExportCsv loads the tab\'s own export and joins its chunks as bytes', async () => {
  const bytes = Buffer.from('ID,Note\r\n8,café → ok\r\n', 'utf8');
  const cut = bytes.indexOf(0xc3) + 1; // splits the two bytes of "é" across chunks
  const { tab, calls } = fakeLoader({
    chunks: [
      { data: bytes.subarray(0, cut).toString('base64'), base64Encoded: true },
      { data: bytes.subarray(cut).toString('base64'), base64Encoded: true },
    ],
  });
  assert.equal(await readExportCsv(tab), 'ID,Note\r\n8,café → ok\r\n');
  const load = calls.find(([m]) => m === 'Network.loadNetworkResource')[1];
  assert.equal(load.url, 'https://docs.google.com/spreadsheets/d/SHEET1/export?format=csv&gid=42');
  assert.equal(load.frameId, 'F1');
  assert.equal(calls.at(-1)[0], 'IO.close');
});

test('readExportCsv names a failed load, and closes the stream when a read fails', async () => {
  await assert.rejects(readExportCsv(fakeLoader({ success: false, status: 403 }).tab), /the sheet export failed: 403/);
  const { tab, calls } = fakeLoader({ failRead: true });
  await assert.rejects(readExportCsv(tab), /stream gone/);
  assert.equal(calls.at(-1)[0], 'IO.close');
});

// --- replaceAll ---------------------------------------------------------------

test('qualifyRange puts a bare range on the current tab and keeps a named one', () => {
  assert.equal(qualifyRange('k2:k300', 'Gaps!B9'), 'Gaps!K2:K300');
  assert.equal(qualifyRange('K:K', "Q4 'plan'!A1"), "Q4 'plan'!K:K");
  assert.throws(() => qualifyRange('Other!A1:B2', 'Gaps!B9'), /current tab/);
  assert.throws(() => qualifyRange('K2:K300', ''), /current tab's name/);
  for (const bad of ['', 'K2 to K9', '=A1', null]) assert.throws(() => qualifyRange(bad, 'Gaps!B9'), /expected a range/, String(bad));
});

test('replacedCount reads the count Sheets reports, 0 for no matches, null otherwise', () => {
  assert.equal(replacedCount('Replaced 8 instances of Applied to box with Ready for retest'), 8);
  assert.equal(replacedCount('Replaced 1,204 instances of a with b'), 1204);
  assert.equal(replacedCount('No matches found'), 0);
  assert.equal(replacedCount('Match case'), null);
});

test('replaceAll refuses empty search text and unknown options before touching the tab', async () => {
  const { sheet, state } = sheetOf();
  await assert.rejects(sheet.replaceAll('', 'x'), /needs text to find/);
  await assert.rejects(sheet.replaceAll('a', 'b', { wholeWord: true }), /unknown replaceAll option wholeWord/);
  assert.equal(state.edits, 0);
});

test('replacementSteps keeps order, shares options, and lets a pair override them', () => {
  const steps = replacementSteps([['Pass 3/3', 'Pass'], { find: 'Fail 0/3', replace: 'Fail', range: 'K2:K9' }], { range: 'K2:K52', entireCell: true });
  assert.deepEqual(steps, [
    { find: 'Pass 3/3', replace: 'Pass', options: { range: 'K2:K52', entireCell: true } },
    { find: 'Fail 0/3', replace: 'Fail', options: { range: 'K2:K9', entireCell: true } },
  ]);
  assert.equal(replacementSteps([['gone', undefined]])[0].replace, '');
});

test('replacementSteps turns a RegExp into a regular-expression search with its case', () => {
  assert.deepEqual(replacementSteps([[/Fail [12]\/3/, 'Partial']])[0], { find: 'Fail [12]\\/3', replace: 'Partial', options: { regex: true, matchCase: true } });
  assert.equal(replacementSteps([[/pass/i, 'Pass']])[0].options.matchCase, false);
  assert.throws(() => replacementSteps([[/a/m, 'b']]), /pair 1: Sheets cannot use the RegExp flag\(s\) m/);
});

test('replacementSteps rejects a bad batch before anything runs', () => {
  for (const bad of [[], null, 'a']) assert.throws(() => replacementSteps(bad), /needs a list/);
  assert.throws(() => replacementSteps([['a', 'b'], ['', 'x']]), /pair 2: needs text to find/);
  assert.throws(() => replacementSteps([['a', 'b', 'c']]), /pair 1: expected \[find, replace\]/);
  assert.throws(() => replacementSteps([['a', 'b']], { wholeWord: true }), /pair 1: unknown option wholeWord/);
});

test('replaceMany checks every pair before touching the tab', async () => {
  const { sheet, state } = sheetOf();
  await assert.rejects(sheet.replaceMany([['a', 'b'], ['', 'x']]), /pair 2: needs text to find/);
  assert.equal(state.edits, 0);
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

test('countMatches counts the cells Find and replace would change, in the range and with its options', () => {
  const table = [
    ['Round', 'Rows pass 3/3', 'rows pass 3/3 (old)'],
    ['1', 'Rows pass 3/3', ''],
  ];
  assert.equal(countMatches(table, 'Rows pass 3/3'), 3);
  assert.equal(countMatches(table, 'Rows pass 3/3', { matchCase: true }), 2);
  assert.equal(countMatches(table, 'Rows pass 3/3', { range: 'A1:C1' }), 2);
  assert.equal(countMatches(table, 'Rows pass 3/3', { range: 'B:B', matchCase: true }), 2);
  assert.equal(countMatches(table, 'Rows pass 3/3', { range: 'Results!B2', entireCell: true }), 1);
  assert.equal(countMatches(table, 'rows pass 3/3', { entireCell: true, matchCase: true }), 0);
  assert.equal(countMatches(table, '^\\d$', { regex: true }), 1);
  assert.equal(countMatches(table, '3/3 (old)'), 1); // the text is literal unless regex
  assert.throws(() => countMatches(table, 'x', { range: 'nope!' }), /expected a range/);
});

test('append adds text occurring in the middle rather than treating it as an existing suffix', async () => {
  const { sheet, state } = sheetOf({ cells: { L20: 'note then more' } });
  await sheet.append('L20', ' note');
  assert.equal(state.cells.L20, 'note then more note');
});

test('the active hash gid wins over an older query gid', () => {
  assert.equal(sheetLocation('https://docs.google.com/spreadsheets/d/test/edit?gid=0#gid=42').gid, '42');
});

test('goToTab waits for a delayed grid, invalidates the export, and writes on the new tab', async () => {
  const { sheet, state } = sheetOf({ cells: { C1: 'old tab' }, nameBoxKeepsText: true });
  await sheet.table();
  assert.equal(await sheet.goToTab('Results'), 'Results');
  assert.ok(state.readyAfter < 0);
  assert.equal((await sheet.table())[0][2], 'new tab');
  await sheet.set('C1', 'updated');
  assert.equal(state.cells.C1, 'updated');
  assert.equal(state.fronted, 0);
  await assert.rejects(sheet.goToTab('Missing'), /expected one visible/);
});

test('writes stop without typing when the grid stays busy', async () => {
  const { sheet, state } = sheetOf();
  state.readyAfter = 100;
  await assert.rejects(sheet.set('C1', 'unsafe'), /did not settle/);
  assert.equal(state.keys.length, 0);
  assert.equal(state.edits, 0);
});

test('table invalidates cached data after a tab switch outside the helper', async () => {
  const { sheet, state } = sheetOf({ cells: { A1: 'first' } });
  await sheet.table();
  state.gid = '2'; state.cells = { A1: 'second' };
  assert.equal((await sheet.table())[0][0], 'second');
});

test('Name Box input events clear a separate application model before inserting the target', async () => {
  const f = fakeSheet({ nameBoxKeepsText: true });
  let model = 'J3';
  const originalEval = f.tab.eval;
  f.tab.eval = async (expr, ...args) => {
    // A direct value assignment does not update the model used on the next input.
    if (typeof expr === 'string' && expr.includes("box.value = ''")) { f.state.typed = ''; return ''; }
    return originalEval(expr, ...args);
  };
  const originalKey = f.tab.key;
  f.tab.key = async spec => { await originalKey(spec); if (spec === 'Backspace') model = f.state.typed; };
  f.tab.type = async text => { model += text; f.state.typed = model; };
  const sheet = makeSheetApi(f.tab, noSleep);
  await sheet.select('C1');
  assert.equal(f.state.at, 'C1');
});

test('a late Name Box rewrite or lost focus prevents Enter', async () => {
  for (const loseFocus of [false, true]) {
    const f = fakeSheet();
    const type = f.tab.type;
    f.tab.type = async text => { await type(text); f.state.pending = true; };
    const sheet = makeSheetApi(f.tab, async () => {
      if (!f.state.pending) return;
      if (loseFocus) f.state.focus = 'grid';
      else f.state.typed = 'C1J3';
    });
    await assert.rejects(sheet.select('C1'), SheetStopError);
    assert.equal(f.state.keys.includes('Enter'), false);
  }
});

test('passive chat bubbles and blocking dialogs are preserved without any keystroke', async () => {
  for (const message of ['Close Learn more Join chat', 'Invalid range', 'Find and replace']) {
    const { sheet, state } = sheetOf();
    state.dialog = message;
    await assert.rejects(sheet.select('C1'), SheetStopError);
    await assert.rejects(sheet.replaceAll('old', 'new'), SheetStopError);
    assert.equal(state.dialog, message);
    assert.deepEqual(state.keys, []);
  }
});

// A dialog fake exercises the public replaceAll flow, including clicks and scope
// persistence. DOM extraction is tested separately below with nested result text.
function replacementSheet({ message = 'Replaced 2 instances', keepScope = true, unchanged = false,
  cells = { A1: 'old', A2: 'old' }, partial = false, popup = '' } = {}) {
  const f = fakeSheet({ cells });
  const ui = { open: false, scope: 'All sheets', range: 'Gaps!A1', options: Object.fromEntries(
    ['matchCase', 'entireCell', 'regex', 'formulas', 'links'].map(k => [k, false])), lines: [], writes: 0 };
  const originalEval = f.tab.eval;
  f.tab.eval = async (expr, ...args) => {
    if (expr === inspectFindReplace || (typeof expr === 'function' && expr.name === 'inspectFindReplace'))
      return ui.open ? { hasControls: true, ...ui } : null;
    if (typeof expr === 'function' && args[0] === 'Find and replace') return true;
    if (typeof expr === 'function' && ['This sheet', 'Specific range'].includes(args[0])) return true;
    if (typeof expr === 'function' && args[0]?.startsWith('[data-ctc-sheet=')) {
      const name = JSON.parse(args[0].slice('[data-ctc-sheet='.length, -1));
      return ui[name];
    }
    return originalEval(expr, ...args);
  };
  f.tab.waitfor = async () => {};
  f.tab.fill = async (selector, text) => { ui[JSON.parse(selector.slice('[data-ctc-sheet='.length, -1))] = text; };
  const click = f.tab.click;
  f.tab.click = async selector => {
    if (!selector.startsWith('[data-ctc-sheet=')) return click(selector);
    const action = JSON.parse(selector.slice('[data-ctc-sheet='.length, -1));
    if (action === 'menu:find-replace') ui.open = true;
    if (action === 'button:Done') ui.open = false;
    if (keepScope && action === 'scope:this') ui.scope = 'This sheet';
    if (keepScope && action === 'scope:range') ui.scope = 'Specific range';
    if (action.startsWith('option:')) ui.options[action.slice(7)] = !ui.options[action.slice(7)];
    if (action === 'button:Replace all') {
      ui.writes++;
      f.state.dialog = popup;
      if (!unchanged) for (const ref of Object.keys(f.state.cells)) {
        f.state.cells[ref] = f.state.cells[ref].replaceAll(ui.find, ui.replace);
        if (partial) break;
      }
      ui.lines = message ? [message] : [];
    }
  };
  const key = f.tab.key;
  f.tab.key = async spec => { if (spec !== 'Tab') await key(spec); };
  return { ...f, ui, sheet: makeSheetApi(f.tab, noSleep, { readCsv: async () => exportOf(f.state.cells) }) };
}

test('replaceAll sets range and options, reads a result, and closes its own successful dialog', async () => {
  const { sheet, ui } = replacementSheet();
  const result = await sheet.replaceAll('old', 'new', { range: 'A1:A2', entireCell: true });
  assert.equal(result.replaced, 2);
  assert.equal(result.scope, 'Gaps!A1:A2');
  assert.equal(ui.scope, 'Specific range');
  assert.equal(ui.options.entireCell, true);
  assert.equal(ui.open, false);
});

test('replaceAll refuses a scope that did not stick and leaves the dialog open', async () => {
  const { sheet, ui } = replacementSheet({ keepScope: false });
  await assert.rejects(sheet.replaceAll('old', 'new'), /requested scope/);
  assert.equal(ui.writes, 0);
  assert.equal(ui.open, true);
});

test('missing results use export counts only for complete literal entire-cell replacements', async () => {
  const { sheet, ui } = replacementSheet({ message: '' });
  const result = await sheet.replaceAll('old', 'new', { range: 'A1:A2', entireCell: true, matchCase: true });
  assert.equal(result.replaced, 2);
  assert.equal(ui.open, false);
  for (const options of [{}, { regex: true }, { formulas: true }, { links: true }]) {
    const f = replacementSheet({ message: '' });
    await assert.rejects(f.sheet.replaceAll('old', 'new', options), /showed no result/);
    assert.equal(f.ui.open, true);
  }
});

test('missing results never report partial replacement, stale exports, or no-op writes as success', async () => {
  for (const config of [{ partial: true }, { unchanged: true }, { cells: { A1: 'other' } }]) {
    const { sheet, ui } = replacementSheet({ message: '', ...config });
    await assert.rejects(sheet.replaceAll('old', 'new', { entireCell: true, matchCase: true }), /showed no result/);
    assert.equal(ui.open, true);
  }
});

test('result inspection reads sentences split across nested elements', () => {
  const element = (text, children = []) => ({ textContent: text, children, offsetParent: {},
    matches: () => false, querySelector: () => null });
  const number = element('2');
  const result = element('Replaced 2 instances of old with new', [number]);
  const dialog = { offsetParent: {}, querySelector: () => null,
    querySelectorAll: selector => selector === '*' ? [result, number] : [] };
  const state = runInNewContext(`(${inspectFindReplace.toString()})('dialog', 'mark', {})`, {
    document: { querySelectorAll: () => [dialog] },
  });
  assert.ok(state.lines.some(line => replacedCount(line) === 2));
});


test('replaceAll preserves an unexpected popup appearing after the write', async () => {
  const { sheet, state, ui } = replacementSheet({ popup: 'Invalid range' });
  await assert.rejects(sheet.replaceAll('old', 'new'), SheetStopError);
  assert.equal(state.dialog, 'Invalid range');
  assert.equal(ui.open, true);
});

test('result parsing does not mistake quoted search text for a result', () => {
  assert.equal(replacedCount('Find Replaced 99 instances'), null);
});


test('a stale editor element without focus cannot receive a write', async () => {
  const { sheet, state } = sheetOf({ cells: { C1: 'original' } });
  state.editorUnfocused = true;
  await assert.rejects(sheet.set('C1', 'changed'), /did not take focus/);
  assert.equal(state.cells.C1, 'original');
  assert.equal(state.edits, 0);
});

test('sheet tab matching uses exact names and rejects duplicate or hidden tabs', () => {
  const tabs = ['Results', 'Results archive', 'Hidden'].map(name => ({
    textContent: name, offsetParent: name === 'Hidden' ? null : {},
    querySelector: () => null, setAttribute: (key, value) => { chosen = name; marked.add(name); }, removeAttribute: () => marked.delete(name),
  }));
  let chosen;
  const marked = new Set();
  const run = name => runInNewContext(`(${tagSheetTab.toString()})(name, 'mark')`, {
    name, document: { querySelectorAll: () => tabs },
  });
  run('Results');
  assert.equal(chosen, 'Results');
  run('Results archive');
  assert.deepEqual([...marked], ['Results archive']);
  assert.throws(() => run('Hidden'), /found 0/);
  tabs.push(tabs[0]);
  assert.throws(() => run('Results'), /found 2/);
});

test('grid readiness requires controls and no visible busy indicator', () => {
  let busy = true;
  const nodes = {
    '.docs-sheet-active-tab': { textContent: 'Results', querySelector: () => null },
    '#t-name-box': { value: 'J3' },
    '#t-formula-bar-input .cell-input': { textContent: 'value' },
  };
  const read = () => runInNewContext(`(${gridState.toString()})()`, {
    URL, location: { href: 'https://docs.google.com/spreadsheets/d/test/edit?gid=0#gid=42' },
    document: { querySelector: selector => nodes[selector], querySelectorAll: () => busy ? [{ offsetParent: {} }] : [] },
  });
  assert.equal(read(), null);
  busy = false;
  assert.equal(read().gid, '42');
  assert.equal(read().name, 'Results');
  delete nodes['#t-formula-bar-input .cell-input'];
  assert.equal(read(), null);
});
