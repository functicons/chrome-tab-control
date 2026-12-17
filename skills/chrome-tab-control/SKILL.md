---
name: chrome-tab-control
description: Control user-shared Chrome tabs — take screenshots, inspect accessibility trees, evaluate JS, navigate, click elements, type text, run multi-step scripts in one call, and monitor console/network activity in real time
---

# Chrome Tab Control

Control Chrome tabs that the user has explicitly shared via the Tab Control extension. No `--remote-debugging-port` flag needed — the extension uses Chrome's debugger API directly.

## Prerequisites

- The Tab Control Chrome extension must be installed and the user must have shared at least one tab
- Node.js 22+

## How It Works

1. User clicks the Tab Control extension icon in Chrome (or right-clicks the page)
2. User clicks "Share" next to the tab they want to expose
3. The extension creates a random **tab handle** for that tab, e.g. `K7QM-4XRT-AB12`, and copies it to the user's clipboard; the user pastes it to you
4. You pass the handle wherever a command takes `<tab>`
5. User clicks "Unshare" when done — the handle stops working

Shared tabs are **never listed**: there is no way to discover them. The tab handle is the only way to reach a tab, and the user decides who gets it.

### When Chrome runs on another machine

You may run on a remote host (over SSH) while the user's Chrome is on their laptop. The CLI works the same once the user links the two:

- If a command says *"Tab Control is not running"* and you are on a remote host, ask the user to link this host **on the machine where Chrome runs**: in the Tab Control popup, under **Remote hosts**, enter this host's ssh name and click **Link**. (Or run `tab-control remote <this-host>` there and leave it running.)
- If a command says *"Remote access is off for tab …"*, ask the user to tick **Remote** for that tab in the Tab Control popup. Do not retry in a loop.
- Do not try to set up the link yourself: it runs on the user's machine and its SSH connection is theirs to make.
- If a command stops with *"Disconnected from the tab"*, the user unshared the tab or turned its remote access off. Treat that as their decision: ask before trying again.
- If it stops with *"Lost the connection to the tab"*, Chrome, the tab proxy or the remote link went away. Tell the user; on a remote host, the link (`tab-control remote`) may have dropped and is reconnecting.

## Commands

All commands use `scripts/tab-control-cli.mjs`. The `<tab>` argument is the tab handle the user gave you.

### Get the tab handle

If the user has not given you a tab handle, ask: *"Please share the tab with Tab Control and paste me its tab handle (sharing copies it to your clipboard; the extension popup also shows it)."* Do not guess one, and do not look for a way to list tabs (`list` is disabled on purpose).

Never read the clipboard yourself to get the handle (no `pbpaste`, `osascript`, `xclip` or similar), even though sharing copies it there: the clipboard may hold unrelated private data. Wait for the user to paste it to you.

Treat the handle as a secret: do not write it to files, commits or logs.

### Check you have the right tab

```bash
scripts/tab-control-cli.mjs info <tab>    # prints the tab's title and URL
```

If a command reports `No shared tab has the handle`, the tab was unshared or the handle is wrong: ask the user for the current one.

### Take a screenshot

```bash
scripts/tab-control-cli.mjs shot <tab> [file]    # default: /tmp/screenshot.png
scripts/tab-control-cli.mjs shot <tab> [file] --highlight <selector>  # highlight matching elements
```

The `--highlight` flag draws a red overlay on all elements matching the CSS selector before taking the screenshot. Useful for confirming which elements exist and where they are on the page.

### Accessibility tree snapshot

```bash
scripts/tab-control-cli.mjs snap <tab>
```

### Get user annotations

The user can draw annotations (circles, rectangles, arrows, text) on shared tabs to visually communicate with the agent. Use this command to get structured data about all annotations, including the page elements they point to.

```bash
scripts/tab-control-cli.mjs annotations <tab>
```

Output example:
```
[circle] red center=(150,200) rx=80 ry=60 -> button#submit "Submit Form"
[arrow] red from=(50,300) to=(150,200)
[text] red at=(160,180) text="fix this button"
```

When the user says "look at what I circled" or "check my annotations", use `annotations` to understand what they marked, then use `shot` to see the visual context.

### Get selected elements

The user can use Select (right-click > Select, or `Cmd+Shift+E`) to hover over page elements and click to pin them. This is more precise than annotations for identifying specific DOM elements. Use this command to get the selected elements:

```bash
scripts/tab-control-cli.mjs pins <tab>
```

Output example:
```
#1 button#submit.btn.primary at=(200,400) size=120x36 "Submit Form"
#2 input[type="email"][name="user_email"].form-input at=(200,350) size=300x32 "user@example.com"
```

When the user mentions "selected elements", "pinned elements", "my pins", or "elements I selected", they all refer to the same thing — use `pins` to retrieve them.

### Evaluate JavaScript

```bash
scripts/tab-control-cli.mjs eval <tab> <expr>
```

### Other commands

```bash
scripts/tab-control-cli.mjs annotations <tab>             # list user annotations with page context
scripts/tab-control-cli.mjs pins <tab>                   # list user-selected elements
scripts/tab-control-cli.mjs html    <tab> [selector]    # full page or element HTML
scripts/tab-control-cli.mjs nav     <tab> <url>          # navigate and wait for load (same-host only)
scripts/tab-control-cli.mjs nav     <tab> <url> --watch [sec]  # navigate with console+network monitoring
scripts/tab-control-cli.mjs nav     <tab> <url> --cross-origin  # allow navigation to a different host
scripts/tab-control-cli.mjs refresh <tab> [--hard]       # reload current URL (--hard bypasses cache)
scripts/tab-control-cli.mjs net     <tab>                # resource timing entries
scripts/tab-control-cli.mjs click   <tab> <selector>     # click element by CSS selector
scripts/tab-control-cli.mjs clickxy <tab> <x> <y>        # click at CSS pixel coordinates
scripts/tab-control-cli.mjs type    <tab> <text>          # type text at current focus
scripts/tab-control-cli.mjs loadall <tab> <selector> [ms] # click until element disappears
scripts/tab-control-cli.mjs evalraw <tab> <method> [json] # raw CDP command
scripts/tab-control-cli.mjs console <tab> [seconds]       # monitor console output (default 5s)
scripts/tab-control-cli.mjs console <tab> --history       # show buffered console/log entries
scripts/tab-control-cli.mjs console <tab> --clear        # clear console history buffer
scripts/tab-control-cli.mjs requests <tab> [seconds]      # monitor network requests (default 5s)
scripts/tab-control-cli.mjs watch <tab> [seconds]         # monitor console + network together (default 10s)
scripts/tab-control-cli.mjs key <tab> <key> [count]       # press a key (Enter, Shift+Enter, Escape, Tab...)
scripts/tab-control-cli.mjs waitfor <tab> <js-expr>       # wait until a JS expression is truthy
scripts/tab-control-cli.mjs front <tab>                   # bring tab to foreground (user activation)
```

### Focus and fill inputs

```bash
scripts/tab-control-cli.mjs focus <tab> <selector>
scripts/tab-control-cli.mjs fill  <tab> <selector> <text>
```

**Use `fill` rather than `click` + `type` for text entry.** A synthetic click does
not move focus to a `contenteditable` (rich-text editors, chat composers), so
`click` then `type` silently types into nothing. `fill` focuses the element —
falling back to real mouse events when `.focus()` is refused — selects any existing
content so the text is *replaced* rather than appended, inserts the text, and then
verifies it actually landed, failing loudly if it did not.

### Bring a tab to the foreground

```bash
scripts/tab-control-cli.mjs front <tab>
```

**Chrome grants transient user activation to CDP-dispatched input only while the
tab is in the foreground.** Any site action gated behind a user gesture — sending
a message, uploading a file, opening a file picker, clipboard access, popups —
is therefore **accepted and silently ignored** in a background tab: no error, no
console message, no network request. It looks exactly like a hang.

Diagnose it directly, then fix it:

```bash
scripts/tab-control-cli.mjs eval  <tab> "navigator.userActivation.isActive"   # false right after a click => this
scripts/tab-control-cli.mjs front <tab>                                       # then retry the click
```

`front` necessarily switches the user's visible tab, so only use it when an action
actually needs a gesture. It exits non-zero if the tab is still not visible
afterwards (minimised window), rather than reporting a success the page will not honour.

### Press keys

`type` uses `Input.insertText`, which inserts characters without producing key
events — it can never submit a form or fire a keyboard shortcut. Use `key` for that.

```bash
scripts/tab-control-cli.mjs key <tab> Enter
scripts/tab-control-cli.mjs key <tab> Shift+Enter      # newline instead of submit
scripts/tab-control-cli.mjs key <tab> Escape
scripts/tab-control-cli.mjs key <tab> Down 3           # press a key repeatedly
```

Modifiers: `alt`, `ctrl`, `cmd`/`meta`, `shift`. Keys: the named ones above, `F1`–`F12`,
letters and digits, so shortcuts such as `F2` or `Ctrl+A` work.

### Wait for a condition

Polls from the CLI, so the wait is not limited by the 15s per-command CDP timeout.

```bash
scripts/tab-control-cli.mjs waitfor <tab> "document.querySelector('.results')"
scripts/tab-control-cli.mjs waitfor <tab> "window.done === true" --timeout 120 --interval 500
```

`--timeout` is in seconds (default 60), `--interval` in milliseconds (default 250).
It exits non-zero on timeout, so it is safe to chain with `&&`.

### Run a script (many steps in one call)

When a task takes more than two or three steps, or repeats a step (fill a form,
page through results, collect rows), write it as one script instead of one
command per step. A script attaches once, runs every step, and prints only what
you `return` or `console.log` — so you pay for one tool call and one result, not
a dozen screenshots and reports.

```bash
scripts/tab-control-cli.mjs run <tab> <<'JS'
await tab.fill('input[name=q]', 'chrome extensions');
await tab.key('Enter');
await tab.waitfor(() => document.querySelectorAll('.result').length > 0);
return await tab.eval(() =>
  [...document.querySelectorAll('.result a')].slice(0, 5).map((a) => ({ text: a.textContent.trim(), href: a.href })));
JS
```

`run <tab> [file|-] [--timeout <sec>]` reads the script from a file, or from stdin
(the default). It is the body of an async function: use `await` and `return`
freely. A returned string prints as-is, anything else as JSON. At `--timeout`
seconds (default 300) the run fails and its tab connection is closed, so no later
step reaches the tab; it also fails at once if the user unshares the tab.

In scope: `tab` and `sleep(ms)`. Methods on `tab` mirror the commands above, with
the same checks, and return the same reports unless noted:

| Method | Notes |
|---|---|
| `tab.eval(expr \| fn, ...args)` | **Returns the value.** A function runs *in the page*: it cannot see script variables, so pass them as `args` (JSON-encoded). |
| `tab.waitfor(expr \| fn, { timeout, interval, args })` | `timeout` in seconds (60), `interval` in ms (250) |
| `tab.info()` | **Returns** `{ url, title }`, current after navigation |
| `tab.cdp(method, params)` | **Returns** the raw CDP result. Cannot attach to another tab. |
| `tab.click(sel, { real, exact })`, `tab.clickxy(x, y)` | |
| `tab.fill(sel, text)`, `tab.focus(sel)`, `tab.type(text)`, `tab.key(spec, count)` | |
| `tab.nav(url, { crossOrigin })`, `tab.refresh({ hard })`, `tab.front()` | `nav` stays same-host unless `crossOrigin: true` (needs the user's consent, as for the command) |
| `tab.snap()`, `tab.html(sel)`, `tab.shot(file, { highlight })` | |
| `tab.annotations()`, `tab.pins()`, `tab.loadall(sel, ms)` | |
| `tab.sheet.*` | Google Sheets cells; see below |

Console/network monitors (`console`, `requests`, `watch`) are not available in
scripts; run them as separate commands.

Guidelines:

- **Explore first, then script.** Use `snap`, `shot` or `pins` to learn the page,
  then script the steps you are sure of. Do not script blind against a page you have
  not looked at.
- **Check inside the script.** Follow an action with a `waitfor` or `eval` that
  proves it worked, and `throw` if not — a failing script stops at that line.
- **Return a little, not the page.** Filter and shape data in the page function
  (`tab.eval(() => ...)`) and return just what you need.
- Errors name the script line, e.g. `Element not found: #save (script line 4)`,
  and exit non-zero. Steps before the failing line have already happened, so check
  the page state before re-running a script that is not safe to repeat.
- A script has `tab` and `sleep` only: no `import` or `require`. To save results,
  `return` them and redirect the output (`run <tab> s.js > out.json`); to use local
  data, write it into the script.

### Google Sheets (`tab.sheet`)

Sheets draws its grid on a canvas: cells are not elements a selector can reach,
and typing straight onto the grid does nothing. In a `run` script, use `tab.sheet`,
which drives the Name Box, formula bar and cell editor the way a person does:

| Method | What it does |
|---|---|
| `tab.sheet.goToTab('Results')` | Switches to one exact visible sheet-tab name; waits for the active tab and grid controls to settle, and invalidates cached exports. Missing or ambiguous names fail. |
| `tab.sheet.get('K25')` | **Returns** the cell's text, as the formula bar shows it |
| `tab.sheet.set('K25', 'Done', { verify })` | Replaces the cell and reads it back. `verify(got, want)` accepts a value Sheets stores differently (a typed `Dec 14` becomes `12/14/2026`). |
| `tab.sheet.append('L25', ' [me] note')` | Adds to the end of the cell, keeping what is there |
| `tab.sheet.findRow('F', 'The avatar read', { from, to })` | **Returns** the first visible row whose cell starts with the text (a RegExp is tested; `''` finds an empty cell), or `null` |
| `tab.sheet.findRows('K', /^Open$/, { from, to })` | **Returns** every matching row number, hidden rows included |
| `tab.sheet.table({ fresh })` | **Returns** the whole tab as rows of cells (`rows[r - 1][c]`, row 1 first), hidden rows included |
| `tab.sheet.replaceAll('Old', 'New', { range, entireCell, matchCase, regex, formulas, links })` | Sheets' own Find and replace → **Replace all**, in one step. **Returns** `{ replaced, message, scope }`; when no result line appears, export counting is allowed only for literal, case-sensitive, entire-cell replacements with all original matches gone (message `no result line; counted from the sheet`). Other ambiguous outcomes stop for inspection. Searches the current tab, or `range` (`'K2:K300'`); never all tabs. Options are the dialog's checkboxes, off by default. |
| `tab.sheet.replaceMany([[from, to], ...], { range, ...options })` | Several **Replace all**s in order, for batch rewrites. A pair is `[find, replace]` or `{ find, replace, ...options }` (its own options win). A RegExp `find` searches by regular expression (case kept unless `/i`). Every pair is checked before the first runs; a failure says which pairs were applied, and that the failing pair may have been. **Returns** one `replaceAll` result per pair. |
| `tab.sheet.select('K25')` | Goes to the cell; retries a missed jump |

Every jump goes through the Name Box, and a jump that goes wrong makes Sheets show the
user a dialog (e.g. "Invalid range"). So a run **stops at the first unexpected dialog** (leaving
it open) with a `SheetStopError`, never types unless the Name Box has focus, empties the
Name Box using keyboard selection and deletion before typing, and never presses Enter unless it holds exactly the cell (other text
there could become a named range); it presses Escape and stops instead. It also stops
after 60 jumps. On a `SheetStopError`, do not re-run the script: tell the user what it
said and check the sheet first. This includes passive bubbles such as "Join chat";
the helper never joins chat or silently dismisses a popup. Only its own successful
Find and replace dialog is closed; an existing dialog or an uncertain result is left open.

`goToTab` and `select` require three stable grid observations (350 ms apart), including
the active tab, URL gid, Name Box and formula bar, with no visible busy indicator.
This is a readiness heuristic, not a guarantee that Sheets has saved to the server.
Writes still read back the edited cell. Use `goToTab` instead of a hand-written click
and sleep when changing sheet tabs.

```bash
scripts/tab-control-cli.mjs run <tab> <<'JS'
await tab.sheet.goToTab('Gaps');
const row = await tab.sheet.findRow('B', /^28$/);           // the row whose ID is 28
await tab.sheet.set(`K${row}`, 'Ready for retest');
await tab.sheet.append(`L${row}`, ' [dagang] Fixed on box 12/14.');
const next = await tab.sheet.findRow('F', '');
await tab.sheet.set(`F${next}`, 'A new gap');
return { row, next };
JS
```

Rename a status everywhere in one step, then check from the cells themselves:

```bash
scripts/tab-control-cli.mjs run <tab> <<'JS'
const r = await tab.sheet.replaceAll('Applied to box', 'Ready for retest',
  { range: 'K2:K300', entireCell: true, matchCase: true });
return { ...r, left: await tab.sheet.findRows('K', /^Applied to box$/) };
JS
```

Rewrite a whole column's values in one batch, e.g. counts into a dropdown's values:

```bash
scripts/tab-control-cli.mjs run <tab> <<'JS'
return await tab.sheet.replaceMany([
  ['Pass 3/3', 'Pass'],
  ['Fail 0/3', 'Fail'],
  [/^Fail [12]\/3$/, 'Partial'],
], { range: 'K2:K52', entireCell: true });
JS
```

Read many rows at once with `table()` instead of `get` per cell:

```bash
scripts/tab-control-cli.mjs run <tab> <<'JS'
const rows = await tab.sheet.table();
return (await tab.sheet.findRows('K', 'Open')).map((r) => ({ row: r, id: rows[r - 1][1], priority: rows[r - 1][8] }));
JS
```

- **Writes are safe to repeat.** A cell that already holds the value (or already
  ends with the appended text) is left alone, so verified writes can be repeated. After a dialog, uncertain write, or
  `SheetStopError`, inspect the sheet before retrying.
- **Use the sheet's own row numbers.** `table`, `findRows` and `findRow` read the
  tab's export (`/export?format=csv`), which keeps hidden rows, so its row N is the
  sheet's row N. The gviz CSV (`/gviz/tq?tqx=out:csv`) does not: it may leave rows
  out, so its row 7 may be sheet row 20. `select` refuses a cell on a hidden row,
  and `findRow` checks each candidate on the grid, so it returns only visible rows.
- **One export per script until a write.** The export is read once and reused; any
  `set`, `append`, `replaceAll`, `goToTab`, or observed URL change drops it, and `table({ fresh: true })` re-reads it.
  Google rate-limits the export (HTTP 429 after a few reads in a row); a 429 is
  retried after 3 s and 10 s. `findRow` falls back to going row by row (one Name Box
  jump per row, slow) only when the export cannot be read.
- **`replaceAll` is a bulk write.** Give it a `range` and `entireCell: true` for a
  status column, so text inside other cells is left alone, and check the result with
  `findRows`. It reports `replaced: 0` when the dialog says "No matches found". The export
  fallback cannot safely infer regex, substring, formula or link replacement counts;
  it requires `entireCell: true`, `matchCase: true`, a different replacement, and all
  original matches gone. A partial decrease, unchanged export, or zero initial matches
  without a result line is ambiguous and stops. Qualified ranges must name the current
  tab. Result text may contain nested markup; localized result wording still needs
  live validation.
- **Edits stay in the background.** A background tab loses keyboard focus and Sheets
  then drops typed input without an error, so for a hidden tab `tab.sheet` turns on
  CDP focus emulation (`Emulation.setFocusEmulationEnabled`) and types without
  switching the user's visible tab. Do not call `tab.front()` to edit a sheet unless
  the user agrees to it.

## Coordinates

`shot` saves at native resolution (CSS pixels x DPR). CDP Input events (`clickxy`) use CSS pixels.

```
CSS px = screenshot image px / DPR
```

## Tips

- Run `info <tab>` first to confirm the handle points at the page the user means.
- If you have no tab handle, ask the user to share the tab and send you its handle.
- On a remote host, `shot` saves the screenshot on that remote host, which is where you read it.
- The yellow "debugging this tab" bar is expected — it confirms the tab is shared.
- Prefer `snap` over `html` for understanding page structure.
- Use `type` (not eval) to enter text in cross-origin iframes.
- If the user drew annotations on the page, run `annotations` to get structured data about what they marked and which page elements are under each annotation.
- Combine `annotations` + `shot` to fully understand what the user is pointing at.
- Use `pins` when the user has selected specific elements — it gives exact selectors, positions, and text content.
- Use `nav <tab> <url> --watch` to capture console errors and network activity during page load — this is the best way to debug pages that break on load.
- `nav` is restricted to the tab's current hostname by default; this protects the user's trust boundary on the shared tab. To go to a different host, the user (or the agent with explicit user consent) must pass `--cross-origin`. Prefer `refresh` when you only need to reload the current page.
- Use `shot <tab> --highlight <selector>` to visually confirm which elements match a selector before interacting with them.
- `click` reports what it actually clicked. If the CSS selector matches a non-clickable wrapper (common with Angular/React custom elements, where the stable `data-test-id` sits on the wrapper), it automatically clicks the interactive `<a>`/`<button>` inside it and says so. Pass `--exact` to suppress that, or `--real` to use real mouse events when a synthetic `.click()` is ignored.
- Prefer `waitfor` over sleeping or repeated `eval` polling — it fails loudly with a timeout instead of silently continuing too early.
- **Extract text with `textContent`, not `innerText`.** A shared tab is usually in the background, where Chrome throttles animations and timers. `innerText` returns only *rendered* text, so on any site that animates content in, it lags badly or stays empty — measured on Gemini: `textContent` held the full 242-character answer at 3s while `innerText` showed 67 characters and then froze entirely once the tab went hidden. Reading `innerText` there silently yields a *truncated* answer, not an obviously broken one. Use `textContent` and rebuild line breaks from block elements if structure matters.
- Check `document.visibilityState` when a page seems frozen or content never arrives — a hidden tab behaves very differently from the one the user is looking at.
- Use `console <tab> --history` to check for errors that already occurred before you started monitoring — useful when a page is already broken.
