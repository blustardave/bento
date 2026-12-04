# CLAUDE.md

Bento is a desktop spreadsheet / CSV editor (Bento Numbers) and document editor (Bento Words) for Windows and macOS: **Tauri 2** (Rust shell) around a **plain TypeScript** front end (no framework, no UI library) with a **canvas-drawn grid**. The README is the user-facing feature list; this file is for working on the code.

## Commands

```bash
npm install
npm run dev            # front end only, in a browser at http://localhost:1420 (falls back to file inputs/downloads)
npm run tauri dev      # the real desktop app (needs Rust; runs `npm run dev` itself)
npm test               # every tests/*.test.ts (bundled by esbuild, run with Node)
npm test -- formula    # only test files whose name contains "formula"
npm run build          # tsc --noEmit + vite build → dist/
cargo test   --manifest-path src-tauri/Cargo.toml                        # Rust tests (file-access rules, atomic save)
cargo clippy --manifest-path src-tauri/Cargo.toml --all-targets -- -D warnings   # CI runs this; warnings fail
```

Before calling a change done, run `npm test`, `npx tsc --noEmit` and (if Rust changed) clippy + cargo test — this is exactly what `.github/workflows/check.yml` does on Windows and macOS for every PR. Vite's dev server is fixed to port 1420 (`strictPort`), which `tauri.conf.json` expects.

## Release / CI

- `check.yml`: every PR to `main` → npm test, npm run build, clippy, cargo test on Windows + macOS.
- Actions are pinned by commit SHA (Dependabot updates them); the Rust version is pinned in `rust-toolchain.toml`. Workflows default to read-only `permissions`.
- `build.yml`: every push to `main` → waits for approval in the `release` environment (repo Settings → Environments: required reviewer), then the version is set to `0.1.<run_number>` in all three files by `scripts/set-version.mjs` (the `0.1.0` in the config files is a placeholder), both platforms run tests and clippy, Windows NSIS + universal macOS dmg are built, release stays a draft until both succeed, then goes live. The auto-updater (`src/updater.ts`, `tauri-plugin-updater`) reads `latest.json` from the latest GitHub release and needs the `TAURI_SIGNING_PRIVATE_KEY` secret.
- Mac releases are signed with Bento's own self-signed certificate ("Bento Self-Signed (blustardave)", secrets `MAC_SIGNING_CERT` / `MAC_SIGNING_CERT_PASSWORD`, loaded into a keychain in `build.yml` and picked by `APPLE_SIGNING_IDENTITY`), not notarised. The same certificate every release keeps the app's identity stable, so macOS remembers permissions (Desktop access) across updates; ad-hoc signing lost them every update. Local builds stay ad-hoc (`signingIdentity: "-"`). The certificate's private key also lives in `~/.bento-signing/` on the maintainer's Mac; replacing it means one more permission prompt for everyone.
- Work lands on `main` through PRs (merge commits titled `Merge pull request #N: …`). Commit messages are plain-English sentences describing the behaviour change.

## Layout

```
src-tauri/src/main.rs    Tauri commands, window/launch handling, Mac menu, single-instance, updater restart
src-tauri/src/access.rs  Which paths the page may read/write (has Rust unit tests)
src-tauri/src/files.rs   atomic_write (the save path), percent_decode, file_args (has Rust unit tests)
src-tauri/tauri.conf.json, tauri.macos.conf.json, capabilities/default.json
index.html               Static shell: title bar, toolbar slot, cell bar, grid canvas, status bar
public/theme.js          Sets data-theme before paint (separate file so CSP can forbid inline script)
src/main.ts              Entry: fonts, CSS, `new App()`, reveals the window after first paint; `window.bento` = App for devtools
src/app.ts               App controller: files, tabs, sheets, toolbar, menus, dialogs, preferences, keyboard shortcuts
src/grid.ts              Canvas grid: drawing, geometry, selection, editing, clipboard, fill handle, drag-move, freeze, reorder
src/doc.ts               Data model (Doc = one sheet, Book = one file) + all undoable edits
src/fcore.ts             Formula values, tokenizer, parser, coercions, rewriteRefs
src/formula.ts           Formula Engine (evaluation, caching, spills, deep-chain settling) + reference rewriting helpers
src/functions.ts         Bento's own function library (FUNCS registry, def/alias helpers)
src/library.ts           More functions + Formula.js/jStat adapters; exports final FUNCS / FUNCTION_NAMES
src/fassist.ts           Formula autocomplete / argument hints / F4 absolute-ref cycling
src/formulatools.ts      Evaluate Formula dialog, named ranges manager
src/csv.ts, encoding.ts  CSV parse/serialize, delimiter/line-ending/header sniffing; encoding detect/encode
src/bento.ts             .bento file format (gzip JSON, v1 single sheet / v2 multi-sheet / v3 page)
src/pagemodel.ts         Bento Pages: the page schema (ProseMirror), PageModel, reading pages from files
src/pages.ts             Bento Pages: the editor (one EditorView, swapped between pages), its toolbar, shortcuts, zoom and outline
src/pagefind.ts          Bento Pages: find & replace (a plugin that decorates matches, and the panel)
src/sanitize.ts          Validates everything read from a .bento before it can reach the page
src/autosave.ts          AutoSave for .bento files + crash-recovery copies for everything else
src/native.ts            All Tauri IPC calls, with browser fallbacks (`isTauri`)
src/format.ts            Style model, number/date formats, palette colours per theme
src/formatbar.ts, toolbar.ts, icons.ts, ui.ts   Toolbar, Material Symbols icons, menus/modals/toasts/popovers
src/objects.ts, chart.ts Floating charts/images/shapes (DOM over the canvas); SVG chart rendering
src/fill.ts, filter.ts, find.ts   Fill-handle series, column filter popover, find & replace
src/platform.ts, wheelzoom.ts, accent.ts, updater.ts, util.ts
src/styles.css           All styling; themes via [data-theme="light|dusk|dark"] CSS variables
tests/*.test.ts          Standalone test scripts (see Tests)
```

## Architecture notes

### Data model (`doc.ts`)
- **`Book`** = one open file (name, path, `source`, `sheets[]`, `current`, defined `names`). **`Doc`** = one sheet; `doc.name/path/source` are proxies to its book.
- `App.docs` holds **one Doc per title-bar tab** — the *currently shown sheet* of each book. Switching sheet tabs replaces that entry (`showSheet`). Don't assume `docs` lists every sheet.
- Cells are `rows: string[][]` of **raw text**; a formula is text starting with `=` (checked everywhere as `charCodeAt(0) === 61`). Values are computed by the engine on demand.
- **Row identity matters.** Per-row formatting (`rowStyles`), measured/manual heights and hidden rows live in `WeakMap`s/`Set`s keyed by the row *array object*, so they travel with the row through sort/insert/delete. Never replace a row array with a copy (e.g. `rows[r] = [...rows[r]]`) or it silently loses its formatting; mutate in place or move the array.
- Styles are interned: `doc.styles[id]`, id 0 = no style. Use `doc.intern(style)` / `doc.format(cells, patch)`.
- `gridRows/gridCols` is the sheet's size (default 1000×26) independent of data; `keepRows/keepCols` decide what empty trailing rows/cols are still written on save.
- **Two coordinate systems.** `Sel` and the grid use *display* rows (after filters/hidden rows); the data uses *data* rows. Convert with `doc.dataRow(d)` / `doc.displayRow(r)`. `doc.view` (Int32Array, display→data) is `null` when nothing is filtered or hidden; rebuild with `refreshView()`. Display rows past `view.length` are the spare empty rows below the data (`displayRows()` includes them), so paste/fill/move must not stop at `view.length`. Columns are not remapped (hidden columns are width 0).
- **Undo:** there is **one undo history per file** (`Book`), not per sheet: edits on one sheet can rewrite formulas on others, so steps must be undone in file order. Every user-visible sheet change goes through `Doc.push(op)` (via `setCells`, `format`, `insertRows`, `setFilter`, `commitObjects`, `commitWidths`, `changeNames`, etc.), which hands a `Step` (with its sheet and selections) to `book.record`. Sheet-level changes are steps on the book: `addSheet`, `deleteSheet`, `moveSheet`, `renameSheet`, `setTabColor`, `setProtected` — never splice `book.sheets` directly. `book.transaction(label, fn)` records everything `fn` does as one step (paste uses it). The UI undoes with `grid.undoStep(redo)`, which shows the step's sheet first (`onShowSheet` hook). `push` automatically snapshots merges, grid size, floating objects and (if changed) defined names before/after. Ops are capped at 300. Per-row data (formatting, heights, hidden) is keyed by the row *arrays*, so a step that adds rows at the end must add back the same arrays on redo and remove them on undo: wrap the change in `this.growth()` (`begin()`/`end()` in run, `shrink()` in undo), as `setCells`, `setRowHeights` and `moveBlock` do. Never mutate `this.rows` in place inside a step that other steps may hold as their `before`. A few things are deliberately *not* undoable and use `doc.markDirty()` instead (freeze panes, CSV save settings); `book.markDirty()` for file-level ones (a recovered copy).
- Things changed live during a drag (column widths, objects, moves) are applied directly and then recorded with a "before" snapshot (`commitWidths(before)`, `commitObjects(before)`, `moveBlock`). Follow that pattern.
- Structural edits (insert/delete/move rows/cols, rename sheet/name) must also rewrite formulas on **this and other sheets**, defined names, merges, chart ranges and object anchors — see `shiftFormulas`, `forOtherFormulas`, `book.rewriteNames`, `shiftObjects`.
- `doc.version` bumps on every change; `book.token` (a history counter + sheet names and versions) is what AutoSave watches. `book.dirty` (and `doc.dirty`, which asks the book) = top of the file's history ≠ the step it was saved at, or a `dirtyOverride` on the book or a sheet.

### Bento Words (`pagemodel.ts`, `pages.ts`)
- Naming: users see **Bento Numbers** (spreadsheets) and **Bento Words** (documents). The code still says sheet/page (`kind: "page"` in files, `pages.ts`, `isPage`), and must keep doing so in the file format.
- A page file is a `Book` with `kind: "page"` and `book.page` (a `PageModel`: the ProseMirror state, plus `version`/`savedVersion` for unsaved changes and AutoSave's `token`). It still has one empty placeholder sheet, so code that expects a `Doc` behind every tab (App.docs, the grid) keeps working; `App.isPage(d)` tells them apart.
- `App.syncMode()` (from `render()`) shows the page editor or the grid, toggles `#app.page-mode` (hides the grid and cell bar) and swaps the page's toolbar buttons into `#toolbar`. The window keydown handler only handles app-wide shortcuts while a page is open; the editor's keymap does the rest. Undo is ProseMirror's own history, per page.
- File format: pages are written with `kind: "page"`, `page.doc` = ProseMirror JSON; sheets are still written as version 2. Everything read goes through `pageFromJSON` (size/depth limits, the schema, attribute validation). Anything that holds a URL or style needs a validator and a case in `tests/pages.test.ts`: links (`link` mark) are http(s)/mailto only (`safeHref`) and open outside Bento (`open_url` in main.rs, which checks the scheme again; never followed by a plain click); pictures (`image` node) are inline data URLs only (`safeImageUrl`, size-capped; pasted web pictures are dropped rather than fetched). No raw HTML.
- Text colour and highlight are marks holding a palette hue name (`PAGE_HUES`), never a CSS colour; the actual colours are per-theme CSS rules in `styles.css` (from `resolveColor`), so pages follow the theme. Checklists are their own nodes (`check_list` / `check_item` with a boolean `checked`), drawn by `CheckItemView`.
- `pageCounts` caches per block node (nodes are immutable), so the word count after a keystroke only recounts the edited block. Toolbar, outline highlight and status updates run once per frame from `PageEditor.apply`; the outline (headings, shown beside the paper when there's room) rebuilds 250 ms after edits stop.
- Page zoom is the `--pz` CSS variable on `#page-view`, with `--pt` a point at that zoom (all page text sizes are in points), saved in `bento.pageZoom`; its button sits after undo/redo in the Words toolbar, which follows Google Docs' order (spelling and comment buttons are placeholders for now). A Words document has no status bar (only the count pill).
- Paragraphs have no gap between them (as in Pages); line spacing is a per-paragraph `spacing` attribute (one of `SPACINGS`, default 1.5), plus `indent` (half-inch steps; Tab outside lists and tables) and `before`/`after` (null = the style's); Enter carries them, and the alignment, to the next line (`splitKeep`).
- Version 5 adds links, pictures (`ImageView` in `pageviews.ts`: a share of the text width, or null for its own size; corner handle resizes), tables (prosemirror-tables' nodes and `tableEditing`, with Bento's own `TableView`: always the text's width, `colwidth` kept as CSS px at 100% and drawn as proportions; dragging a column border moves width between the two columns), `page_break`, and the doc's `hf` attr (header, footer, page numbers, skip first page). `insertBlock` puts any block in at the cursor and leaves a paragraph after it; the `trailing` plugin keeps one at the end.
- Words files are version 5 (version 4 added text styles, page setup, fonts and sizes; 3 and 4 still open). The doc node carries `styles` (Normal text, Title, Heading 1–3: font, size, bold, italic, palette colour, space before/after; edited from the text-style menu, which also has Pages' "Update to match") and `setup` (Letter/A4, orientation, margin preset, pageless); `font` and `size` marks are direct formatting. Fonts are a fixed list (`PAGE_FONTS`, both systems' fonts so files travel) and pasted HTML only keeps Bento's own font/size spans. `look()` turns the styles into CSS variables on the paper.
- The paged view: `paginate()` measures where each line would sit with no breaks (the existing spacers are subtracted back out) and puts a `.page-gap` widget before the first line that runs past a sheet (inside a paragraph to split it between lines; before a list item so its bullet moves with it; a heading moves with the paragraph after it; after a `page_break`, always). A table splits between rows: the carried row gets a `row-gap` node decoration (padding at the top of its cells; table lines are backgrounds, so they skip the gap). Spacer heights are in px at 100% (`gapHeight`: × `--pz`, plus the desk gap × `--gapk`), and a sheet's text must fit 1px inside its text area. `.page-text` is `display: flow-root` so the measuring starts at the text's own top. The sheets are one long paper with `.page-sep` strips of desk drawn over it, and `.page-marks` (headers, footers, numbers) in the margins. It lays the paper out (width, margins) before measuring, since that decides the wrapping. A4 is exact (793.7 × 1122.52 px) so printed pages don't drift.
- Print / PDF (Ctrl+P, File menu): `preparePrint()` re-lays the pages at 100%, then the `print_page` command with the paper size (on a Mac, `mac_print`: the WKWebView print operation with NSPrintInfo set to that paper in points, no margins; elsewhere WebviewWindow::print) or `window.print()` in a browser. The `@media print` stylesheet sets `--pz: 1` and `--gapk: 0`, so the spacers carry each sheet's text to the top of the next printed page exactly as on screen (paper padding = margins, `@page` margin 0); pageless pages flow onto the printer's pages instead. Light colours whatever the theme.

### Formula engine (`fcore.ts` → `formula.ts` → `functions.ts`/`library.ts`)
- One `Engine` per sheet, talking to its Doc through the `Host` interface; other sheets are reached via `host.sheet(name)`.
- No dependency graph: **any change invalidates every sheet's result cache** (`Doc.changed()` → `engine.invalidate()` for all sheets in the book); results are recomputed lazily as cells are drawn. ASTs are cached by formula text.
- Deep reference chains are handled without stack overflow: recursion stops at `DEPTH_LIMIT` (120) by throwing `TooDeep`, and `settled()` works the chain bottom-up. Don't catch-and-swallow `TooDeep` in new code.
- Dynamic arrays spill into empty neighbours; `candidates` is the set of formula cells that *might* return an array (`mayArray`). Spill blocked → `#SPILL!`. Call `engine.noteCell` / `structureChanged` when cells change outside `Doc.put` (Doc already does this).
- Text starting with `=` that can't be a formula (`=== Totals ===`) is treated as plain text and is written back verbatim on CSV save (`unparseable` / `isNotAFormula`).
- Dates are Excel serials (1899-12-30 epoch). Whether a formula result *displays* as a date is inferred (`dateKind`), and via function `date:` flags.
- **Adding a function:** `def("NAME", { min, max, args, desc, cat, fn | lazy, lift?, spills?, date?, volatile? })` in `functions.ts` (core) or `library.ts` (extras / Formula.js adapters). `fn` gets evaluated args (`Any`: values, `RefV` ranges, `ArrV` arrays, `LamV`, `OMIT`); `lazy` gets AST nodes (IF, LET, LAMBDA…). `lift` makes listed args apply element-wise over ranges. Return `ERR.*` (an `FErr`) for errors; use helpers `N/S/B/optN/numbers/num`. `desc`/`args` show up in autocomplete and the Σ browser. Add tests in `tests/formula.test.ts` or `correctness.test.ts`.
- Reference rewriting goes through `rewriteRefs` (token-based; text that doesn't parse as a formula, like "=== see A1 ===", is left untouched): `shiftFormula` (insert/delete), `remapFormula` (move), `offsetFormula` (copy/paste/fill/sort), `moveRefsFormula` (cut/drag-move: references into the moved block follow it; pass `moved` to `setCells`), `renameSheetInFormula`, `renameNameInFormula`.
- `MAX_COLS` (util.ts, 65,536) is the column limit: formulas key cells as `row * MAX_COLS + column`. CSVs wider than that are refused; pastes are trimmed.

### Grid (`grid.ts`)
- One `<canvas>` draws only the visible cells; a transparent `#scroller` with a sized `#spacer` supplies native scrolling (height capped at 15M px, scaled beyond that). Four render passes handle frozen rows/cols.
- Keyboard goes to a hidden `#keysink` textarea; cell editing uses the overlaid `#editor` textarea (formulas get a coloured highlight layer and live result preview).
- The grid talks back to `App` only through `GridHooks` (`onChange`, `onSelection`, `onContextMenu`, …). After a mutation, call `hooks.onChange()`; after selection changes, `select()` / `hooks.onSelection()`.
- Redraws are coalesced with `invalidate()` (one rAF). Theme colours are read from CSS variables in `readColors()` — re-call it after a theme/accent change.
- Clipboard: Bento keeps its own last copy (`lastCopy`) so formulas (relative refs), styles, widths survive internal paste; it's matched by an id in a private clipboard type (`application/x-bento-clip`), falling back to comparing text with line endings normalised.

### Rust side / security model — keep it intact
- The page treats every opened file as **untrusted**. The Rust commands never accept arbitrary paths: `read_file`/`write_file` only work for paths in `Access` (`access.rs`) — granted by the Open/Save dialogs (`pick_open`/`pick_save`), drag-drop, OS launch/"Open with", single-instance hand-off, or the persisted recent list — plus files *directly* inside the app's `recovery/` folder. `remove_file` only works in the recovery folder.
- Any new file-touching command must go through `check()` / `Access` and use the path `check()` returns (the tidied one that was checked), never the path as given. `capabilities/default.json` lists only the core permissions the page uses (no `core:default`): a new Tauri API call needs its permission added there. Add a Rust test in `access.rs` for new rules.
- `write_file` takes raw bytes as the IPC body with the path percent-encoded in an `x-path` header and calls `files::atomic_write`: resolve symlinks to the real file, refuse read-only files, create `.<name>.<random>.bento-tmp` with `create_new` (never follows a planted link), fsync, rename. Text decoding/encoding happens in the page.
- Formulas from an opened file can't freeze the app: arrays are capped at 1M cells (`MAX_ARRAY_CELLS`), text at 32,767 characters, LAMBDA calls per cell (`LAMBDA_BUDGET`, then #NUM!), and regex patterns with nested repetition are refused (`riskyPattern`, #VALUE!). A `.bento` unpacks to at most 400 MB.
- `sanitize.ts` validates every field from a `.bento` (colours must be palette tokens or hex, images must be base64 `data:image/...`, ids/enums whitelisted, numbers clamped). When adding a stored field, add it to `SheetData` in `bento.ts`, clean it in `sheetFromData`/`sanitize.ts`, and add a case to `tests/security.test.ts`. `resolveColor` refuses non-hex strings because they end up in the page.
- Strict CSP in `tauri.conf.json` (no inline scripts, `connect-src` only IPC). Don't add inline `<script>` or remote resources; fonts are bundled via `@fontsource`.
- Bumping the `.bento` format: increment `BENTO_VERSION`, keep reading older versions; files newer than the app are refused with a message.

### Platform specifics
- Windows: frameless window (`decorations: false`) with custom min/max/close buttons in `index.html`. macOS (`tauri.macos.conf.json`): native traffic lights with an overlay title bar (centred by an empty NSToolbar in the compact unified style, `fit_window_buttons`, not by `trafficLightPosition`, which squashed them), a native menu bar (`mac_menu`) so copy/paste/select-all work in text fields; its File/Edit/View/Help items send a `menu` event that `App.menuCommand` carries out (the in-app logo menu is hidden there; Windows keeps it), Cmd+Shift+V sends a native `paste:` action.
- Mac launch trick: the window is shown during setup with alpha 0 and made opaque by `reveal_window` once the page has painted (long explanation above `set_window_alpha` in main.rs). Elsewhere the window starts hidden and `reveal_window` shows it; a 4 s fallback reveals it anyway.
- Quitting (menu, Dock, Cmd+Q) goes through the window close → `confirmQuit()` so unsaved changes are asked about. Mac restarts after update via `open` on the app bundle.
- Shortcuts are written Windows-style in source ("Ctrl+Shift+S"); `platform.keys()` rewrites them for Mac display, `cmdKey(e)` is ⌘ on Mac / Ctrl elsewhere, and `isAltGr(e)` must be respected so AltGr typing never triggers shortcuts.

### Files and saving
- CSV: encoding (UTF-8, UTF-8 BOM, UTF-16 LE/BE with or without BOM, Windows-1252), delimiter, line ending (CRLF, LF or CR) and trailing newline are detected on open and preserved on Ctrl+S. Rows that were short in the file (`doc.shortRows`, set by `doc.csvLoaded()` after loading) are written at their own length instead of padded. Windows-1252 decode/encode is lossless for all 256 bytes; `unencodable()` lists characters the encoding can't hold, and the save/export warning names them. A `.bento` (including a recovery copy) stores this CSV layout in `csv` so a recovered CSV saves back unchanged, and never truncates a sheet (too-big sheets are refused).
- `doc.saveFormulasAs`: a CSV whose own cells start with "=" keeps them as written ("formulas", set by `csvLoaded()`). Otherwise the first save with formulas asks ("Keep formulas" / "Save results") and remembers. Saving results never writes an error in place of the formula text.
- Dialogs use `dialogKeys(box, onEnter, onEscape)` (ui.ts): Enter presses the focused button, Tab stays inside, aria-modal set.
- Every save goes through `book.saveWith(write)`: the book is marked saved only if `book.token` didn't change during the write, so edits made while saving stay unsaved. CSV parsing is chunked (`CsvParser.step`) to keep the UI responsive on million-row files. A header row is guessed (`looksLikeHeader`) and frozen.
- Ctrl+S on a CSV saves the CSV in place, warning (once per kind of loss) if formatting/merges/names/formulas would be lost, with an option to save a `.bento` copy instead. AutoSave never overwrites a CSV.
- AutoSave: `.bento` files on disk save ~2 s after changes stop (≤30 s during bursts; huge books only every 30 s). Anything else dirty gets a recovery copy (`<book.id>.bento` + `.json` meta) in the recovery folder; leftovers at launch are offered back.

## Tests

Tests are plain scripts, not Jest/Vitest: `scripts/test.mjs` bundles each `tests/*.test.ts` with esbuild and runs it under Node (4 GB heap, larger stack). Every file imports its helpers from `tests/assert.ts`:
- `eq(got, want, msg)` is a deep equality that handles Map, Set, NaN and typed arrays, and treats a key holding `undefined` as missing. `ok(cond, msg)` is a truthy check.
- `knownBug("C2", got, want, msg)` records a bug listed in AUDIT.md: it prints `KNOWN …` and doesn't fail the run. Once the bug is fixed the check passes, which *fails* the run, so the fixing change must turn it into `eq(…)`. Rust uses `#[ignore = "known bug D7"]` the same way (`cargo test -- --ignored` runs them).
- `done("NAME")` prints `NAME PASS` (with the number of known bugs) or the failure count and sets the exit code. Call it once, after any async checks.

Files that need a DOM `import "./dom"` first (jsdom). A test with a `// @fake-native` line gets `tests/fakes/native.ts` (files in a Map) in place of `src/native.ts`. Tests mostly drive the model directly (`new Doc(...)`, `new Book(...)`, `doc.load(rows)`, `doc.display(r, c)`); `grid.test.ts` builds the real `Grid` against a stub canvas.

Groups: `core` (CSV, encoding, engine basics, fill, 1M-row parse/sort/serialize), `roundtrip` (open a CSV and save it back, byte for byte; mirrors `App.load`/`saveCsvInPlace`, so keep it in step), `bento` (every `.bento` field, v1 files, refusals), `autosave` (AutoSaver and recovery copies), `grid` (copy/cut/paste/fill/move/clear), `undo` (hand-written undo cases), `undofuzz` (random edits from fixed seeds, all undone and redone; `FUZZ_SEED=12 npm test -- undofuzz` prints one seed's edits and what differs), `formula`, `engine` (deep chains, edit cost), `correctness` (Excel-parity fixes), `data` (data-loss regressions), `ux` (sorting), `pages` (the page format, unsaved changes, crafted page files), `input` (keyboard/wheel/clipboard helpers), `security` (crafted .bento files). Put a regression test in the matching file when fixing a bug.

## Conventions

- TypeScript `strict`, `noUnusedLocals`, `noUnusedParameters`; target ES2021. No linter/formatter config — match the surrounding style: 2-space indent, double quotes, semicolons, long lines are fine, compact one-line helpers are common.
- Comments explain *why* in plain English, often with the bug/user scenario that motivated them ("used to…", "as in Sheets/Excel"). Keep that style and keep existing explanatory comments when editing.
- User-facing text uses British English (colour, minimise, AutoSave) and plain, friendly wording; behaviour is modelled on Google Sheets / Excel and comments often say which.
- Build DOM with `el(tag, attrs, ...children)` from `util.ts`; never put file-derived strings into `innerHTML` (the existing `innerHTML` uses are for static SVG or escaped formula highlighting).
- Use `maxOf`/`minOf`/`pushAll` from `util.ts` instead of `Math.max(...big)` / `push(...big)` — selections and sheets can exceed spread-argument limits.
- Preferences live in `localStorage` under `bento.*` keys (theme, accent, autosave, gridOpacity, enterMoves, …). Recent files live on the Rust side (`recent.json` in the app's local data dir).
- Third-party: `@formulajs/formulajs` and `jstat` power specialist functions (adapted in `library.ts`); Material Symbols icons are Apache-2.0 (see `NOTICE`, `licenses/`).
