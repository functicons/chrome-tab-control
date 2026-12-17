# Testing lessons

- When adding a `tab.sheet` method, update both the fake-sheet behavior tests in
  `tests/sheets.test.mjs` and the public API exposure assertion in `tests/run.test.mjs`.
  Run `make test` before committing; the Sheets-only suite cannot catch that integration mismatch.
