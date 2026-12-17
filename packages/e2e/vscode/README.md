# VS Code lane

The visualizer extension in a real VS Code, with the real `salesforcedx-vscode-core`.
Playwright's `_electron` drives the window. `@vscode/test-electron` only downloads
VS Code and installs extensions.

## Run

```
npm run build:core-sdk && npm run build:framework && npm run build:visualizer
npm run test:e2e:vscode
```

## Unit tests

`npm run test:unit:vscode` tests the helpers (cache keys, CLI lookup, binary lookup). No VS Code,
no display, no network. CI runs them in the web e2e workflow (`webE2E.yml`).

## CI vs local

|           | Display                                | Started by                                          |
| --------- | -------------------------------------- | --------------------------------------------------- |
| **CI**    | Virtual (`xvfb-run`). No window shows. | The `vscode-e2e` job. Nothing else needs a display. |
| **Local** | A real VS Code window opens.           | Only `npm run test:e2e:vscode`, by name.            |

The lane has its own config (`vscode/playwright.config.ts`). The web lane's config does not
list it. So `npm test`, the web lane, git hooks and a bare `playwright test` never open VS Code.
Local macOS runs may bring the window to the front while a spec runs. On Linux without a display, use
`xvfb-run -a npm run test:e2e:vscode`.

No junk is left behind. Each run uses a temp user-data dir, a temp extensions dir (a copy
of the cache) and a temp copy of the fixture workspace. VS Code is closed on teardown,
also after a failure, and a last-resort exit hook kills it if the worker dies. Only the VS Code
download and the core extension are cached, in `packages/e2e/.vscode-test/` (git-ignored).
The extensions cache is keyed on the VS Code build (version, commit, platform, arch), so a new
VS Code gets a fresh core install. An unpinned core stays cached until the host changes or you
delete the cache; the setup log prints the core version in use. Pin it with `E2E_CORE_VERSION`
for a fixed combination. Old `extensions-*` dirs from earlier host builds are safe to delete
(`rm -rf packages/e2e/.vscode-test/extensions-*`).
`E2E_KEEP_SESSION=1` keeps the temp dirs for debugging.

| Env                     | Effect                                                                   |
| ----------------------- | ------------------------------------------------------------------------ |
| `E2E_VSIX=/path/x.vsix` | Install and test a packaged VSIX. Default: load the source build.        |
| `E2E_VSCODE_VERSION`    | Pin VS Code (`1.141.1`, `insiders`). Default `stable`.                   |
| `E2E_CORE_VERSION`      | Pin `salesforcedx-vscode-core` (`65.1.0`). Default latest.               |
| `E2E_KEEP_SESSION=1`    | Keep the temp profile and workspace copy (path is under the OS tmp dir). |

## How it works

```
vscode/
├── setup/provision.setup.ts   # project "vscode-setup": download VS Code, install core (+ VSIX)
├── helpers/
│   ├── provision.ts           # download + install
│   ├── binary.ts              # find the Electron binary in a download (macOS stable, Insiders)
│   ├── cache.ts               # cache key and core-version checks
│   ├── cli.ts                 # run the `code` CLI without a shell (Windows: Code.exe + cli.js)
│   ├── launch.ts              # _electron.launch, throwaway profile, baseline settings
│   ├── probe.ts               # test side of the probe extension
│   ├── workbench.ts           # user actions: title button, palette, context menus, frames
│   ├── webview-errors.ts      # which raw errors the gate keeps (webview only, minus shell noise)
│   ├── diagnostics.ts         # trace + pre-reset window shot, attached on any failure
│   ├── vscode-test.ts         # the specs' `test`: session, page, probe, workspace, gate
│   └── __tests__/             # project "vscode-helpers": harness tests in plain Node, no VS Code
├── probe-ext/                 # test-only extension (plain CJS), answers JSON requests over files
└── specs/                     # *.e2e.ts
```

- **One VS Code per worker.** `workers: 1`. After each test the auto `gate` fixture closes
  all editors, clears notifications, and undoes settings set through `probe.setConfig`.
  Files written with `workspace.write` are restored, and files it created are removed. Writes outside the workspace copy throw. A failed test makes Playwright start a
  fresh worker, so a broken state never leaks.
- **Failure evidence.** Tracing runs from the test body to the gate's last check. A failure in either
  attaches `trace` and `window` (a shot taken before the reset). See `helpers/diagnostics.ts`.
- **The webview is two frames deep.** `iframe.webview.ready` > `#active-frame`. Use `visualizerFrame(page)`.
- **The extension host is out of reach of the DOM.** The probe extension answers
  `snapshot`, `execute` (any command, also hidden ones, `uri()` args become `vscode.Uri`),
  `config`, `edit` (a user edit in the editor, optionally saved) and `reset`.
  `reset` also makes the extension forget its last auto-loaded file, so auto-load tests do not leak.
- **Edits.** The view reads the file on disk. An unsaved edit shows a "save your file" notice.
  Saving redraws the view only with `autoLoadVisualization` on. A test that saves gets its file rolled back.
- **The payload API** (`sf.metadata.viz.showVisualizerData` / `updateVisualizerData`) is driven through
  `probe.execute`. The payload-only plugin `flowintent` is switched on in the baseline settings.
- **The File render with a payload** (`showVisualizerData` with a `filePath`) is also driven through `probe.execute`
  (`specs/file-payload-render.e2e.ts`). Hostile payloads go in as JSON (`JSON.parse` keeps an own `__proto__` key).
  Published plugins have no `parseContentWithFile` yet, so it covers the refusals, `unsaved_changes` and `file_payload_unsupported`.
- **Context menus.** macOS draws them natively (not in the DOM). There the lane holds the menu VS Code builds and picks the item by label. Linux and Windows click the DOM menu (`.monaco-menu`).
- **No silent errors.** Same gate as the web lane. What counts: a crash, any error from the webview's
  origins, and any error with no url (code run in the page). The workbench's own console
  noise is ignored (`isWebviewError`), and so is one VS Code webview-shell race
  (`Found unexpected null`, only from the shell's `index.html`: `isVSCodeShellNoise`).
  Both live in `helpers/webview-errors.ts`; `helpers/__tests__/` covers them without a VS Code window.
- Specs loop over `PLUGIN_CASES` from `../shared/plugin-cases.ts`. A plugin added there is covered in both lanes.
