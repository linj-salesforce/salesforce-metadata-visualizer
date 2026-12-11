/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * Message types for webview <-> extension host communication.
 * Single source of truth: used by plugin iframes (postMessage), ErrorBuilder, and extension host (message handler).
 */
import type { SelectableNode } from './contracts/types/SelectableNode.js';

export const WebviewMessageType = {
  /** Plugin reports an error to the extension (payload: PluginError) */
  PLUGIN_ERROR: 'PLUGIN_ERROR',
  /** Retry visualization after error */
  RETRY_VISUALIZATION: 'RETRY_VISUALIZATION',
  /** Close the correlated visualizer panel */
  CLOSE_VISUALIZER: 'CLOSE_VISUALIZER',
  /** Copy stack trace to clipboard */
  COPY_STACK_TRACE: 'COPY_STACK_TRACE',
  /** Open settings panel */
  OPEN_SETTINGS: 'openSettings',

  /** Plugin requests plugin data from host */
  REQUEST_PLUGIN_DATA: 'REQUEST_PLUGIN_DATA',

  /** Host sends plugin data to plugin (payload: PluginDataResponse) */
  PLUGIN_DATA_RESPONSE: 'PLUGIN_DATA_RESPONSE',

  /** Host pushes updated plugin data to plugin (payload: PluginDataResponse) */
  PLUGIN_DATA_UPDATE: 'PLUGIN_DATA_UPDATE',

  /**
   * Plugin asks the host to apply a natural-language edit, plus the spatial
   * context of the user's current selection, via the IDE's coding agent
   * (payload: EditRequest). The host owns delivery to whatever agent the
   * platform embeds.
   */
  SUBMIT_EDIT: 'SUBMIT_EDIT',
  /** Host reports the outcome of a correlated VS Code edit submission. */
  SUBMIT_EDIT_RESULT: 'SUBMIT_EDIT_RESULT',

  /**
   * Plugin reports an anonymous, aggregate usage event to the host (payload:
   * TelemetryEventPayload, see utils/telemetry). Fire-and-forget: the host never
   * replies. The host MUST validate the payload (relayTelemetryEvent /
   * parseTelemetryEvent) and add its own attribution such as `pluginId`; the
   * plugin never sends one.
   */
  TELEMETRY_EVENT: 'TELEMETRY_EVENT',

  /** Visualizer advertises v2 host-controlled vibe-edit after iframe boot. */
  MV_READY: 'MV_READY',
  /** Host sets selecting / locked / inactive for a session. */
  MV_SET_EDIT_STATE: 'MV_SET_EDIT_STATE',
  /** Host asks for an immutable selection snapshot. */
  MV_GET_SELECTION_SNAPSHOT: 'MV_GET_SELECTION_SNAPSHOT',
  /** Visualizer pushes a full selection revision. */
  MV_SELECTION_CHANGED: 'MV_SELECTION_CHANGED',
  /** Visualizer replies to MV_GET_SELECTION_SNAPSHOT. */
  MV_SELECTION_SNAPSHOT: 'MV_SELECTION_SNAPSHOT',
  /** Host restores stable semantic node IDs after remount. */
  MV_RESTORE_SELECTION: 'MV_RESTORE_SELECTION',
  /** Correlated command acknowledgement. */
  MV_COMMAND_RESULT: 'MV_COMMAND_RESULT',
} as const;

export type WebviewMessageTypeValue = (typeof WebviewMessageType)[keyof typeof WebviewMessageType];

/**
 * Response payload for PLUGIN_DATA_RESPONSE and PLUGIN_DATA_UPDATE messages.
 *
 * Generic in `T` so plugin code that knows its own data shape can opt into
 * type-safety: `PluginDataResponse<MyParsedData>`. Defaults to `unknown` so
 * call sites that don't know the shape (host-side message routing, etc.)
 * keep working unchanged.
 */
export type PluginDataContext =
  | { kind: 'file'; filePath: string; fileName: string }
  | { kind: 'payload'; pluginId: string };

export interface PluginDataResponse<T = unknown> {
  /** Plugin data */
  data: T;
  /** Source-aware plugin context. Payloads never expose a synthetic file path. */
  context: PluginDataContext;
  /** Unique file ID for tracking file changes */
  fileId: string;
  /**
   * Monotonic within one render and reset when a new render starts. Consumers
   * must use the surrounding message's renderId as the outer ordering key.
   */
  revision?: number;
  /**
   * SelectionGraph (C1): the flat, normalized selectable nodes for this file,
   * emitted by the parser's optional `getSelectableNodes()`. Optional — absent
   * for plugins that don't opt into the SelectionGraph path. Uses the canonical
   * `SelectableNode` (now in `contracts/types/`, the lowest SDK layer) so this
   * message contract can't drift from the parser's return type. The old inline
   * structural duplicate existed only to avoid a hooks-layer import, which the
   * contracts-layer home removes.
   */
  selectableNodes?: SelectableNode[];
  /**
   * The Decoration returned by the parser's `parseDecoration` hook. Present only
   * on a Decorated render; absent means no Decoration.
   */
  decoration?: unknown;
}

/**
 * Spatial / semantic context for a single selected visualization element.
 *
 * This is the "what and where" the coding agent needs to locate the element
 * in the underlying metadata. The POC populates semantic identity only
 * (`elementType`, `apiName`, `parent`, `attributes`, `fileName`); the agent
 * finds the element by name in the metadata. `sourceLocation` is intentionally
 * optional so parsers can later emit precise line/xpath ranges without a
 * contract change.
 *
 * Note: `filePath` is optional because not all host environments (e.g., web-based
 * IDEs like CodysStudio) may have access to file system paths. `fileName` should
 * always be available as it comes from the plugin data context.
 */
export interface SpatialContext {
  /** Kind of element, e.g. 'object' | 'field' | 'region'. Plugin-defined. */
  elementType: string;
  /** API name / stable identifier of the element (e.g. 'Account', 'Industry__c'). */
  apiName: string;
  /** API name of the containing element, if any (e.g. the parent object of a field). */
  parent?: string;
  /** Salient attributes worth surfacing to the agent (type, label, etc.). */
  attributes?: Record<string, unknown>;
  /** Name of the metadata file this element lives in (e.g., 'Account.object-meta.xml'). Always available. */
  fileName?: string;
  /** Optional full path of the metadata file (may not be available in all host environments). */
  filePath?: string;
  /** Optional precise source location. Not populated by the POC. */
  sourceLocation?: {
    lineStart: number;
    lineEnd: number;
    xpath?: string;
  };
}

/**
 * Where a vibe edit should land in the agent chat: a brand-new conversation, or
 * a continuation of the current one. The webview composer's routing control
 * produces this; the host maps it onto the Agentforce Vibes conversation
 * lifecycle (a `new` target resets the session so a fresh conversation opens;
 * `existing` reuses the remembered conversationId). `id`/`label` are the
 * composer's own display handles — the host branches only on `kind`.
 */
export type ChatTarget = { kind: 'new' } | { kind: 'existing'; id: string; label: string };

/**
 * Payload for SUBMIT_EDIT: the user's instruction plus one SpatialContext per
 * selected element. The host assembles this into an agent prompt.
 */
export interface EditRequest {
  /** The user's natural-language instruction. */
  prompt: string;
  /** Spatial context for each selected element (one entry per element). */
  attachments: SpatialContext[];
  /**
   * Optional chat routing for this edit. Omitted by the classic panel (web /
   * Builder Central), so those hosts keep the pre-existing shape byte-for-byte;
   * the VS Code composer sets it to drive new-vs-current conversation routing.
   */
  chatTarget?: ChatTarget;
  /** Stable SelectionGraph ids for host-side reconstruction in trusted hosts. */
  selectionIds?: string[];
}

/**
 * Result of a host's attempt to deliver an EditRequest to the embedded agent.
 *
 * Delivery is a single stream channel — an auto-run Agentforce Vibes submission
 * (`vibes.submit`). There is no fallback: `channel` is `'vibes.submit'` on
 * success, or `'none'` when the edit could not be delivered (Vibes unavailable
 * after retries, or a terminal rejection) — in which case the host surfaces an
 * error to the user.
 */
export interface EditHandoffResult {
  /** Whether the request was delivered to (or durably queued for) the agent. */
  delivered: boolean;
  /** Which delivery channel was used (`'none'` when delivery failed). */
  channel: 'vibes.submit' | 'none';
  /** Optional human-readable detail (e.g. why delivery failed). */
  detail?: string;
  /** Conversation created or continued by a typed Vibes acceptance. */
  conversationId?: string;
}

/** A correlated VS Code result for one SUBMIT_EDIT request. */
export interface SubmitEditResult {
  requestId: string;
  result: EditHandoffResult;
}

/** Set of all valid message types for whitelist validation */
export const VALID_MESSAGE_TYPES = new Set<string>(Object.values(WebviewMessageType));

/**
 * Standard message structure for webview <-> extension host communication
 */
export interface WebviewMessage {
  /** Type of message being sent */
  type: WebviewMessageTypeValue;
  /** Optional payload data (type depends on message type) */
  payload?: unknown;
  /**
   * Host-provided render correlation identifier.
   *
   * Optional in the platform-neutral contract because browser hosts do not yet
   * implement render correlation. The VS Code bootstrap stamps this value onto
   * every outbound message and filters scoped responses against its immutable
   * expected value.
   */
  renderId?: string;
  /** Correlates a request/response pair when the host supports acknowledgements. */
  requestId?: string;
}
