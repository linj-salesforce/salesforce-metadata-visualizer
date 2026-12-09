# @salesforce/metadata-core-sdk

Core SDK with shared contracts and platform abstractions for visualization plugins.

## Overview

This package provides the foundational contracts used by visualization plugins. It contains:

- Plugin contracts (`IVisualizationPlugin`, `IMetadataParser`)
- Platform abstractions (`IPlatformContext`, `IFileSystem`, `ILogger`, `ITelemetry`)
- Shared types (`MetadataPluginInfo`, `ValidationResult`, `PluginContext`, `PluginError`, `PluginConfig`, `VersionInfo`)
- Webview messaging (`WebviewMessageType`, `VALID_MESSAGE_TYPES`)
- Common utilities (`SalesforceXMLParser`, `Logger`)
- Error handling (`ErrorBuilder`, `setupErrorHandlers`, `ErrorBoundary`)
- Design system tokens (colors, spacing, typography) via `@salesforce/metadata-core-sdk/design-system`
- Constants (`PLUGINS_DIR`, `PLUGINS_DIST_DIR`, `REACT_UI_DIR_NAME`)

**Note**: Rendering is handled automatically by the framework package (`@salesforce/metadata-visualizer-core`). The framework auto-detects React builds by checking for `ui/` directory in plugin build outputs.

## Installation

```bash
npm install @salesforce/metadata-core-sdk
```

## Usage

### Plugin Contracts

```typescript
import {
  IVisualizationPlugin,
  MetadataPluginInfo,
  IMetadataParser,
  IPlatformContext,
} from '@salesforce/metadata-core-sdk';
import type { VersionInfo } from '@salesforce/metadata-core-sdk';

export class MyVisualizer implements IVisualizationPlugin<MyData> {
  // 1. Cache metadata for efficiency (return same instance)
  private readonly pluginMetadata: MetadataPluginInfo = {
    id: 'myplugin', // Must match folder name!
    name: 'My Visualizer',
    description: 'Visualizes my metadata type', // optional
    author: 'My Team',
    filePatterns: ['.my-meta.xml'],
    priority: 0, // optional, higher = preferred when multiple plugins match
  };

  // 2. Required: Parser instance
  readonly parser: IMetadataParser<MyData>;

  constructor() {
    this.parser = new MyParser();
  }

  // 3. Required: Return metadata (mandatory hook)
  getMetadataPluginInfo(): MetadataPluginInfo {
    return this.pluginMetadata; // Return cached instance
  }

  // 4. Required: Check if plugin can handle file
  canHandle(filePath: string): boolean {
    return filePath.endsWith('.my-meta.xml');
  }

  // 5. Required: Initialize with platform context
  async initialize(context: IPlatformContext): Promise<void> {
    // Initialize parser, logger, etc.
  }

  // 6. Optional: Cleanup resources
  dispose?(): void {
    // Cleanup
  }
}
```

### Platform Abstractions

Platform abstractions are provided by core-sdk. Plugins receive these at runtime through the `initialize()` method:

```typescript
import type {
  IPlatformContext,
  IFileSystem,
  ILogger,
  ITelemetry,
} from '@salesforce/metadata-core-sdk';

interface IPlatformContext {
  readonly fileSystem: IFileSystem; // Platform-agnostic file operations
  readonly logger: ILogger; // Platform-agnostic logging
  readonly telemetry: ITelemetry; // Telemetry (metrics/events)
  readonly reactBuildsBasePath: string; // Base path for React builds
  readonly pluginSettings?: Record<string, unknown>; // Optional plugin feature flags
}
```

Platforms (like the VS Code extension) implement these interfaces to provide platform-specific functionality.

### Telemetry

The iframe reports anonymous usage to whichever host embeds it by posting `TELEMETRY_EVENT` messages. The iframe is host-agnostic: it never knows which host it runs in, and it never sends a plugin id (the host adds that from its own state). Each host turns the events into analytics with one shared function, `relayTelemetryEvent`, so validation and attribution rules live in tested code instead of being re-implemented per host.

Payload (mirrors `ITelemetry.sendEvent`):

```typescript
interface TelemetryEventPayload {
  schemaVersion: 1;
  name: 'vibeEdit.selectMode' | 'vibeEdit.selection' | 'vibeEdit.promptAbandoned';
  properties: Record<string, string>; // closed lists only
  measurements: Record<string, number>; // bounded integers only
}
```

| Event                      | Properties                                                                             | Measurements                   |
| -------------------------- | -------------------------------------------------------------------------------------- | ------------------------------ |
| `vibeEdit.selectMode`      | `action`: `enter`, `exit`                                                              | none                           |
| `vibeEdit.selection`       | `action`: `add`, `remove`; `elementType`: a closed list of element types, else `other` | `count` (1 to 10000)           |
| `vibeEdit.promptAbandoned` | `hadText`: `true`, `false`                                                             | `attachmentCount` (0 to 10000) |

Counts are aggregated in the iframe and flushed when the page hides (`pagehide`, `visibilitychange` to hidden), when the user leaves select mode, or 20 seconds after the first pending count (a host can replace the iframe before the page-hide flush is accepted). `vibeEdit.promptAbandoned` is reported on `pagehide` or when select mode is left without a submit, never on a tab switch. Sending is fire-and-forget: it never throws, logs or retries.

**Never sent:** prompt text, api names, parent ids, file paths or names, attribute values, source locations, node or selection ids, chat targets, or any other free-form string. The host-side validator rejects anything outside the closed lists, so these cannot be added by accident.

**Plugin authors** have nothing to call. Vibe edit events are emitted by the shared vibe edit UI with no plugin work.

**Host authors** forward a received `TELEMETRY_EVENT` to their own telemetry. `relayTelemetryEvent` rate-limits, strictly validates, merges the host's own properties last (so the iframe can never override them) and returns `'forwarded'`, `'invalid'` or `'rate_limited'`. It never throws and never logs.

```typescript
import {
  relayTelemetryEvent,
  TelemetryRateLimiter,
  WebviewMessageType,
} from '@salesforce/metadata-core-sdk';

const limiter = new TelemetryRateLimiter(); // one per iframe, 300 events per minute

window.addEventListener('message', (event) => {
  if (event.source !== iframe.contentWindow) return;
  if (event.data?.type !== WebviewMessageType.TELEMETRY_EVENT) return;
  relayTelemetryEvent(event.data.payload, {
    sink: myTelemetry, // anything with sendEvent(name, properties, measurements)
    hostProperties: { pluginId: pluginIdYouLoaded }, // derived by the host, never from the iframe
    limiter,
  });
});
```

The VS Code extension host does this in `VSCodeVisualizationEngine`, with the same `ITelemetry` as its other events.

### Design System

Design tokens for building consistent plugin UIs:

```typescript
import {
  colorTokens,
  spacingTokens,
  fontSizeTokens,
} from '@salesforce/metadata-core-sdk/design-system';
import {
  getCSSVariableValue,
  resolveTokens,
  cssVar,
} from '@salesforce/metadata-core-sdk/design-system';
```

#### Theme Catalog

The design system provides a small catalog of authored themes. Each theme is a full `--vscode-*` variable layer that the base sheet (`vscode-design-system.css`) reads for its `--mv-*` token definitions. When no theme is supplied, the base sheet falls back to its inline dark defaults.

- `DESIGN_SYSTEM_THEMES` — Readonly array of available theme names (currently `['light']`).
- `DesignSystemTheme` — Literal type union of valid theme names.
- `isDesignSystemTheme(val: unknown): val is DesignSystemTheme` — Type guard for runtime validation.
- `designSystemCssFileName(theme?: DesignSystemTheme): string` — Resolves a theme to its CSS filename (`undefined` → `'platform.css'`, `'light'` → `'light-design-system.css'`).

```typescript
import {
  DESIGN_SYSTEM_THEMES,
  isDesignSystemTheme,
  designSystemCssFileName,
} from '@salesforce/metadata-core-sdk/design-system';

// Validate user input
if (!isDesignSystemTheme(userTheme)) {
  throw new Error(`Invalid theme: ${userTheme}`);
}

// Resolve to a bundled CSS filename
const cssFile = designSystemCssFileName(userTheme);
```

## API

### Plugin Contracts

- **`IVisualizationPlugin<TData>`** - Main plugin interface (`getMetadataPluginInfo`, `parser`, `canHandle`, `initialize`, `dispose?`)
- **`IMetadataParser<TData>`** - Parser contract (`parse(filePath, versionInfo)`, `validate?(data)`, `getVizDependentFilePaths?(filePath)`, `parseDecoration?(raw, data)` for a host Decoration on a File render)

### Types

- **`MetadataPluginInfo`** - Plugin metadata (id, name, author, filePatterns, description?, priority?, trustedSources?)
- **`PluginContext`** - Context passed to renderers
- **`ValidationResult`** - Validation result with errors and warnings
- **`PluginError`** - Structured error type with category, message, and context
- **`PluginConfig`** - Plugin configuration with settings
- **`VersionInfo`** - Version information resolved by the framework
- **`FileMetadata`** - File metadata structure
- **`Result<T>`** - Result type for operations

### Platform Abstractions

- **`IPlatformContext`** - Core platform context (fileSystem, logger, telemetry, reactBuildsBasePath, pluginSettings?)
- **`IFileSystem`** - Platform-agnostic file operations
- **`ILogger`** - Platform-agnostic logging interface
- **`ITelemetry`** - Platform-agnostic telemetry interface

### Utilities

- **`ErrorBuilder`** - Fluent API for constructing and reporting errors; `send()` posts to extension via postMessage
- **`setupErrorHandlers`** - Global handlers for uncaught errors and unhandled promise rejections (call at app start)
- **`ErrorBoundary`** - React error boundary for catching rendering errors
- **`SalesforceXMLParser`** - Utility class for parsing Salesforce XML files with sensible defaults
- **`Logger`** - Simple console-based logger utility (plugins can also use platform logger from `IPlatformContext`)
- **`inspectObjectGraph`** - Reports unsafe shapes in untrusted data (shared or cyclic references, non-plain prototypes, symbol or accessor keys, `__proto__` / `constructor` / `prototype` keys, nesting past a depth limit). Never throws; issue paths carry no content

### Webview Messaging

- **`WebviewMessageType`** - Message type constants for webview ↔ extension host communication (`PLUGIN_ERROR`, `RETRY_VISUALIZATION`, `COPY_STACK_TRACE`, `OPEN_SETTINGS`, `TELEMETRY_EVENT`)
- **`VALID_MESSAGE_TYPES`** - Set of all valid message types for whitelist validation
- **`WebviewMessageTypeValue`** - Union type of all message type values

### Telemetry API

- **`relayTelemetryEvent(payload, { sink, hostProperties, limiter? })`** - Host-side: validate and forward an iframe `TELEMETRY_EVENT` to an `ITelemetry`-shaped sink
- **`TelemetryRateLimiter`** - Sliding-window limiter for `relayTelemetryEvent` (default 300 events per 60 seconds)
- **`parseTelemetryEvent(value)`** - Strict validator used by the relay; returns a validated copy or `null`
- **`TELEMETRY_SCHEMA_VERSION`**, **`TELEMETRY_EVENT_NAMES`**, **`SELECTION_ELEMENT_TYPES`** - The closed lists behind the schema

### Constants

- **`PLUGINS_DIR`** - Directory name for plugins (`'plugins'`)
- **`PLUGINS_DIST_DIR`** - Build output directory name (`'dist'`)
- **`REACT_UI_DIR_NAME`** - React UI directory name (`'ui'`)

## Package Exports

```typescript
// Main exports
import {
  IVisualizationPlugin,
  IMetadataParser,
  MetadataPluginInfo,
  IPlatformContext,
  IFileSystem,
  ILogger,
  SalesforceXMLParser,
  Logger,
  ErrorBuilder,
  ErrorCategory,
  setupErrorHandlers,
  ErrorBoundary,
  WebviewMessageType,
  VALID_MESSAGE_TYPES,
  relayTelemetryEvent,
  TelemetryRateLimiter,
  PLUGINS_DIR,
  PLUGINS_DIST_DIR,
  REACT_UI_DIR_NAME,
} from '@salesforce/metadata-core-sdk';

// Types
import type {
  ValidationResult,
  PluginContext,
  PluginError,
  PluginConfig,
  VersionInfo,
  WebviewMessageTypeValue,
} from '@salesforce/metadata-core-sdk';

// Design system tokens and utilities (separate export)
import {
  colorTokens,
  spacingTokens,
  fontSizeTokens,
  getCSSVariableValue,
  resolveTokens,
  cssVar,
} from '@salesforce/metadata-core-sdk/design-system';

// Test helpers (separate export)
import {} from /* test utilities */ '@salesforce/metadata-core-sdk/test-helpers';
```

## License

BSD-3-Clause

## Support

For issues or questions, please file an issue at:
https://github.com/forcedotcom/salesforce-metadata-visualizer-support/issues
