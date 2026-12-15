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

export function parseRef(ref) {
  const text = String(ref ?? '').trim().toUpperCase();
  if (!A1_REF.test(text)) throw new Error(`expected a cell like "K25", got ${JSON.stringify(ref)}`);
  const [, col, row] = text.match(/^([A-Z]+)(\d+)$/);
  return { ref: text, col, row: Number(row) };
}

// The text a write is checked against: Sheets trims it, and a typed "Dec 14" may
// come back as a date, which `verify` can accept.
const sameText = (got, want) => String(got).trim() === String(want).trim();

export function makeSheetApi(tab, sleep, { foreground = false } = {}) {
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

  async function select(ref, { attempts = SELECT_ATTEMPTS } = {}) {
    const { ref: want } = parseRef(ref);
    let last = '';
    for (let i = 0; i < attempts; i++) {
      await ensureVisible();
      await tab.key('Escape');
      await tab.click(NAME_BOX);
      await tab.eval(`document.querySelector(${JSON.stringify(NAME_BOX)}).select()`);
      await tab.type(want);
      await tab.key('Enter');
      await sleep(SETTLE_MS);
      last = await at();
      if (last === want) return want;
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
    await tab.key('Enter');
    await sleep(SETTLE_MS);
    await tab.eval((selector, toEnd) => {
      const editor = document.querySelector(selector);
      if (!editor) throw new Error('the cell editor did not open');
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
    if (before.includes(add.trim())) return `${parseRef(ref).ref} already has that text`;
    await edit(add, { append: true });
    const after = await get(ref);
    if (!after.startsWith(before) || !after.trimEnd().endsWith(add.trim())) {
      throw new Error(`appended to ${parseRef(ref).ref} but it holds ${JSON.stringify(after.slice(-80))}`);
    }
    return `Appended to ${parseRef(ref).ref}`;
  }

  // The first visible row from `from` whose cell in `col` matches: a string is a
  // prefix ("" finds an empty cell), a RegExp is tested. Hidden rows are skipped,
  // so the number returned is the sheet's own row number (a CSV export of a sheet
  // with hidden rows numbers them differently).
  async function findRow(col, match, { from = 2, to = FIND_ROW_LIMIT } = {}) {
    const column = String(col).toUpperCase();
    const test = match instanceof RegExp
      ? (text) => match.test(text)
      : (text) => (match === '' ? !text.trim() : text.startsWith(match));
    for (let row = from; row <= to; row++) {
      const ref = `${column}${row}`;
      try {
        // Two tries: enough to ride out a missed jump, cheap on a hidden row.
        await select(ref, { attempts: 2 });
      } catch {
        continue; // hidden: the selection lands elsewhere
      }
      if (test(await read())) return row;
    }
    return null;
  }

  return Object.freeze({ select, get, set, append, findRow });
}
