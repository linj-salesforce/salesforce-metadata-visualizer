# Salesforce Metadata Visualizer

## Overview

Monorepo providing a VS Code extension for visualizing Salesforce metadata files (flexipages, schema/objects) as interactive diagrams. Plugins are provided by the external `salesforce-metadata-plugins` repo.

## Monorepo Structure

```
packages/
  core-sdk/              # Shared contracts, types, utilities (no framework/vscode deps)
  framework/             # Plugin lifecycle management, visualization engine (platform-agnostic)
  visualizer-vscode-ext/ # VS Code extension (platform adapter)
  visualizer-web-adapter/# Web/HTTP SDK (@salesforce/metadata-visualizer-web; for AppStudio, web hosts)
```

**Dependency direction:** core-sdk <- framework <- vscode-ext / visualizer-web-adapter. Architecture tests enforce no cross-package violations.

**core-sdk ships React UI (vibe-edit).** Beyond contracts/types/utilities, core-sdk now includes the vibe-edit selection UI under `src/sdk/hooks/vibe-edit/ui/` — `.tsx` components plus `.css` (`tsconfig` sets `"jsx": "react"`; `scripts/copy-css.cjs` copies the CSS into `dist/` at build time). Consumers that render these components need `react`/`react-dom`/`@xyflow/react` resolvable and must handle the CSS imports. Those three are declared as **optional peer dependencies** (and dev deps) in `packages/core-sdk/package.json`, so filesystem-only consumers (e.g. the visualization service) install cleanly without them; only UI consumers must provide them.

## Key Interfaces (core-sdk)

- `IVisualizationPlugin` — Plugin contract: `getMetadataPluginInfo()`, `parser`, `canHandle()`, `initialize()`, `dispose()`
- `IMetadataParser<T>` — Parser contract: `parse(content, context)`, `extractMetadataInfo(data)` hook that returns `MetadataFileInfo` (display labels) derived from already-parsed data. When omitted or returning `null`, the file produces no metadata labels. Optional `parseContentWithFile(raw, file)` combines a host payload with the parsed file and returns the data to draw (see File render with a payload)
- `IPlatformContext` — Platform abstraction: `fileSystem`, `logger`, `telemetry`, `reactBuildsBasePath`, optional `pluginSettings`
- `MetadataPluginInfo` — Plugin metadata: `id`, `name`, `author`, `filePatterns`, `priority`
- `PluginConfig` — Config passed to `getAllVisualizers()`: `pluginSettings?: Record<string, unknown>`

## Plugin Lifecycle

1. VS Code extension calls `initializeFramework()` with extension context
2. Reads `salesforce.metadataVisualizer.advanced` settings via `VisualizerConfigStore`
3. Creates `VisualizerPlatformContext` (implements `IPlatformContext`)
4. `PluginManager.loadPlugins()` calls `getAllVisualizers(config?)` from plugins repo
5. Each plugin is validated (metadata, parser, canHandle), initialized, and registered
6. `VSCodeVisualizationEngine` handles file-to-plugin matching and rendering

## Visualization Modes

Two rendering modes controlled by `VisualizationModeResolver` (default: Pro Code):

- **ProCodeVisualizerMode** (active) — Opens metadata as text editor with visualization in a side panel
- **EasyVisualizerMode** (exists but not currently used) — Opens metadata file directly as visualization in a custom editor panel

Mode is read from `salesforce.metadataVisualizer.mode` setting, defaulting to `PRO_CODE`. Factory: `VisualizerModeFactory` in `visualizer-vscode-ext/src/visualization/modes/factory/`.

## Webview Architecture

`WebviewHost` (`visualizer-vscode-ext/src/visualization/webview/`) manages the VS Code webview panel:

- Singleton pattern per visualization
- Template system: `LoadingTemplate`, `ErrorTemplate`, `UnsavedChangesTemplate`, `UnsupportedTemplate`, `HeaderBarTemplate`
- Plugin React UIs loaded via `reactBuildsBasePath` from `IPlatformContext`

### Host-Plugin Communication

Message passing replaces global scope data injection for security and flexibility:

- **Bootstrap**: `vscodeHostApiBootstrap` injects `window.__ExtensionHostPostMessage` (VS Code bridge) before plugin code loads
- **Plugin requests data**: Plugins call `getPluginData()` from `@salesforce/metadata-core-sdk/utils/HostCommunicationUtils`, which sends `REQUEST_PLUGIN_DATA` message
- **Host responds**: `VSCodeVisualizationEngine` receives message, responds with `PLUGIN_DATA_RESPONSE` containing parsed metadata, context, and file ID
- **Error reporting**: Plugins send errors via `sendToHost()` with `PLUGIN_ERROR` message type

**Message types** (`WebviewMessageType` from core-sdk):

- `REQUEST_PLUGIN_DATA` — Plugin requests data from host
- `PLUGIN_DATA_RESPONSE` — Host sends data to plugin (payload: `PluginDataResponse<T>`)
- `PLUGIN_DATA_UPDATE` — Host pushes updated data to a loaded plugin iframe (payload: `PluginDataResponse<T>`). Used by the web SDK's `getUpdatedParsedMetadata` for live updates.
- `PLUGIN_ERROR` — Plugin reports error to host
- `RETRY_VISUALIZATION` — User requests re-visualization after error
- `TELEMETRY_EVENT` — Plugin iframe reports an aggregated usage event (payload: `TelemetryEventPayload`). The host must pass it through `relayTelemetryEvent` (strict validation, rate limit, host-derived `pluginId`); the iframe never sends a plugin id. Only closed-list values and bounded counts are allowed, never prompt text, api names, paths or ids. Emitted by the vibe edit hook via the silent `sendTelemetryToHost` (not exported from the barrel)

`PluginDataResponse<T = unknown>` is generic so plugin code can opt into typing the parsed data: `PluginDataResponse<MyData>`. Default-typed callers continue to work unchanged. On a File render with a payload, `data` is what `parseContentWithFile` returned.

### File render with a payload

A host sends a payload (for example a flow debug path) with a File render. The plugin gets the payload together with the parsed file and decides what to draw. VS Code only for now: the web adapter has no entry point for it.

- **Command**: `sf.metadata.viz.showVisualizerData({ callerId, pluginId, filePath, data })`. With `filePath`, `data` is the payload and `pluginId` must name the plugin that renders the file. Without `filePath`, the call is the payload API and nothing changes. The command is registered but not contributed in `package.json`, so it never shows in the palette.
- **Result**: `{ ok: true, renderId, updateToken }` or `{ ok: false, code }`. Codes are in `visualizer-vscode-ext/src/types/ShowVisualizerData.ts`. `FileRenderFailureCode` lists the four codes that only a call with `filePath` returns. A call with `filePath` never returns `plugin_not_payload_capable`.
- **Refused before any parse.** The command refuses bad arguments, a caller that is not installed, and a plugin that is unknown, disabled or unavailable. An own `__proto__`, `constructor` or `prototype` key, or nesting deeper than 64 levels, gives `unsafe_payload`. A payload over the size limit gives `payload_too_large`.
- **Refused before any render.** `file_not_supported` comes back when the file is missing, when no plugin renders it, or when `pluginId` names a different plugin. A payload-only plugin never renders a file. No panel opens, and an open panel keeps what it shows.
- **No updates.** `sf.metadata.viz.updateVisualizerData` with the token of a File render with a payload returns `update_unsupported`. It checks `renderId` and the token first, so a wrong one still gives `stale_render` or `unauthorized`. The update codes are in `visualizer-vscode-ext/src/types/UpdateVisualizerData.ts`.
- **Plugin hook**: the framework calls `parser.parseContentWithFile?(raw, file)` after `parse` and `validate`, and the panel draws what it returns. Labels and selectable nodes still come from the file data, and `validate` does not run on the returned data. No hook gives `file_payload_unsupported`. A throw or a `null` or `undefined` return gives `file_payload_rejected`. The file draws alone in both cases, with no error panel. A plugin with both `parseContent` and `parseContentWithFile` gets the first on a call without `filePath` and the second on a call with one.
- **Lasts one parse.** Save, an outside change, Retry, an autoload file switch and reopening the panel all render without it. A file event that carries the text the render parses, such as the echo of a write made just before the call, does not redraw. That holds even when the event arrives before the render reads the file.
- **CSP follows what draws.** An applied payload draws under the plugin's `payloadTrustedSources`, like a call without `filePath`. A file drawn alone keeps `trustedSources`.
- **No text editor is opened**; the panel only. A closed panel opens and takes focus, like Show Visualizer. An open panel is shown without moving focus.
- Telemetry (`visualization.filePayload.applied` / `.rejected`) never carries the payload, the file path or the file's label. Logs never carry the payload.

**Utilities** (`HostCommunicationUtils.ts` in core-sdk):

- `sendToHost(message: WebviewMessage): boolean` — Send message to host (tries `__ExtensionHostPostMessage`, falls back to `window.parent.postMessage`)
- `getPluginData(timeoutMs?: number): Promise<PluginDataResponse | null>` — Request plugin data with single-flight guard (max one in-flight request)
- `onDataUpdate(callback): () => void` — Subscribe to `PLUGIN_DATA_UPDATE` messages from the host; returns an unsubscribe function. Messages whose `event.source` is not `window.parent` or `null` (VS Code / native bridges) are dropped — guards against forged updates from sibling iframes, popups, or same-window self-posts

## Error Handling

- **ErrorBuilder** (core-sdk) — Fluent builder for `PluginError` with `.category()`, `.message()`, `.build()`. Categories: USER, SYSTEM, NETWORK, PLUGIN
- **ErrorManager** (framework) — Pure event bus: dispatches `PluginError` to subscribed listeners. Does not store errors. Multi-subscriber.
- **ErrorBoundary** — React error boundary component (moved to plugins repo at `src/shared/components/ErrorBoundary.tsx`)

### ErrorManager API

```typescript
errorManager.reportError(error, invocationId?)         // dispatch to matching listeners
errorManager.onErrorReported(callback, options?)       // subscribe; returns unsubscribe fn
errorManager.dispose()                                 // remove all listeners
```

`onErrorReported` accepts an optional `{ invocationId }` filter. Filtered listeners only fire for `reportError` calls with the same `invocationId`. Unfiltered listeners (no `options`) receive every error.

### Per-invocation error isolation

`VisualizationEngine.visualize(filePath, invocationId?)` accepts an optional `invocationId` and threads it through every internal `reportError` call. This enables platform adapters with concurrent callers (web adapter HTTP requests) to register a filtered listener and capture only their own errors.

- **VS Code** — single-tenant, calls `visualize(filePath)` without an ID, registers an unfiltered listener at startup. Receives every error.
- **Web adapter** — generates `randomUUID()` per `getParsedMetadata()` call, registers a filtered listener, passes the ID into `visualize()`. Concurrent requests are fully isolated; errors never bleed across requests.

The framework owns its `ErrorManager` instance — `framework.dispose()` disposes it. Platform adapters should not call `getErrorManager().dispose()` directly.

## Feature Flag System

Plugins can be disabled via two VS Code settings tiers:

**User-facing toggles** (`enabledPlugins` — uses display names):

```json
"salesforce.metadataVisualizer.enabledPlugins": {
  "Flexipages": false,
  "Data Model": false
}
```

**Advanced settings** (`advanced` — plugin-specific development flags):

```json
"salesforce.metadataVisualizer.advanced": {
  "flexipage.enableDebugLogging": true
}
```

Pattern: `<pluginId>.<flagName>`. Plugin teams use this to expose custom flags for development purposes. These are not for enabling/disabling plugins — use `enabledPlugins` for that. Both tiers merge into `pluginSettings` passed to `getAllVisualizers()`, with `enabledPlugins` taking precedence. All plugins are enabled by default (opt-out pattern).

## Configuration

- `VisualizerConfigStore` reads from `salesforce.metadataVisualizer.*` VS Code settings
- `autoLoadVisualization` — auto-open visualization when switching files
- `advanced` — object with plugin feature flags and other advanced settings

## Plugins Repo

External repo (`salesforce-metadata-plugins`) published as `@salesforce/metadata-plugins` on npm. Exports `getAllVisualizers()` which returns `IVisualizationPlugin[]`. CI workflows install plugins from the npm registry — no cross-repo checkout needed for build/test.

## Web SDK (`visualizer-web-adapter` → `@salesforce/metadata-visualizer-web`)

Web/HTTP SDK for non-VS Code hosts (AppStudio, custom web services). Enables the framework to run in any HTTP environment with a single required interface: `IFileSystem`.

### Core API

The API uses a two-step flow: `visualizeMetadata` produces the static plugin UI shell (no parsing), and the loaded iframe requests parsed data separately via postMessage, served from `getParsedMetadata`. Use `getPlugin(filePath)` to resolve a file to its plugin ID before calling `visualizeMetadata`.

The `WebVisualizationEngine` class exposes these methods:

1. **`getPlugin(metadataFilePath)`** — Returns `PluginInfo | null`
   - Matches a metadata file path against registered plugin file patterns
   - Returns `{ id, name, ... }` on match, `null` otherwise
   - Synchronous, side-effect-free

2. **`visualizeMetadata(pluginId)`** — Returns `{ bundle: HttpAsset | null, error: PluginError | null }`
   - Generates the plugin UI shell as fully self-contained HTML with all assets (JS, CSS, platform styles) inlined
   - **No metadata parsing occurs** — this is UI-only
   - Zero additional HTTP requests needed
   - Embed in an iframe by URL (`<iframe src>`, as Codey Studio does) or inline (`<iframe srcdoc>`; opaque origin only when sandboxed without `allow-same-origin`)
   - The loaded iframe requests its data via postMessage

3. **`getParsedMetadata(metadataFilePath)`** — Returns `VisualizeOutcome` with `{ result, error }`
   - Parses metadata and returns structured data without HTML generation
   - Plugins request this via postMessage
   - Use for data analysis, validation, REST endpoints

4. **`getUpdatedParsedMetadata(metadataFilePath)`** — Returns `{ error, pluginDataUpdateMessage }`
   - Generates update message for posting to existing plugin iframe
   - Use with file watchers for live updates without full page reload
   - Plugins listen via `onDataUpdate` from `HostCommunicationUtils`

5. **`dispose()`** — Releases all resources (idempotent, call on shutdown)

**Plugin listing**:

- `getAllVisualizablePlugins(engine | opts)` — Exported from `src/index.ts`. Neither arg is a compile error (2 overloads).
  - No engine: the caller must make an async call providing `opts` (incl. `fileSystem`), because plugins must be loaded first. With an engine: sync read of its already-loaded plugins. Prefer the engine form whenever an engine exists.
  - `(engine: WebVisualizationEngine): PluginInfo[]` — Sync. Delegates to `engine.getAllVisualizablePlugins()`. No loading. Throws if disposed.
  - `(opts: WebAdapterOptions): Promise<PluginInfo[]>` — Async. Builds a temporary `PluginManager`, runs `loadPlugins()` on every call (no caching, the caller caches), then unregisters every plugin in `finally`. Throws synchronously if `opts.fileSystem` is missing.
  - Failed plugins are not exposed by `PluginManager`, so the list can be silently partial (known limitation, follow-up planned).
  - Lists enabled, loaded plugins only. Disabled, invalid and payload-only plugins are not listed (no `pluginSettings` passed).

### Integration Pattern

```typescript
// Host implements IFileSystem (delegates to existing project service)
const fileSystem = new AppStudioFileSystem(projectDir);
const engine = await createWebVisualizationEngine({ fileSystem });

// Route 1: Generate plugin UI shell (resolve file → plugin → bundle)
app.post('/visualizer/bundle', async (req, res) => {
  const pluginInfo = engine.getPlugin(req.body.filePath);
  if (!pluginInfo) {
    return res.status(415).json({ error: 'No plugin handles this file type' });
  }
  const { bundle, error } = await engine.visualizeMetadata(pluginInfo.id);
  if (error) {
    return res
      .status(error.category === 'Configuration' ? 415 : 500)
      .json({ error: error.message });
  }
  res.type(bundle.contentType).send(bundle.body);
});

// Route 2: Parse metadata only (the loaded iframe calls this via postMessage relay)
app.post('/visualizer/parse', async (req, res) => {
  const outcome = await engine.getParsedMetadata(req.body.filePath);
  if (outcome.error) {
    return res.status(500).json({ error: outcome.error.message });
  }
  res.json({ data: outcome.result.data });
});

// Route 3: Live updates (file watcher integration)
fileWatcher.on('change', async (filePath) => {
  const { pluginDataUpdateMessage } = await engine.getUpdatedParsedMetadata(filePath);
  if (pluginDataUpdateMessage) {
    wss.clients.forEach((client) => client.send(JSON.stringify(pluginDataUpdateMessage)));
  }
});

// Optional: Add compression middleware for Brotli/gzip (60-80% size reduction)
import compression from 'compression';
app.use(compression());
```

### Key Features

- **Self-contained UI shell** — `visualizeMetadata()` returns fully self-contained HTML with all assets inlined; no external requests needed to render the plugin UI
- **HTTP compression ready** — Host can add compression middleware (e.g., Express `compression`) for significant size reduction
- **Asset inlining** — All external references (`<script src>`, `<link href>`, `@dist/`) inlined into HTML
- **Live updates** — `getUpdatedParsedMetadata()` enables push updates to loaded iframes without reload
- **Error-first design** — All methods return structured `PluginError` with category, message, context, stackTrace
- **Concurrent-safe** — All methods handle per-request error isolation internally
- **Interface inversion** — Host implements one interface (`IFileSystem`), gets back `HttpAsset` payloads to serve
- **Zero framework coupling** — Returns plain data structures; host controls HTTP layer

### Bundle Generation Flow

`visualizeMetadata(pluginId)` creates a single HTML file with zero external dependencies. It produces the plugin UI shell only — metadata parsing is a separate step (`getParsedMetadata`) requested by the loaded iframe via postMessage.

1. **Look up plugin** — Resolves `pluginId` against the registered plugins
2. **Read assets** — Loads plugin HTML, JS, CSS, and platform CSS
3. **Inline assets** (`assetInliner.ts`) — Transforms all external references:
   - `<link href="@dist/platform.css">` → `<style>/* platform CSS */</style>`
   - `<script src="./assets/index.js">` → `<script>/* plugin JS */</script>`
   - `<link href="./assets/index.css">` → `<style>/* plugin CSS */</style>`
4. **Inject host bridge** — Adds bootstrap script for host-plugin postMessage communication

**Result:** Single HTML file ready for iframe embedding with zero additional HTTP requests. Once mounted, the iframe requests its parsed data via `REQUEST_PLUGIN_DATA`, which the host serves from `getParsedMetadata`. Host can optionally add HTTP compression middleware (e.g., Express `compression`) for significant size reduction with Brotli.

### Error Handling

All methods use error-first return pattern (no exceptions thrown), with one exception: after `dispose()`, `visualizeMetadata`, `getParsedMetadata` and `getUpdatedParsedMetadata` reject with a `WebVisualizationEngine has been disposed` error (a lifecycle bug in the host, not a failed request). `dispose()` itself is idempotent.

```typescript
const { bundle, error } = await engine.visualizeMetadata(pluginId);
if (error) {
  logger.error('Visualization failed', {
    category: error.category, // Configuration | Runtime | Parsing | etc.
    message: error.message, // Human-readable error
    context: error.context, // Additional error context
    stackTrace: error.stackTrace, // Full stack for debugging
  });
}
```

**Error categories** map to HTTP status codes: `Configuration` → 400/415, `Runtime` → 500, `Parsing` → 422, etc.

## Build & Test

```bash
# Root workspace commands (preferred)
npm run build          # Build all packages (respects dependency order)
npm test               # Run all tests (Jest, multi-project)
npm run lint           # ESLint across all packages
npm run typecheck      # TypeScript type checking across all packages
npm run verify         # Full CI check: lint + typecheck + build + test
npm run dev            # Watch mode for all packages

# Per-package builds
npm run build:core-sdk
npm run build:framework
npm run build:visualizer

# Per-package tests
npm run test:core-sdk
npm run test:framework
npm run test:visualizer

# E2E tests
npm run test:e2e:web       # web-engine Playwright seam (packages/e2e/web-adapter, CI job `web-e2e`)
npm run test:e2e:vscode    # extension in real VS Code, Playwright + Electron (packages/e2e/vscode)

# CI script tests
npm run test:scripts       # node:test unit tests for .github/scripts (PR labeler)
```

### Web-engine E2E (Playwright seam)

`packages/e2e` is a private `@salesforce/metadata-visualizer-e2e` workspace that
exercises the real `WebVisualizationEngine` end to end — the assembled
`visualizeMetadata()` bundle in a real iframe, driven through
the browser postMessage contract via a `node:http` harness (no VS Code, no mock
host). It is **plugin-agnostic**: `schema` is the representative; per-plugin
render correctness lives in the plugins repo's `web-e2e` suite, not here.

Layout: `packages/e2e/web-adapter/` (web-engine suite), `packages/e2e/test-data/`
(shared sfdx fixtures), `packages/e2e/shared/` (cases, selectors and error gate shared by both lanes), `packages/e2e/vscode/` (VS Code lane). READMEs: `packages/e2e/README.md`
(shared, test data) and `packages/e2e/web-adapter/README.md` (numbered list of tests).

- Run: `npm run build:core-sdk && npm run build:framework && npm run build:web` first,
  then `npm run test:e2e:web`.
- Two labels, by path (see `.github/labels.mjs`). `contract:consumer-shapes-changed`: customer-facing contracts and exports (the `src/index.ts` of core-sdk, framework and web-adapter, core-sdk contracts and message types, web-adapter types and engine, and the VS Code `extension.ts` / `registerCommands.ts`, where command ids live). `e2e:tests-changed`: `web-adapter/specs/`, `web-adapter/helpers/` (harness and host page), `vscode/` specs, helpers, setup, unit and the probe `.cjs`, `shared/`, `test-data/`, `labels.mjs` and the labeler's unit tests. Manifests, lint and TS configs, workflows and scripts carry no label. The labeler only labels and posts
  one sticky comment. No review requests. A match never fails the job; transient API errors are retried,
  and a real API error (e.g. 401/422) fails it. It runs on `pull_request_target` from the base branch. Release PRs (`release/*`) are skipped.
  See `.github/labels.mjs`; unit tests via `npm run test:scripts` (needs Node >= 22.5, the root `engines` floor).
  `pr-labeler-workflow.test.mjs` parses `prLabeler.yml` and fails if it ever checks out the PR head, widens the token or runs anything but the labeler.
- No skipped tests: ESLint bans `skip`, `fixme`, `fail`, `only` and an early `return` in a `test()` body in `packages/e2e`.
  For a known product bug, comment the test out with a `TODO(bug)` note. Relative imports need a `.js` extension.
- CI-only: not part of `verify` or git hooks (same as the plugins repo). Run
  `npm run test:e2e:web` locally when touching the engine or bundle.
- Jest ignores `*.e2e.ts`; `build --workspaces` hits a noop build script here.

### VS Code E2E (Playwright + Electron)

`packages/e2e/vscode/` runs the real extension in a real VS Code with the real
`salesforcedx-vscode-core`. Playwright's `_electron` drives VS Code.
`@vscode/test-electron` only downloads it and installs extensions.

- Run: `npm run build:core-sdk && npm run build:framework && npm run build:visualizer`, then `npm run test:e2e:vscode`.
  Local runs open a real window; CI uses `xvfb-run` so none shows. Own config (`vscode/playwright.config.ts`), so it never runs from `npm test`, the web lane, hooks or a bare `playwright test`. Temp profile/extensions dirs, closed on teardown even after a failure. First run downloads VS Code into `packages/e2e/.vscode-test/`.
- Env: `E2E_VSIX=path/to.vsix` tests a packaged VSIX instead of the source. `E2E_VSCODE_VERSION` pins VS Code (default `stable`). `E2E_CORE_VERSION` pins `salesforcedx-vscode-core` (default latest). `E2E_KEEP_SESSION=1` keeps the temp profile.
- One VS Code per worker (`workers: 1`). After each test the `gate` auto fixture closes editors, clears notifications and undoes settings; workspace files a test wrote are restored.
- The extension host is out of Playwright's reach, so `vscode/probe-ext/` (test-only, plain CJS) answers JSON requests over files: snapshot, run any command (also hidden ones), set a setting, edit a file like a user. Use `probe` in specs.
- The webview is two frames deep: `iframe.webview.ready` > `#active-frame`. Use `visualizerFrame(page)`.
- CI: `.github/workflows/vscodeE2E.yml` (job `vscode-e2e`) runs on every PR under `xvfb-run`, so no window shows and nothing else in CI needs a display. Optional input `vsix-artifact` tests a packaged VSIX; PRs (`commit.yml`) and releases both pass the Build Extension VSIX. VS Code and the core extension are cached (key rotates weekly).
- Errors that fail a test (`isWebviewError`): a crash, any error from the webview's origins, and any error with no url (code run in the page). Workbench console noise and VS Code's own webview-shell race (`Found unexpected null`) are ignored.
- `specs/file-payload-render.e2e.ts` covers `showVisualizerData` with a `filePath`. Published plugins have no `parseContentWithFile` yet, so it covers the refusals, `unsaved_changes` and `file_payload_unsupported`, not a drawn payload.
- See the `engine-e2e` skill for the harness/bootstrap contract and how to extend it.

## Conventions

- All source uses ESM-style `.js` extensions in imports (TypeScript)
- Both repos have `"type": "module"` in package.json — all `.js` files are ESM. Use `import`/`export`, NOT `require()`/`module.exports`. Scripts must use ESM imports (e.g., `import { readFileSync } from 'fs'`).
- BSD 3-Clause license header on all source files
- Plugin IDs must match folder names in the plugins repo
- Platform-agnostic code must not import `vscode` or Node `fs` directly

## Release Pipeline

### Branch Model — Trunk-Based

- `main` — single long-lived branch (all development merges here)
- `feature/*` -> `main` (squash merge)
- `release/<package>@<version>` -> `main` (release preparation)
- `hotfix/<package>@<version>` from release tag -> `main` (critical fixes)
- Branch protection on `main`: 1-2 approvals, status checks required

### Tag Naming (monorepo per-package tags)

- `core-sdk@1.2.3`, `viz-core@1.2.3`, `vscode-ext@1.2.3`
- Beta: `core-sdk@1.2.3-beta.1`

### Build/Publish Order (strict)

```
core-sdk -> plugins (external repo) -> viz-core -> vscode-ext
```

### Phased Rollout

- **Phase A:** GitHub Releases only.
- **Phase B:** npm publishing enabled (`NPM_PUBLISHING_ENABLED=true`). VS Code Marketplace + OpenVSX publishing active.
- **Phase C:** CTC integration for marketplace publishing (when required).
- **Phase D (Now):** All `file:` deps removed. All packages reference npm registry versions.

### Release Scripts

- `scripts/prepare-release.js` — Bump version, update downstream dependency references, generate changelog.
- `scripts/detect-changes.js` — Detect which packages changed since last release tag (future improvement)

### Key Workflows

- `prepareRelease.yml` — Creates release branch from `main` with version bump + CHANGELOG
- `releasePackage.yml` — Full pipeline: validate, build, test, tag, GitHub Release (changelog only), publish to VS Code Marketplace + OpenVSX (vscode-ext), npm publish (when enabled), notify downstream
- `publishVSCode.yml` — Reusable workflow to publish VSIX to VS Code Marketplace (called inline by releasePackage or manually via workflow_dispatch)
- `publishOpenVSX.yml` — Reusable workflow to publish VSIX to OpenVSX (called inline by releasePackage or manually via workflow_dispatch)
- `onPluginsRelease.yml` — Receives `repository_dispatch` from plugins, creates PRs (Phase A — active)
- `generateChangelog.yml`, `tagAndRelease.yml` — Reusable sub-workflows

### Cross-Repo Coordination

- When `core-sdk` is released, `releasePackage.yml` can send `repository_dispatch` to plugins repo to auto-create a PR updating peerDependency version (currently disabled)
- When plugins is released, `onPluginsRelease.yml` receives dispatch and creates PRs for viz-core (if major) and vscode-ext (always) (currently disabled)
- All packages are on npm — coordination updates version ranges in package.json, not file paths
- Uses `IDEE_GH_TOKEN` for `repository_dispatch` (already has `repo` scope)
