// sheets.mjs — Google Sheets helpers for `run` scripts (`tab.sheet`).
//
// Sheets draws its grid on a canvas, so cells are not DOM elements a selector can
// reach. These helpers drive the same three controls a person uses: the Name Box
// (go to a cell), the formula bar (read it) and the in-cell editor (write it).
// Each write is read back, and each write is safe to repeat: a value already in
// place is left alone, so a script that failed halfway can simply be run again.

export const NAME_BOX = '#t-name-box';
export const FORMULA_BAR = '#t-formula-bar-input .cell-input';
export const CELL_EDITOR = '#waffle-rich-text-editor';

// The Name Box sometimes ignores a jump (observed about 1 in 10), so it is retried.
export const SELECT_ATTEMPTS = 4;
export const SETTLE_MS = 350;
// A header row and the rows people fill in rarely exceed this; findRow stops here.
export const FIND_ROW_LIMIT = 300;

const A1_REF = /^[A-Z]{1,3}[1-9][0-9]{0,6}$/;

// A run of jumps that goes wrong (keys landing in the wrong place) shows the user a
// dialog per jump, so one sheet API stops after this many Name Box jumps.
export const MAX_JUMPS = 60;
// The text of an open Sheets dialog (e.g. "Invalid range"), or "".
export const DIALOG_PROBE =
  `[...document.querySelectorAll('[role="dialog"],[role="alertdialog"],.modal-dialog')]` +
  `.filter((d) => d.offsetParent !== null && getComputedStyle(d).visibility !== 'hidden').map((d) => d.textContent.trim().slice(0, 120)).join(' | ')`;
// Only the dialog opened by this operation is exempt while replacing. Other
// dialogs, including passive bubbles, still stop the operation without dismissal.
export const OTHER_DIALOG_PROBE = DIALOG_PROBE.replace('.filter((d) =>',
  '.filter((d) => !d.matches(".waffle-find-replace-dialog") &&');
// Whether keyboard focus is in the Name Box, so typed text cannot land in a cell.
export const NAME_BOX_FOCUSED = `document.activeElement === document.querySelector(${JSON.stringify(NAME_BOX)})`;
const READY_ATTEMPTS = 30;
const READY_SAMPLES = 3;

// Runs in the page. Stable controls are a readiness heuristic, not proof that a
// server save has completed. Include formula text to catch delayed grid updates.
export function gridState() {
  const active = document.querySelector('.docs-sheet-active-tab');
  const box = document.querySelector('#t-name-box');
  const formula = document.querySelector('#t-formula-bar-input .cell-input');
  const busy = [...document.querySelectorAll('[aria-busy="true"]')].some(e => e.offsetParent !== null);
  if (!active || !box || !formula || box.disabled || busy) return null;
  return {
    name: (active.querySelector('.docs-sheet-tab-name')?.textContent ?? active.textContent).trim(),
    gid: new URL(location.href).hash.match(/(?:^#|&)gid=(\d+)/)?.[1]
      ?? new URL(location.href).searchParams.get('gid') ?? '0',
    cell: box.value,
    formula: formula.textContent,
  };
}

export function tagSheetTab(name, mark) {
  const tabs = [...document.querySelectorAll('.docs-sheet-tab')];
  const matches = tabs.filter(e =>
    e.offsetParent !== null && (e.querySelector('.docs-sheet-tab-name')?.textContent ?? e.textContent).trim() === name);
  if (matches.length !== 1) throw new Error(`expected one visible sheet tab named ${JSON.stringify(name)}, found ${matches.length}`);
  for (const tab of tabs) tab.removeAttribute(mark);
  matches[0].setAttribute(mark, 'sheet-tab');
}

/** Sheets answered with a dialog, or the API cannot type safely: stop the script, never retry on another cell. */
export class SheetStopError extends Error {
  constructor(message) {
    super(message);
    this.name = 'SheetStopError';
  }
}

export function parseRef(ref) {
  const text = String(ref ?? '').trim().toUpperCase();
  if (!A1_REF.test(text)) throw new Error(`expected a cell like "K25", got ${JSON.stringify(ref)}`);
  const [, col, row] = text.match(/^([A-Z]+)(\d+)$/);
  return { ref: text, col, row: Number(row) };
}

// The text a write is checked against: Sheets trims it, and a typed "Dec 14" may
// come back as a date, which `verify` can accept.
const sameText = (got, want) => String(got).trim() === String(want).trim();

// --- pure helpers ------------------------------------------------------------

/** "A" -> 0, "K" -> 10, "AA" -> 26. */
export function columnIndex(col) {
  const text = String(col ?? '').trim().toUpperCase();
  if (!/^[A-Z]{1,3}$/.test(text)) throw new Error(`expected a column like "K", got ${JSON.stringify(col)}`);
  return [...text].reduce((n, ch) => n * 26 + (ch.charCodeAt(0) - 64), 0) - 1;
}

/** 0 -> "A", 10 -> "K", 26 -> "AA". */
export function columnName(index) {
  if (!Number.isInteger(index) || index < 0) throw new Error(`expected a column index, got ${index}`);
  let name = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) name = String.fromCharCode(65 + ((n - 1) % 26)) + name;
  return name;
}

/** RFC 4180 CSV: quoted fields may hold commas, newlines and "" for a quote. Returns rows of cells. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  const s = String(text);
  for (let i = 0; i < s.length; i++) {
    const ch = s[i];
    if (quoted) {
      if (ch === '"' && s[i + 1] === '"') { cell += '"'; i++; }
      else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ',') { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && s[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

/** The spreadsheet id and tab (gid) of a Sheets URL; gid defaults to the first tab, 0. */
export function sheetLocation(url) {
  const id = String(url).match(/\/spreadsheets\/d\/([A-Za-z0-9_-]+)/)?.[1];
  if (!id) throw new Error(`not a Google Sheets URL: ${url}`);
  const parsed = new URL(url);
  const gid = parsed.hash.match(/(?:^#|&)gid=(\d+)/)?.[1] ?? parsed.searchParams.get('gid') ?? '0';
  return { id, gid };
}

/** The test findRow applies to a cell: a string is a prefix ("" = empty cell), a RegExp is tested. */
export function cellMatcher(match) {
  if (match instanceof RegExp) {
    // A /g or /y RegExp keeps lastIndex between calls and would skip matches.
    const re = new RegExp(match.source, match.flags.replace(/[gy]/g, ''));
    return (text) => re.test(text);
  }
  const prefix = String(match);
  return (text) => (prefix === '' ? !String(text).trim() : String(text).startsWith(prefix));
}

/** 1-based row numbers in `table` (rows of cells, row 1 first) whose cell in `col` matches. */
export function matchingRows(table, col, match, { from = 2, to = Infinity } = {}) {
  const index = columnIndex(col);
  const test = cellMatcher(match);
  const rows = [];
  for (let row = from; row <= Math.min(to, table.length); row++) {
    if (test(table[row - 1]?.[index] ?? '')) rows.push(row);
  }
  return rows;
}

// --- Find and replace ------------------------------------------------------------

export const FIND_REPLACE_DIALOG = '.waffle-find-replace-dialog';
// Elements of the dialog are tagged with this attribute so clicks and fills can name them.
const MARK = 'data-ctc-sheet';
const marked = (name) => `[${MARK}=${JSON.stringify(name)}]`;
export const FIND_REPLACE_OPTIONS = Object.freeze({
  matchCase: 'Match case',
  entireCell: 'Match entire cell contents',
  regex: 'Search using regular expressions',
  formulas: 'Also search within formulas',
  links: 'Also search within links',
});
// The search scopes the dialog offers; "All sheets" is never chosen by replaceAll.
const THIS_SHEET = 'This sheet';
const SPECIFIC_RANGE = 'Specific range';
const DIALOG_TIMEOUT_S = 10;
const RESULT_TIMEOUT_MS = 20000;
const RESULT_POLL_MS = 250;

/** A range on the current tab ("K2:K300"), named as Sheets names it ("Gaps!K2:K300"), from the dialog's own range text. */
export function qualifyRange(range, dialogRange) {
  const text = String(range ?? '').trim();
  if (!/^(?:[^!]+!)?[A-Z]{1,3}\d*(?::[A-Z]{1,3}\d*)?$/i.test(text)) {
    throw new Error(`expected a range like "K2:K300", got ${JSON.stringify(range)}`);
  }
  if (text.includes('!')) {
    if (text.slice(0, text.lastIndexOf('!')) !== String(dialogRange).slice(0, String(dialogRange).lastIndexOf('!')))
      throw new Error('range must belong to the current tab');
    return text;
  }
  const at = String(dialogRange ?? '');
  if (!at.includes('!')) throw new Error(`cannot tell the current tab's name from ${JSON.stringify(at)}`);
  return `${at.slice(0, at.lastIndexOf('!'))}!${text.toUpperCase()}`;
}

/**
 * The steps of a batch replace, checked before the tab is touched. `pairs` holds
 * `[find, replace]` or `{ find, replace, ...options }` entries, applied in order;
 * `options` (range and the dialog's checkboxes) apply to every pair unless a pair
 * sets its own. A RegExp `find` searches with regular expressions, matching case
 * unless it has the `i` flag.
 */
export function replacementSteps(pairs, options = {}) {
  if (!Array.isArray(pairs) || !pairs.length) throw new Error('replaceMany needs a list of [find, replace] pairs');
  return pairs.map((pair, i) => {
    const where = `replaceMany pair ${i + 1}`;
    const entry = Array.isArray(pair) ? { find: pair[0], replace: pair[1], extra: pair.length > 2 } : pair && typeof pair === 'object' ? { ...pair } : null;
    if (!entry || entry.extra) throw new Error(`${where}: expected [find, replace] or { find, replace }`);
    delete entry.extra;
    const { find, replace, ...own } = entry;
    const step = { ...options, ...own };
    let text = find;
    if (find instanceof RegExp) {
      const odd = find.flags.replace(/[gi]/g, '');
      if (odd) throw new Error(`${where}: Sheets cannot use the RegExp flag(s) ${odd}`);
      text = find.source;
      step.regex = own.regex ?? true;
      step.matchCase = own.matchCase ?? !find.ignoreCase;
    }
    if (typeof text !== 'string' || !text) throw new Error(`${where}: needs text to find`);
    const unknown = Object.keys(step).filter((key) => key !== 'range' && !(key in FIND_REPLACE_OPTIONS));
    if (unknown.length) throw new Error(`${where}: unknown option ${unknown.join(', ')}`);
    return { find: text, replace: String(replace ?? ''), options: step };
  });
}

/**
 * Cells of `table` (rows of cells, row 1 first) that Find and replace would change: in `range`
 * ("A1:J1", "K2:K300", "K:K"; the whole table when omitted), matched as the dialog's options say.
 * Values only, as the export gives them, so formulas and links are not searched.
 */
export function countMatches(table, find, { range, matchCase = false, entireCell = false, regex = false } = {}) {
  const text = String(find ?? '');
  if (!text) return 0;
  const source = regex ? text : text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const re = new RegExp(entireCell ? `^(?:${source})$` : source, matchCase ? '' : 'i');
  let [c0, r0, c1, r1] = [0, 1, Infinity, Infinity];
  if (range) {
    const m = /^(?:[^!]+!)?([A-Z]{1,3})(\d*)(?::([A-Z]{1,3})(\d*))?$/i.exec(String(range).trim());
    if (!m) throw new Error(`expected a range like "K2:K300", got ${JSON.stringify(range)}`);
    c0 = columnIndex(m[1].toUpperCase());
    c1 = m[3] ? columnIndex(m[3].toUpperCase()) : c0;
    r0 = m[2] ? Number(m[2]) : 1;
    r1 = m[4] ? Number(m[4]) : m[3] ? Infinity : m[2] ? r0 : Infinity;
  }
  let count = 0;
  table.forEach((row, i) => {
    if (i + 1 < r0 || i + 1 > r1) return;
    row.forEach((cell, col) => { if (col >= c0 && col <= c1 && re.test(String(cell))) count++; });
  });
  return count;
}

/** The number of cells a "Replace all" changed, from the line Sheets shows; null when the line says neither. */
export function replacedCount(message) {
  const text = String(message ?? '').trim();
  const replaced = /^replaced\s+(\d[\d,]*)/i.exec(text);
  if (replaced) return Number(replaced[1].replaceAll(',', ''));
  return /^no matches found\b/i.test(text) ? 0 : null;
}

// Runs in the page: tags the dialog's controls and reports their state.
export function inspectFindReplace(dialogSelector, mark, optionLabels) {
  const dialog = [...document.querySelectorAll(dialogSelector)].find((d) => d.offsetParent !== null);
  if (!dialog) return null;
  const [find, replace] = dialog.querySelectorAll('input.jfk-textinput');
  find?.setAttribute(mark, 'find');
  replace?.setAttribute(mark, 'replace');
  const rangeInput = dialog.querySelector('input.waffle-range-selection-input');
  rangeInput?.setAttribute(mark, 'range');
  const scope = dialog.querySelector('[role=listbox]');
  scope?.setAttribute(mark, 'scope');
  for (const button of dialog.querySelectorAll('button')) button.setAttribute(mark, `button:${button.textContent.trim()}`);
  const options = {};
  for (const box of dialog.querySelectorAll('[role=checkbox]')) {
    const label = document.getElementById(box.getAttribute('aria-labelledby'))?.textContent.trim()
      ?? box.closest('[class*=labeled-checkbox]')?.textContent.trim() ?? '';
    const name = Object.keys(optionLabels).find((key) => label.startsWith(optionLabels[key]));
    if (!name) continue;
    box.setAttribute(mark, `option:${name}`);
    options[name] = box.getAttribute('aria-checked') === 'true';
  }
  const lines = [...dialog.querySelectorAll('*')]
    .filter((e) => e.offsetParent !== null && e.textContent.trim() &&
      !e.matches('button,input,[role=checkbox],[role=listbox]') &&
      !e.querySelector('button,input,[role=checkbox],[role=listbox]'))
    .map((e) => e.textContent.trim());
  return {
    hasControls: Boolean(find && replace && scope),
    scope: scope?.textContent.trim() ?? '',
    // Holds "<tab name>!<cell>" even while hidden, which names the current tab.
    range: rangeInput?.value ?? '',
    options,
    lines,
  };
}

// Google rate-limits the export (429 after a few requests in a row): wait this long, then try again.
export const EXPORT_RETRY_DELAYS_MS = Object.freeze([3000, 10000]);
const RATE_LIMITED = 429;

// Reads of one export stop here: the stream of a sheet of a few thousand rows ends far sooner.
const EXPORT_MAX_READS = 1000;

// The tab's cells as CSV, loaded with the user's session. The export keeps every
// row, hidden ones included, so its row N is the sheet's row N. A page fetch()
// cannot read it (it redirects to another Google domain, and CORS blocks that),
// so it is loaded the way DevTools loads a resource for the page.
export async function readExportCsv(tab) {
  const { id, gid } = sheetLocation((await tab.info()).url);
  const { frameTree } = await tab.cdp('Page.getFrameTree', {});
  const { resource } = await tab.cdp('Network.loadNetworkResource', {
    frameId: frameTree.frame.id,
    url: `https://docs.google.com/spreadsheets/d/${id}/export?format=csv&gid=${gid}`,
    options: { disableCache: true, includeCredentials: true },
  });
  if (!resource?.success) {
    const error = new Error(`the sheet export failed: ${resource?.httpStatusCode ?? resource?.netErrorName ?? 'no answer'}`);
    error.status = resource?.httpStatusCode;
    throw error;
  }
  const parts = [];
  try {
    for (let reads = 0, eof = false; !eof; reads++) {
      if (reads >= EXPORT_MAX_READS) throw new Error('the sheet export did not end');
      const chunk = await tab.cdp('IO.read', { handle: resource.stream });
      parts.push(chunk.base64Encoded ? Buffer.from(chunk.data, 'base64') : Buffer.from(chunk.data, 'utf8'));
      eof = chunk.eof;
    }
  } finally {
    await tab.cdp('IO.close', { handle: resource.stream });
  }
  // Joined as bytes first: a multi-byte character may be split across two chunks.
  return Buffer.concat(parts).toString('utf8');
}

export function makeSheetApi(tab, sleep, { foreground = false, readCsv = readExportCsv } = {}) {
  const visible = async () => (await tab.eval('document.visibilityState')) === 'visible';
  let focusEmulated = false;

  async function ensureVisible() {
    if (await visible()) return;
    // A background tab loses keyboard focus, and Sheets then drops typed input without
    // an error. Focus emulation keeps the page focused while it stays hidden, so the
    // user's visible tab never changes; the foreground is only taken on request.
    if (foreground) {
      await tab.front();
      return;
    }
    if (!focusEmulated) {
      await tab.cdp('Emulation.setFocusEmulationEnabled', { enabled: true });
      focusEmulated = true;
    }
  }

  async function at() {
    return tab.eval(`(document.querySelector(${JSON.stringify(NAME_BOX)}) || {}).value || ''`);
  }

  let jumps = 0;

  async function stopOnDialog(when, ownedDialog = false) {
    const text = await tab.eval(ownedDialog ? OTHER_DIALOG_PROBE : DIALOG_PROBE);
    if (!text) return;
    throw new SheetStopError(`Sheets showed a dialog ${when} (${text}); stopped so no more appear`);
  }

  async function ready(name) {
    let previous = null;
    let stable = 0;
    for (let i = 0; i < READY_ATTEMPTS; i++) {
      await stopOnDialog('while waiting for the grid');
      const state = await tab.eval(gridState);
      const key = JSON.stringify(state);
      stable = state && (!name || state.name === name) && typeof state.cell === 'string' && state.cell.trim()
        ? (key === previous ? stable + 1 : 1) : 0;
      if (stable >= READY_SAMPLES) return state;
      previous = key;
      await sleep(SETTLE_MS);
    }
    throw new SheetStopError('the sheet grid did not settle; check the active tab before writing');
  }

  async function goToTab(name) {
    if (typeof name !== 'string' || !name.trim()) throw new Error('goToTab needs a sheet tab name');
    await stopOnDialog('before switching tabs');
    await ensureVisible();
    await tab.eval(tagSheetTab, name, MARK);
    forgetTable();
    await tab.click(marked('sheet-tab'), { real: true });
    await ready(name);
    return name;
  }

  async function select(ref, { attempts = SELECT_ATTEMPTS } = {}) {
    const { ref: want } = parseRef(ref);
    await stopOnDialog(`before going to ${want}`);
    await ready();
    let last = '';
    for (let i = 0; i < attempts; i++) {
      if (++jumps > MAX_JUMPS)
        throw new SheetStopError(`more than ${MAX_JUMPS} Name Box jumps in one run; stopped rather than keep jumping`);
      await ensureVisible();
      await stopOnDialog(`before going to ${want}`);
      await tab.key('Escape');
      await tab.click(NAME_BOX);
      await sleep(SETTLE_MS);
      if (!(await tab.eval(NAME_BOX_FOCUSED)))
        throw new SheetStopError(`the Name Box did not take focus to go to ${want}; typed text could land in a cell`);
      // Keyboard deletion updates the application model as well as the DOM value.
      await tab.key('Home');
      await tab.key('Shift+End');
      await tab.key('Backspace');
      if (!(await tab.eval(NAME_BOX_FOCUSED)) || await at() !== '')
        throw new SheetStopError('the Name Box did not clear; stopped before typing');
      await tab.type(want);
      await sleep(SETTLE_MS);
      await stopOnDialog(`before submitting ${want}`);
      // Enter on anything but the cell is no jump: Sheets may make a named range of it or show a dialog.
      const typed = await at();
      if (typed !== want || !(await tab.eval(NAME_BOX_FOCUSED))) {
        await tab.key('Escape');
        throw new SheetStopError(`the Name Box held "${typed}" instead of ${want}; pressed Escape, not Enter`);
      }
      await tab.key('Enter');
      await sleep(SETTLE_MS);
      await stopOnDialog(`going to ${want}`);
      last = await at();
      if (last === want && !(await tab.eval(NAME_BOX_FOCUSED))) {
        const settled = await ready();
        if (settled.cell === want) return want;
      }
    }
    throw new Error(
      `could not go to ${want}: Sheets went to ${last || 'nowhere'}. ` +
      'A hidden row or column moves the selection to the next visible cell.'
    );
  }

  async function read() {
    return tab.eval(`(document.querySelector(${JSON.stringify(FORMULA_BAR)}) || {}).textContent || ''`);
  }

  async function get(ref) {
    await select(ref);
    return read();
  }

  // Open the cell editor on the selected cell, put the caret at the end (append)
  // or select everything (replace), type, and commit.
  async function edit(text, { append }) {
    forgetTable();
    await stopOnDialog('before editing');
    await tab.key('Enter');
    await sleep(SETTLE_MS);
    await stopOnDialog('opening the cell editor');
    await tab.eval((selector, toEnd) => {
      const editor = document.querySelector(selector);
      if (!editor || !(editor === document.activeElement || editor.contains(document.activeElement)))
        throw new Error('the cell editor did not take focus');
      const range = document.createRange();
      range.selectNodeContents(editor);
      if (toEnd) range.collapse(false);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    }, CELL_EDITOR, append);
    await tab.type(text);
    await tab.key('Enter');
    await sleep(SETTLE_MS);
  }

  async function set(ref, value, { verify = sameText } = {}) {
    const want = String(value);
    const before = await get(ref);
    if (verify(before, want)) return `${parseRef(ref).ref} already holds that value`;
    await edit(want, { append: false });
    const after = await get(ref);
    if (!verify(after, want)) {
      throw new Error(`wrote ${parseRef(ref).ref} but it holds ${JSON.stringify(after.slice(0, 80))}`);
    }
    return `Set ${parseRef(ref).ref}`;
  }

  async function append(ref, text) {
    const add = String(text);
    if (!add.trim()) throw new Error('append needs text');
    const before = await get(ref);
    if (before.trimEnd().endsWith(add.trim())) return `${parseRef(ref).ref} already has that text`;
    await edit(add, { append: true });
    const after = await get(ref);
    if (!after.startsWith(before) || !after.trimEnd().endsWith(add.trim())) {
      throw new Error(`appended to ${parseRef(ref).ref} but it holds ${JSON.stringify(after.slice(-80))}`);
    }
    return `Appended to ${parseRef(ref).ref}`;
  }

  // One export serves every lookup until a write changes the sheet.
  let cachedTable = null;
  let cachedLocation = null;
  const forgetTable = () => { cachedTable = null; };

  async function readCsvRetrying() {
    for (let attempt = 0; ; attempt++) {
      try {
        return await readCsv(tab);
      } catch (error) {
        if (error?.status !== RATE_LIMITED || attempt >= EXPORT_RETRY_DELAYS_MS.length) throw error;
        await sleep(EXPORT_RETRY_DELAYS_MS[attempt]);
      }
    }
  }

  /** The whole tab as rows of cells (row 1 first), hidden rows included. Read once, again after a write or with `fresh`. */
  async function table({ fresh = false } = {}) {
    const location = (await tab.info()).url;
    if (location !== cachedLocation) forgetTable();
    cachedLocation = location;
    if (fresh || !cachedTable) cachedTable = parseCsv(await readCsvRetrying());
    return cachedTable;
  }

  // Goes to the cell and checks it on the grid itself: false when the row is
  // hidden (the selection lands elsewhere) or the cell does not match.
  async function visibleMatch(ref, test) {
    try {
      // Two tries: enough to ride out a missed jump, cheap on a hidden row.
      await select(ref, { attempts: 2 });
    } catch (error) {
      if (error instanceof SheetStopError) throw error;
      return false;
    }
    return test(await read());
  }

  async function scanRows(column, test, from, to) {
    for (let row = from; row <= to; row++) {
      if (await visibleMatch(`${column}${row}`, test)) return row;
    }
    return null;
  }

  // The first visible row from `from` whose cell in `col` matches: a string is a
  // prefix ("" finds an empty cell), a RegExp is tested. The candidates come from
  // one export of the tab; each is confirmed on the grid, so a hidden row or an
  // export a moment behind the latest edit never yields a wrong row. Without the
  // export, or when no candidate holds up, it goes row by row (slow: one jump per row).
  async function findRow(col, match, { from = 2, to = FIND_ROW_LIMIT } = {}) {
    const column = String(col).toUpperCase();
    const test = cellMatcher(match);
    let rows;
    try {
      rows = await table();
    } catch {
      return scanRows(column, test, from, to);
    }
    const candidates = matchingRows(rows, column, match, { from, to });
    for (const row of candidates) {
      if (await visibleMatch(`${column}${row}`, test)) return row;
    }
    // Candidates that do not hold up on the grid: the export's rows are not the sheet's.
    if (candidates.length) return scanRows(column, test, from, to);
    // Cells past the export's last row are empty, so only a test an empty cell passes can match there.
    const pastEnd = Math.max(from, rows.length + 1);
    return test('') && pastEnd <= to ? scanRows(column, test, pastEnd, to) : null;
  }

  /** Every row from `from` whose cell in `col` matches, from one export. Not checked on the grid: hidden rows included. */
  async function findRows(col, match, { from = 2, to = Infinity } = {}) {
    return matchingRows(await table(), col, match, { from, to });
  }

  async function inspect() {
    return tab.eval(inspectFindReplace, FIND_REPLACE_DIALOG, MARK, FIND_REPLACE_OPTIONS);
  }

  // Clicks the visible menu item whose text starts with `text` (items end with their shortcut,
  // e.g. "Find and replace" + "Ctrl+H"). A menu must already be open.
  async function chooseMenuItem(text, tag) {
    const found = await tab.eval((label, mark, name) => {
      const item = [...document.querySelectorAll('.goog-menuitem')]
        .find((m) => m.offsetParent !== null && m.textContent.trim().startsWith(label));
      item?.setAttribute(mark, name);
      return Boolean(item);
    }, text, MARK, tag);
    if (!found) {
      await tab.key('Escape');
      throw new Error(`no menu item "${text}"`);
    }
    await tab.click(marked(tag), { real: true });
    await sleep(SETTLE_MS);
  }

  // Always a freshly opened dialog: one left open may still show an earlier result
  // line, and a new result worded the same could not be told from it.
  async function openFindReplace() {
    await ensureVisible();
    await stopOnDialog('before opening Find and replace');
    await ready();
    await tab.key('Escape');
    // Through the Edit menu: Ctrl+H does not reach the grid of a background tab.
    await tab.click('#docs-edit-menu', { real: true });
    await sleep(SETTLE_MS);
    await chooseMenuItem('Find and replace', 'menu:find-replace');
    await tab.waitfor((selector) => [...document.querySelectorAll(selector)].some((d) => d.offsetParent !== null),
      { timeout: DIALOG_TIMEOUT_S, args: [FIND_REPLACE_DIALOG] });
    const state = await inspect();
    if (!state?.hasControls) throw new Error('the Find and replace dialog opened without its usual controls');
    return state;
  }

  async function closeFindReplace() {
    if (!(await inspect())) return;
    await tab.click(marked('button:Done'), { real: true });
    await sleep(SETTLE_MS);
  }

  async function fillChecked(name, text) {
    await tab.fill(marked(name), text);
    const value = await tab.eval((selector) => document.querySelector(selector)?.value, marked(name));
    if (value !== text) throw new Error(`the ${name} box holds ${JSON.stringify(value)}, not ${JSON.stringify(text)}`);
  }

  async function chooseScope(range, state) {
    if (!range) {
      if (state.scope !== THIS_SHEET) {
        await tab.click(marked('scope'), { real: true });
        await chooseMenuItem(THIS_SHEET, 'scope:this');
      }
      return THIS_SHEET;
    }
    const want = qualifyRange(range, state.range);
    if (state.scope !== SPECIFIC_RANGE) {
      await tab.click(marked('scope'), { real: true });
      await chooseMenuItem(SPECIFIC_RANGE, 'scope:range');
      await inspect();
    }
    await fillChecked('range', want);
    await tab.key('Tab'); // commits the range; Enter would press the dialog's default button
    return want;
  }

  // Replaces every match in the current tab (or in `range`, e.g. "K2:K300") using
  // Sheets' own Find and replace, in one step, and returns how many cells changed.
  // Never searches all tabs. Options mirror the dialog's checkboxes and default to off.
  async function replaceAll(find, replace, { range, ...flags } = {}) {
    const findText = String(find ?? '');
    if (!findText) throw new Error('replaceAll needs text to find');
    const unknown = Object.keys(flags).filter((key) => !(key in FIND_REPLACE_OPTIONS));
    if (unknown.length) throw new Error(`unknown replaceAll option ${unknown.join(', ')}`);
    let state = await openFindReplace();
    let completed = false;
    try {
      await fillChecked('find', findText);
      await fillChecked('replace', String(replace ?? ''));
      const scope = await chooseScope(range, state);
      for (const name of Object.keys(FIND_REPLACE_OPTIONS)) {
        const want = Boolean(flags[name]);
        if (state.options[name] !== want) await tab.click(marked(`option:${name}`), { real: true });
      }
      state = await inspect();
      const wrong = Object.keys(FIND_REPLACE_OPTIONS).filter((name) => state.options[name] !== Boolean(flags[name]));
      if (wrong.length) throw new Error(`could not set ${wrong.join(', ')} in Find and replace`);
      if (state.scope !== (range ? SPECIFIC_RANGE : THIS_SHEET) || (range && state.range !== scope))
        throw new SheetStopError('Find and replace did not keep the requested scope');
      const before = new Set(state.lines);
      // The sheet's own count, for when the dialog shows no result line (seen with a range scope).
      const countFound = async () => {
        try { return countMatches(await table({ fresh: true }), findText, { range, ...flags }); } catch { return null; }
      };
      const canCount = flags.entireCell && flags.matchCase && !flags.regex && !flags.formulas && !flags.links
        && String(replace ?? '') !== findText;
      const foundBefore = canCount ? await countFound() : null;
      forgetTable();
      await stopOnDialog('before Replace all', true);
      await tab.click(marked('button:Replace all'), { real: true });
      for (let waited = 0; waited < RESULT_TIMEOUT_MS; waited += RESULT_POLL_MS) {
        await sleep(RESULT_POLL_MS);
        await stopOnDialog('waiting for Replace all', true);
        const message = (await inspect())?.lines.find((line) => !before.has(line) && replacedCount(line) !== null);
        if (message) { completed = true; return { replaced: replacedCount(message), message, scope }; }
      }
      const foundAfter = foundBefore === null ? null : await countFound();
      forgetTable();
      if (foundBefore > 0 && foundAfter === 0) {
        completed = true;
        return { replaced: foundBefore - foundAfter, message: 'no result line; counted from the sheet', scope };
      }
      throw new Error(foundAfter === foundBefore && foundBefore !== null
        ? `Replace all showed no result and the export still shows ${foundBefore} match(es); check the sheet before running it again`
        : 'Replace all showed no result; check the sheet before running it again');
    } finally {
      if (completed) {
        await stopOnDialog('after Replace all', true);
        await closeFindReplace();
      }
    }
  }

  // Several Replace alls in order (see replacementSteps). Every pair is checked before the
  // first runs; a failure stops the batch and names which pairs already ran.
  async function replaceMany(pairs, options = {}) {
    const steps = replacementSteps(pairs, options);
    const results = [];
    for (const [i, step] of steps.entries()) {
      try {
        results.push({ find: step.find, replace: step.replace, ...(await replaceAll(step.find, step.replace, step.options)) });
      } catch (error) {
        error.message += ` (replaceMany stopped at pair ${i + 1} of ${steps.length}; ${i ? `pairs 1-${i} were applied` : 'no earlier pair ran'}; pair ${i + 1} may have been applied, so check the sheet)`;
        error.applied = results;
        throw error;
      }
    }
    return results;
  }

  return Object.freeze({ goToTab, select, get, set, append, findRow, findRows, table, replaceAll, replaceMany });
}
