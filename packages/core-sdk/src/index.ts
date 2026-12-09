/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * Core SDK for Salesforce Metadata Visualization
 *
 * This package provides:
 * - Plugin contracts (visualization only)
 * - Shared types for plugin contracts
 * - Common utilities for plugins (XML parsing, etc.)
 *
 */

// SDK Contracts (minimal, visualization only)
export { IVisualizationPlugin } from './sdk/contracts/core/IVisualizationPlugin.js';
export { IMetadataParser } from './sdk/contracts/core/IMetadataParser.js';

// Types
export type {
  MetadataPluginInfo,
  TrustedSources,
} from './sdk/contracts/types/MetadataPluginInfo.js';
export type { ValidationResult } from './sdk/contracts/types/ValidationResult.js';
export type { PluginContext } from './sdk/contracts/types/PluginContext.js';
export type { PluginError } from './sdk/contracts/types/PluginError.js';
export { ErrorCategory } from './sdk/contracts/types/PluginError.js';
export type { PluginConfig } from './sdk/contracts/types/PluginConfig.js';
export type { MetadataFileInfo } from './sdk/contracts/types/MetadataFileInfo.js';

// Platform Abstractions
export * from './sdk/abstractions/index.js';
export type { IPlatformContext } from './sdk/abstractions/core/IPlatformContext.js';
export type { IFileSystem } from './sdk/abstractions/services/IFileSystem.js';
export type { ILogger } from './sdk/abstractions/services/ILogger.js';

// Utilities
export { SalesforceXMLParser } from './sdk/utils/xmlParser.js';
export { Logger } from './sdk/utils/logger.js';
export { ErrorBuilder } from './sdk/utils/errors/ErrorBuilder.js';
export { setupErrorHandlers } from './sdk/utils/errors/setupHandlers.js';
export { inspectObjectGraph } from './sdk/utils/inspectObjectGraph.js';
export type { ObjectGraphIssue, ObjectGraphIssueCode } from './sdk/utils/inspectObjectGraph.js';

// Webview message contract (single source of truth for postMessage types)
export { WebviewMessageType, VALID_MESSAGE_TYPES } from './sdk/webviewMessageTypes.js';
export type {
  PluginDataResponse,
  PluginDataContext,
  WebviewMessage,
  SpatialContext,
  EditRequest,
  EditHandoffResult,
  SubmitEditResult,
  ChatTarget,
} from './sdk/webviewMessageTypes.js';
export {
  DEFAULT_VIBE_EDIT_CAPABILITY,
  VIBE_EDIT_PROTOCOL_VERSION,
  VibeEditHostMessageType,
} from './sdk/hooks/vibe-edit/kernel/vibeEditTypes.js';
export type {
  VibeEditCapability,
  VibeEditSelectionAnchor,
  VibeEditSelectionSnapshot,
  VibeEditSessionState,
  MvReadyPayload,
  MvSetEditStatePayload,
  MvRestoreSelectionPayload,
  MvGetSelectionSnapshotPayload,
  MvCommandResultPayload,
} from './sdk/hooks/vibe-edit/kernel/vibeEditTypes.js';

// Host communication utilities for plugins (platform-agnostic)
export {
  getPluginData,
  sendToHost,
  onDataUpdate,
  isVsCodeHost,
  submitEditToHost,
} from './sdk/utils/HostCommunicationUtils.js';

// Telemetry: the iframe -> host TELEMETRY_EVENT contract. Host side: validate and
// forward with `relayTelemetryEvent` (strict schema, rate limit, host-owned
// attribution). React-free and Node-safe like the rest of this barrel. The buffer
// instance and the silent sender stay internal on purpose: the shared vibe edit
// hook is the only emitter, so plugins have nothing to call.
export {
  parseTelemetryEvent,
  TELEMETRY_SCHEMA_VERSION,
  TELEMETRY_EVENT_NAMES,
  SELECTION_ELEMENT_TYPES,
} from './sdk/utils/telemetry/telemetryEvents.js';
export type {
  TelemetryEventPayload,
  TelemetryEventName,
} from './sdk/utils/telemetry/telemetryEvents.js';
export { relayTelemetryEvent, TelemetryRateLimiter } from './sdk/utils/telemetry/telemetryRelay.js';
export type {
  TelemetrySink,
  RelayResult,
  RelayTelemetryOptions,
} from './sdk/utils/telemetry/telemetryRelay.js';

// Version Types
export type { VersionInfo } from './sdk/contracts/types/VersionInfo.js';

// Constants
export { PLUGINS_DIST_DIR, PLUGINS_DIR, REACT_UI_DIR_NAME } from './sdk/constants.js';

// Design System
export * from './sdk/design-system/index.js';

// Vibe-edit feature (plugin-side, SelectionGraph). The feature is split across
// two entry points so that importing this MAIN barrel in a plain Node/ESM
// context that lacks `react` (a filesystem-only consumer such as the App Studio
// visualization service — react/react-dom are only OPTIONAL peers) never fails
// to resolve, and so a CSS side-effect import never reaches a loader that can't
// handle it (the vscode-ext `generate:settings` script does `await import()` on
// the plugins package, which evaluates this barrel — a bare `import './x.css'`
// from the JSX layer would crash it with ERR_UNKNOWN_FILE_EXTENSION):
//
//   - MAIN ('.')          → the pure, Node-safe SelectionGraph LOGIC only: the
//     SelectableNode contract, deterministic-id / SFDX helpers, hit-test/geometry
//     constants + `itemKey`, and the tagger/inverter engine. This is all a plugin
//     PARSER and the framework need; NONE of it imports `react` or CSS. (The
//     marquee state hook `useMarqueeSelection` is React, so it is NOT re-exported
//     here — pulling it in would make `react` a hard requirement of the main
//     entry; it lives on the subpath below.)
//   - SUBPATH ('./vibe-edit') → the React layer (`useVibeEdit`, `VibeEditPanel`,
//     `MarqueeSelection`, `useMarqueeSelection`). Only a plugin's Vite-bundled
//     `ui/` code imports these, where react and CSS side-effects are handled by
//     the bundler. See the './vibe-edit' export in package.json.
//
// See sdk/hooks/vibe-edit/ (ui/ = JSX layer, selection/ = logic layer).
export { itemKey } from './sdk/hooks/vibe-edit/selection/selectionGeometry.js';
export {
  SELECTABLE_ATTR,
  TYPE_ATTR,
  ID_ATTR,
  COVERAGE_THRESHOLD,
  CLICK_THRESHOLD_PX,
  type SelectedItem,
} from './sdk/hooks/vibe-edit/selection/types.js';
// SelectionGraph (C1 + C4): normalized node contract + deterministic-id / SFDX helpers.
export {
  type SelectableNode,
  type SfdxPathInput,
  sfdxPath,
  hashString,
  structuralId,
} from './sdk/hooks/vibe-edit/selection/selectionGraph.js';
