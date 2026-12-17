/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { randomBytes, randomUUID, timingSafeEqual } from 'crypto';
import {
  VisualizationEngine,
  VisualizationResult,
  PluginManager,
  VisualizeDataOutcome,
  type FilePayloadOutcome,
} from '@salesforce/metadata-visualizer-core';
import {
  IPlatformContext,
  ILogger,
  ITelemetry,
  PLUGINS_DIR,
  PLUGINS_DIST_DIR,
  REACT_UI_DIR_NAME,
  PluginError,
  ErrorCategory,
  WebviewMessageType,
  PluginDataResponse,
  relayTelemetryEvent,
  TelemetryRateLimiter,
  type TrustedSources,
} from '@salesforce/metadata-core-sdk';
import { VSCodeHelpers } from '../utils/vscodeHelpers';
import { VibeEditHost } from './VibeEditHost';
import { DebouncedPathWatcher } from './DebouncedPathWatcher';
import { VisualizationMode } from '../types/VisualizationMode';
import { WebviewHost } from './webview/WebviewHost';
import { VisualizerModeFactory } from './modes';
import { VisualizerConfigStore } from '../utils/VisualizerConfigStore';
import { VisualizerFileSystem } from '../adapters/VisualizerFileSystem';
import { ErrorTemplate } from './webview/templates/ErrorTemplate';
import {
  ShowVisualizerDataResult,
  type ShowVisualizerDataFailureCode,
} from '../types/ShowVisualizerData';
import { UpdateVisualizerDataResult } from '../types/UpdateVisualizerData';
import { PayloadTelemetryEvent } from '../telemetry/payloadTelemetry';
import { FilePayloadTelemetryEvent } from '../telemetry/filePayloadTelemetry';

// A file target carries a payload only when visualizeFileWithPayloadAndRender
// created it. Every refresh builds a fresh target, so the payload lasts for
// one parse.
type RenderTarget =
  | { kind: 'file'; filePath: string; renderId: string; payload?: unknown }
  | { kind: 'payload'; pluginId: string; renderId: string; claimedCallerId: string };
type RenderRequest =
  | { kind: 'file'; filePath: string; payload?: unknown }
  | { kind: 'payload'; pluginId: string; claimedCallerId: string };
type FileRenderRequest = Extract<RenderRequest, { kind: 'file' }>;
export type RenderCause = 'manual' | 'autoload' | 'saveRefresh' | 'textChangeRefresh' | 'retry';
export type FileRenderOutcome = 'success' | 'failed' | 'superseded' | 'disposed';

/**
 * How a File render ended, in the detail the file-with-payload entry point needs.
 * `payloadApplied` is a paint with the payload applied: the only outcome that
 * keeps its update token.
 */
type FileRenderResult =
  | { kind: 'payloadApplied'; pluginId: string; renderId: string; updateToken: string }
  | { kind: 'painted'; pluginId: string; payloadOutcome?: FilePayloadOutcome }
  | { kind: 'unsupported' }
  | { kind: 'unsaved' }
  | { kind: 'failed' }
  | { kind: 'superseded' }
  | { kind: 'disposed' };

type StoredPluginDataContext = Pick<
  PluginDataResponse,
  'data' | 'context' | 'fileId' | 'revision' | 'selectableNodes'
> & { renderId: string };
type PaintedRenderState =
  | { kind: 'none' }
  | {
      kind: 'loading' | 'pluginContent' | 'error' | 'unsupported' | 'unsaved';
      renderId: string;
      target: RenderTarget;
      host: WebviewHost;
    };

interface RenderTicket {
  generation: number;
  target: RenderTarget;
  updateToken?: Buffer;
  invalidatedBy?: 'superseded' | 'disposed';
  /**
   * The file's text, read before the parse so a write during the parse still redraws.
   * A file render settles it once: with the text it read, or `undefined` when it stopped first.
   */
  sourceText: Promise<string | undefined>;
  settleSourceText: (text: string | undefined) => void;
}

type RenderTransition =
  | { kind: 'begin'; ticket: RenderTicket; preserveActivePaths: boolean }
  | {
      kind: 'paint';
      view: Exclude<PaintedRenderState['kind'], 'none'>;
      target: RenderTarget;
      host: WebviewHost;
      pluginDataContext?: StoredPluginDataContext;
      activeVizPaths?: string[];
    }
  | { kind: 'paintFailed' }
  | { kind: 'payloadData'; context: StoredPluginDataContext }
  | { kind: 'clear' };

//Tracks the lifecycle of a single visualization session (panel open -> panel close).
interface SessionState {
  sessionId: string;
  startTime: number;
  currentSourceKind: RenderTarget['kind'];
  currentFilePath?: string;
  currentFileExtension: string;
  currentPluginId: string;
  currentFileStartTime: number;
  filesVisualized: Set<string>;
  payloadsVisualized: number;
}

const SESSION_ID_PREFIX = 'viz';
const TRUSTED_SOURCES_INVALID_METADATA_EVENT = 'visualization.trustedSources.invalidMetadata';
const SAFE_ERROR_NAMES = new Set([
  'Error',
  'EvalError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'TypeError',
  'URIError',
  'AggregateError',
]);
const UPDATE_TOKEN_BYTES = 32;
const UPDATE_TOKEN_PATTERN = /^[A-Za-z0-9_-]{43}$/;

function getSafeErrorName(error: unknown): string {
  try {
    const name = (error as { name?: unknown } | null)?.name;
    return typeof name === 'string' && SAFE_ERROR_NAMES.has(name) ? name : 'Error';
  } catch {
    return 'Error';
  }
}

function generateSessionId(): string {
  return `${SESSION_ID_PREFIX}_${randomUUID()}`;
}

const UNPAINTED_FILE_PAYLOAD_RESULT_CODES: Record<
  Exclude<FileRenderResult['kind'], 'payloadApplied' | 'painted'>,
  ShowVisualizerDataFailureCode
> = {
  unsupported: 'file_not_supported',
  unsaved: 'unsaved_changes',
  failed: 'plugin_error',
  superseded: 'superseded',
  disposed: 'cancelled',
};

function toFilePayloadResult(outcome: FileRenderResult): ShowVisualizerDataResult {
  switch (outcome.kind) {
    case 'payloadApplied':
      return { ok: true, renderId: outcome.renderId, updateToken: outcome.updateToken };
    case 'painted':
      return {
        ok: false,
        code:
          outcome.payloadOutcome?.status === 'rejected'
            ? 'file_payload_rejected'
            : 'file_payload_unsupported',
      };
    default:
      return { ok: false, code: UNPAINTED_FILE_PAYLOAD_RESULT_CODES[outcome.kind] };
  }
}

/**
 * VS Code specific visualization engine
 * Extends base VisualizationEngine with VS Code display capabilities
 *
 * Responsibilities:
 * - Delegates complete visualization lifecycle (parsing, validation, rendering) to base VisualizationEngine
 * - Handles VS Code specific display (webviews, panels)
 * - Manages WebviewHost lifecycle
 * - Provides configuration via VisualizerConfigStore utility
 */
export class VSCodeVisualizationEngine extends VisualizationEngine {
  private configStore: VisualizerConfigStore;
  private fileSystem: VisualizerFileSystem;
  private activeVisualizationPaths: string[] = [];
  private extensionUriVSCode?: vscode.Uri; // VS Code specific URI (for webview operations)
  private vsCodeLogger: ILogger; // VS Code specific logger (separate from base class logger)
  private telemetry: ITelemetry;
  private session: SessionState | undefined;
  private panelMoveTracked = false;
  private panelLayoutTimer?: ReturnType<typeof setTimeout>;
  private currentHost?: WebviewHost; // Track current webview host for error panel display
  /** Current plugin data context for message-based data requests */
  private currentPluginDataContext?: StoredPluginDataContext;
  private messageHandlerDisposable?: vscode.Disposable;
  private errorListenerUnsubscribe?: () => void;
  private generation = 0;
  private updateAttemptGeneration = 0;
  private committedPayloadRevision = 0;
  private currentTicket?: RenderTicket;
  private currentTarget?: RenderTarget;
  private disposed = false;
  private renderState: PaintedRenderState = { kind: 'none' };
  /**
   * The WebviewHost the engine's `onDidDispose` cleanup is currently attached to.
   * Used to attach that hook exactly once per panel (see
   * {@link registerPanelDisposeHook}) instead of once per render.
   */
  private disposeHookAttachedFor?: WebviewHost;
  /**
   * Vibe-edit feature orchestration (validated SUBMIT_EDIT → agent handoff),
   * kept isolated so the feature is a minimal, removable seam here.
   */
  private readonly vibeEdit: VibeEditHost;
  /** Render ids with a SUBMIT_EDIT handoff still in flight (one at a time per render). */
  private readonly submitEditInFlight = new Set<string>();
  /**
   * Watches the active visualization's source files for on-disk changes (e.g. an
   * agent applying an edit) and re-renders. A generic mechanism owned here; the
   * engine only supplies which paths to watch and what re-render means.
   */
  private readonly vizWatcher: DebouncedPathWatcher;

  constructor(context: IPlatformContext, pluginManager: PluginManager) {
    super(context, pluginManager);
    this.vsCodeLogger = context.logger.createChild('VSCodeVisualizationEngine');
    this.configStore = new VisualizerConfigStore();
    this.fileSystem = new VisualizerFileSystem();
    this.telemetry = context.telemetry.createChild({ component: 'VSCodeVisualizationEngine' });
    this.vibeEdit = new VibeEditHost(this.vsCodeLogger, this.telemetry);
    this.vizWatcher = new DebouncedPathWatcher(this.vsCodeLogger);

    // Subscribe to error events from the framework
    this.setupErrorHandling();
  }

  // Get the current session state (used by registerListeners for context preservation tracking)
  getSession(): SessionState | undefined {
    return this.session;
  }

  get activeVizPaths(): readonly string[] {
    return this.activeVisualizationPaths;
  }

  /**
   * Whether `text` is the text the current render of `filePath` parses. VS Code can
   * report a write made just before a render while that render runs or after it painted,
   * and redrawing the same text would drop a payload. Waits for the render to read the
   * file, so a report that arrives before the read is still compared with what it parses.
   */
  async isParsedText(filePath: string, text: string): Promise<boolean> {
    const ticket = this.currentTicket;
    if (ticket?.target.kind !== 'file' || ticket.target.filePath !== filePath) {
      return false;
    }
    const sourceText = await ticket.sourceText;
    return ticket === this.currentTicket && sourceText === text;
  }

  /**
   * Get the VS Code logger instance
   */
  getLogger(): ILogger {
    return this.vsCodeLogger;
  }

  /**
   * Get configuration store utility
   */
  getConfig(): VisualizerConfigStore {
    return this.configStore;
  }

  /**
   * Get file system abstraction (path operations, exists, etc.)
   */
  getFileSystem(): VisualizerFileSystem {
    return this.fileSystem;
  }

  private beginRender(target: RenderRequest, cause: RenderCause = 'manual'): RenderTicket {
    // A File render with a payload gets a token so that updateVisualizerData can
    // tell its owner `update_unsupported` instead of `unauthorized`.
    const updateToken =
      target.kind === 'payload' || target.payload !== undefined
        ? randomBytes(UPDATE_TOKEN_BYTES)
        : undefined;
    const previousTarget = this.currentTarget;
    const previousState = this.renderState.kind;
    const isSameFileRefresh =
      previousTarget?.kind === 'file' &&
      target.kind === 'file' &&
      previousTarget.filePath === target.filePath;
    if (this.panelLayoutTimer) {
      clearTimeout(this.panelLayoutTimer);
      this.panelLayoutTimer = undefined;
    }
    if (this.currentTicket) {
      this.revokeUpdateCapability(this.currentTicket);
      this.currentTicket.invalidatedBy = 'superseded';
    }
    const generation = ++this.generation;
    const nextTarget = { ...target, renderId: randomUUID() } as RenderTarget;
    let settleSourceText!: (text: string | undefined) => void;
    const sourceText = new Promise<string | undefined>((resolve) => {
      settleSourceText = resolve;
    });
    const ticket: RenderTicket = {
      generation,
      target: nextTarget,
      updateToken,
      sourceText,
      settleSourceText,
    };
    // Keep the last painted dependency set alive while the same file refreshes.
    // Text changes during the refresh must still be able to schedule a newer
    // generation. Source changes clear it immediately to avoid refreshing a
    // file that is no longer represented by the panel.
    if (!isSameFileRefresh) {
      this.vizWatcher.dispose();
    }
    this.transition({ kind: 'begin', ticket, preserveActivePaths: isSameFileRefresh });
    if (
      previousTarget?.kind === 'payload' &&
      target.kind === 'file' &&
      previousState !== 'error' &&
      (cause === 'autoload' || cause === 'saveRefresh' || cause === 'textChangeRefresh')
    ) {
      this.telemetry.sendEvent(PayloadTelemetryEvent.SUPERSEDED_BY_AUTOLOAD, {
        pluginId: previousTarget.pluginId,
        claimedCallerId: previousTarget.claimedCallerId,
        cause,
      });
    }
    return ticket;
  }

  private transition(event: RenderTransition): void {
    switch (event.kind) {
      case 'begin':
        this.updateAttemptGeneration += 1;
        this.committedPayloadRevision = 0;
        this.currentTicket = event.ticket;
        this.currentTarget = event.ticket.target;
        this.currentPluginDataContext = undefined;
        if (!event.preserveActivePaths) {
          this.activeVisualizationPaths = [];
        }
        return;
      case 'paint':
        this.renderState = {
          kind: event.view,
          renderId: event.target.renderId,
          target: event.target,
          host: event.host,
        };
        if (event.view === 'pluginContent') {
          this.currentPluginDataContext = event.pluginDataContext;
          this.activeVisualizationPaths = event.activeVizPaths ?? [];
        } else if (
          event.view === 'error' ||
          event.view === 'unsupported' ||
          event.view === 'unsaved'
        ) {
          this.currentPluginDataContext = undefined;
          this.activeVisualizationPaths = [];
        }
        return;
      case 'paintFailed':
        this.revokeUpdateCapability(this.currentTicket);
        this.renderState = { kind: 'none' };
        this.currentPluginDataContext = undefined;
        this.activeVisualizationPaths = [];
        return;
      case 'payloadData':
        this.currentPluginDataContext = event.context;
        return;
      case 'clear':
        this.revokeUpdateCapability(this.currentTicket);
        this.updateAttemptGeneration += 1;
        this.committedPayloadRevision = 0;
        this.renderState = { kind: 'none' };
        this.currentTarget = undefined;
        this.currentPluginDataContext = undefined;
        this.activeVisualizationPaths = [];
        this.currentTicket = undefined;
        return;
    }
  }

  private isCurrentRender(ticket: RenderTicket): boolean {
    return !this.disposed && this.currentTicket === ticket && ticket.invalidatedBy === undefined;
  }

  private revokeUpdateCapability(ticket: RenderTicket | undefined): void {
    if (!ticket) {
      return;
    }

    const updateToken = ticket.updateToken;
    ticket.updateToken = undefined;
    if (Buffer.isBuffer(updateToken)) {
      updateToken.fill(0);
    }
  }

  private hasValidUpdateCapability(
    ticket: RenderTicket,
    updateToken: unknown
  ): updateToken is string {
    const storedToken = ticket.updateToken;
    if (
      !Buffer.isBuffer(storedToken) ||
      storedToken.length !== UPDATE_TOKEN_BYTES ||
      typeof updateToken !== 'string' ||
      !UPDATE_TOKEN_PATTERN.test(updateToken)
    ) {
      return false;
    }

    const candidate = Buffer.from(updateToken, 'base64url');
    try {
      return (
        candidate.length === UPDATE_TOKEN_BYTES &&
        candidate.toString('base64url') === updateToken &&
        timingSafeEqual(storedToken, candidate)
      );
    } finally {
      candidate.fill(0);
    }
  }

  private outcomeFor(ticket: RenderTicket): 'superseded' | 'disposed' {
    return ticket.invalidatedBy === 'disposed' || this.disposed ? 'disposed' : 'superseded';
  }

  /**
   * Visualize and display in VS Code webview
   *
   * This is the main entry point for VS Code visualization.
   * Framework handles parsing, validation, and rendering.
   * This layer only handles display.
   *
   * @param documentUri URI of the document to visualize
   * @param extensionUri URI of the extension
   * @param mode Visualization mode (defaults to PRO_CODE)
   * @param existingPanel Optional existing webview panel (for custom editors in Easy Mode)
   *                      If provided, wraps the existing panel instead of creating a new one
   */
  async visualizeAndRender(
    documentUri: vscode.Uri,
    extensionUri: vscode.Uri,
    mode: VisualizationMode = VisualizationMode.PRO_CODE,
    existingPanel?: vscode.WebviewPanel,
    cause: RenderCause = 'manual'
  ): Promise<FileRenderOutcome> {
    const outcome = await this.renderFile(
      { kind: 'file', filePath: documentUri.fsPath },
      extensionUri,
      mode,
      existingPanel,
      cause
    );
    switch (outcome.kind) {
      case 'payloadApplied':
      case 'painted':
      case 'unsupported':
      case 'unsaved':
        return 'success';
      default:
        return outcome.kind;
    }
  }

  /**
   * Render a file with a payload from another extension, for this parse only.
   *
   * Same as a manual {@link visualizeAndRender} in Pro Code mode, except that the
   * payload goes with the parsed file to the plugin's `parseContentWithFile` hook,
   * and the panel draws what the hook returns. A missing or failing hook still
   * paints the file without the payload, and the result says so.
   * Results never carry error detail. Opens no text editor.
   *
   * Refuses with `file_not_supported`, before any render, unless `pluginId` is
   * the plugin that renders the file and the file exists.
   *
   * @param documentUri - URI of the file to render
   * @param extensionUri - URI of the extension
   * @param options.pluginId - Plugin the caller expects to render the file
   * @param options.payload - Detached, validated payload snapshot
   * @param options.claimedCallerId - Caller id, used for telemetry only
   */
  async visualizeFileWithPayloadAndRender(
    documentUri: vscode.Uri,
    extensionUri: vscode.Uri,
    options: { pluginId: string; payload: unknown; claimedCallerId: string }
  ): Promise<ShowVisualizerDataResult> {
    const outcome = await this.renderFileWithPayload(
      documentUri.fsPath,
      extensionUri,
      options.pluginId,
      options.payload
    );
    const result = toFilePayloadResult(outcome);
    const properties = {
      ...((outcome.kind === 'payloadApplied' || outcome.kind === 'painted') && {
        pluginId: outcome.pluginId,
      }),
      claimedCallerId: options.claimedCallerId,
    };
    if (result.ok) {
      this.telemetry.sendEvent(FilePayloadTelemetryEvent.APPLIED, properties);
    } else {
      this.telemetry.sendEvent(FilePayloadTelemetryEvent.REJECTED, {
        ...properties,
        reason: result.code,
      });
    }
    return result;
  }

  private async renderFileWithPayload(
    filePath: string,
    extensionUri: vscode.Uri,
    pluginId: string,
    payload: unknown
  ): Promise<FileRenderResult> {
    if (this.disposed) {
      return { kind: 'disposed' };
    }
    if (
      this.pluginManager.findVisualizerPluginForFile(filePath)?.metadata.id !== pluginId ||
      !(await this.fileSystem.exists(filePath))
    ) {
      return { kind: 'unsupported' };
    }
    return this.renderFile(
      { kind: 'file', filePath, payload },
      extensionUri,
      VisualizationMode.PRO_CODE,
      undefined,
      'manual'
    );
  }

  /** Owns the render's update token: revokes it unless the outcome is `payloadApplied`. */
  private async renderFile(
    fileRequest: FileRenderRequest,
    extensionUri: vscode.Uri,
    mode: VisualizationMode,
    existingPanel: vscode.WebviewPanel | undefined,
    cause: RenderCause
  ): Promise<FileRenderResult> {
    if (this.disposed) {
      return { kind: 'disposed' };
    }
    const request = this.beginRender(fileRequest, cause);
    let capabilityIssued = false;
    try {
      const outcome = await this.paintFile(request, fileRequest, extensionUri, mode, existingPanel);
      if (outcome.kind !== 'painted' || outcome.payloadOutcome?.status !== 'applied') {
        return outcome;
      }
      const updateToken = request.updateToken;
      if (!updateToken || !this.isCurrentRender(request)) {
        return { kind: this.outcomeFor(request) };
      }
      capabilityIssued = true;
      return {
        kind: 'payloadApplied',
        pluginId: outcome.pluginId,
        renderId: request.target.renderId,
        updateToken: updateToken.toString('base64url'),
      };
    } finally {
      request.settleSourceText(undefined);
      if (!capabilityIssued) {
        this.revokeUpdateCapability(request);
      }
    }
  }

  private async paintFile(
    request: RenderTicket,
    fileRequest: FileRenderRequest,
    extensionUri: vscode.Uri,
    mode: VisualizationMode,
    existingPanel: vscode.WebviewPanel | undefined
  ): Promise<Exclude<FileRenderResult, { kind: 'payloadApplied' }>> {
    const { filePath } = fileRequest;
    this.vsCodeLogger.info(
      `Visualizing and rendering: ${filePath} (mode: ${mode}${existingPanel ? ', using existing panel' : ''})`
    );

    // Store VS Code extensionUri for use in asset path conversion
    this.extensionUriVSCode = extensionUri;

    // Find React builds directory for localResourceRoots
    // This MUST be done BEFORE creating WebviewHost because:
    // 1. VS Code webviews have Content Security Policy (CSP) restrictions
    // 2. localResourceRoots specifies which directories the webview can access
    // 3. React apps have CSS/JS assets that need to be loaded from {PLUGINS_DIST_DIR}/plugins/{pluginId}/ui/assets/
    // 4. Without adding this directory to localResourceRoots, the webview will block loading those assets
    const pluginsReactBuildUri = await this.findPluginsReactBuildUri();
    if (!this.isCurrentRender(request)) {
      return { kind: this.outcomeFor(request) };
    }

    if (pluginsReactBuildUri) {
      this.vsCodeLogger.debug(
        `Adding React builds to localResourceRoots: ${pluginsReactBuildUri.fsPath}`
      );
    } else {
      this.vsCodeLogger.debug('Could not find React builds directory');
    }

    // Track whether a new panel is being created (for session tracking)
    const hadExistingPanel = !existingPanel && WebviewHost.currentPanel !== undefined;

    // Create or wrap WebviewHost based on whether we have an existing panel
    let host: WebviewHost;

    if (existingPanel) {
      host = WebviewHost.fromExisting(existingPanel, extensionUri, filePath, pluginsReactBuildUri);
    } else {
      const modeImpl = VisualizerModeFactory.getMode(mode);
      const panelOptions = modeImpl.getPanelOptions();
      host = WebviewHost.createOrShow(extensionUri, filePath, panelOptions, pluginsReactBuildUri);

      // Start a new session if this is a fresh panel (not reused). Re-renders
      // (including watcher-driven auto re-renders) reuse the panel and skip this,
      // so panel-scoped setup registers exactly once per panel — no stacking.
      if (!hadExistingPanel) {
        this.startSession(request.target);
      }
      // Delay tracking to skip automatic layout moves during panel creation (~90ms of repositioning).
      // Re-schedule when a render reuses the panel before the original timer fires.
      this.schedulePanelLayoutTracking(host);
    }

    // Track current host for error panel display; set file name once for header (error, plugin, unsupported)
    this.currentHost = host;
    host.setHeaderTitle(this.fileSystem.basename(filePath));
    host.setCurrentRenderId(request.target.renderId);
    this.registerPanelDisposeHook(host);

    // Setup postMessage handlers for error actions
    this.setupPostMessageHandlers(host, request.target);

    // Handle unsupported files by showing the template. This paints a file-side view
    // and returns before displayVisualization, so clear the preview flag here too:
    // painting the unsupported template over a prior payload preview means the panel
    // no longer shows the preview.
    if (!this.canVisualize(filePath)) {
      await this.handleUnsupportedFile(host, filePath);
      if (!this.isCurrentRender(request)) {
        return { kind: this.outcomeFor(request) };
      }
      this.transition({ kind: 'paint', view: 'unsupported', target: request.target, host });
      return { kind: 'unsupported' };
    }

    // The dirty-file template is likewise a file-side paint that short-circuits before
    // displayVisualization, so it clears the preview flag at its paint too.
    if (await this.isDocumentDirty(filePath)) {
      if (!this.isCurrentRender(request)) {
        return { kind: this.outcomeFor(request) };
      }
      host.showUnsavedChanges();
      this.transition({ kind: 'paint', view: 'unsaved', target: request.target, host });
      return { kind: 'unsaved' };
    }

    host.showLoading('Loading visualization...');
    this.transition({ kind: 'paint', view: 'loading', target: request.target, host });

    this.vsCodeLogger.debug(
      'Visualizing metadata (Framework handles parsing, validation, and rendering)...'
    );

    request.settleSourceText((await this.fileSystem.readFile(filePath)).data);
    if (!this.isCurrentRender(request)) {
      return { kind: this.outcomeFor(request) };
    }

    // Call framework's visualize method (handles errors internally)
    const { payload } = fileRequest;
    const result =
      payload === undefined
        ? await this.visualize(filePath, request.target.renderId)
        : await this.visualize(filePath, request.target.renderId, { payload });

    if (!this.isCurrentRender(request)) {
      return { kind: this.outcomeFor(request) };
    }

    // Check if visualization succeeded
    if (result === null) {
      // Error occurred - already reported to ErrorManager
      // ErrorManager listener will trigger showErrorPanel()
      this.vsCodeLogger.warn('Visualization failed - errors reported to ErrorManager');
      return { kind: 'failed' };
    }

    // Display the successful visualization
    let painted: boolean;
    try {
      painted = await this.displayVisualization(
        result,
        host,
        request.target,
        request,
        pluginsReactBuildUri
      );
    } catch (error) {
      if (!this.isCurrentRender(request) || this.currentHost !== host) {
        return { kind: this.outcomeFor(request) };
      }
      this.transition({ kind: 'paintFailed' });
      this.vsCodeLogger.error(`Failed to display visualization (${getSafeErrorName(error)}).`);
      try {
        this.showErrorPanel({
          category: ErrorCategory.Rendering,
          message: 'Unable to display the visualization.',
          pluginId: result.plugin.metadata.id,
          context: { phase: 'display', renderId: request.target.renderId },
        });
      } catch (fallbackError) {
        this.vsCodeLogger.error(
          `Failed to display error panel (${getSafeErrorName(fallbackError)}).`
        );
      }
      return { kind: 'failed' };
    }
    if (!painted) {
      return { kind: this.outcomeFor(request) };
    }
    this.vsCodeLogger.success('Visualization displayed successfully');
    return {
      kind: 'painted',
      pluginId: result.plugin.metadata.id,
      payloadOutcome: result.payloadOutcome,
    };
  }

  /**
   * Attach the engine's panel-disposal cleanup to `host` exactly once per panel.
   *
   * {@link displayVisualization} runs on every render against a reused singleton
   * panel, so registering `onDidDispose` there stacked one listener per render.
   * This guards on host identity so the cleanup is wired only when a fresh panel
   * is in play, covering both the file path and the payload create path.
   *
   * The single-slot {@link disposeHookAttachedFor} guard assumes a single active
   * host — correct for the active Pro-Code singleton (one panel at a time). If the
   * dormant Easy-Mode `WebviewHost.fromExisting` path is ever re-enabled and two
   * hosts can be live at once, this would need to track per-host attachment (e.g. a
   * Set) to avoid re-stacking a dispose hook on a second host.
   */
  private registerPanelDisposeHook(host: WebviewHost): void {
    if (this.disposeHookAttachedFor === host) {
      return;
    }
    this.disposeHookAttachedFor = host;
    host.getPanel().onDidDispose(() => {
      if (this.disposeHookAttachedFor !== host) {
        return;
      }
      if (this.panelLayoutTimer) {
        clearTimeout(this.panelLayoutTimer);
        this.panelLayoutTimer = undefined;
      }
      if (this.currentTicket) {
        this.currentTicket.invalidatedBy = 'disposed';
      }
      this.currentHost = undefined;
      this.generation += 1;
      this.transition({ kind: 'clear' });
      this.messageHandlerDisposable?.dispose();
      this.messageHandlerDisposable = undefined;
      this.disposeHookAttachedFor = undefined;
      // Vibe-edit: tear down the source-file watcher when the panel closes so it
      // stops firing re-renders against a disposed panel.
      this.vizWatcher.dispose();
      this.endSession('panelClosed');
    });
  }

  /**
   * Visualize and display an in-memory payload in the singleton VS Code webview.
   *
   * The by-id, no-file counterpart to {@link visualizeAndRender}: instead of a
   * document URI, the caller hands over a raw payload and the id of the plugin
   * that should render it. Selection + parsing happen in-memory via the
   * framework's {@link VisualizationEngine.visualizeData} (which routes to the
   * plugin's `parseContent` hook). The same singleton panel is reused — created
   * with an empty file path so `WebviewHost.createOrShow` reuses the existing
   * panel without keying off a file — and repainted in place per call.
   *
   * @param raw - The in-memory payload to visualize
   * @param extensionUri - URI of the extension (for webview resource roots)
   * @param options.pluginId - Id of the plugin that should render the payload
   */
  async visualizeDataAndRender(
    raw: unknown,
    extensionUri: vscode.Uri,
    options: { pluginId: string; claimedCallerId: string }
  ): Promise<ShowVisualizerDataResult> {
    if (this.disposed) {
      return { ok: false, code: 'cancelled' };
    }
    const { pluginId, claimedCallerId } = options;
    const request = this.beginRender({ kind: 'payload', pluginId, claimedCallerId });
    let capabilityIssued = false;
    try {
      this.vsCodeLogger.info(`Visualizing in-memory payload with plugin: ${pluginId}`);

      // Store VS Code extensionUri for use in asset path conversion
      this.extensionUriVSCode = extensionUri;

      // Find React builds directory for localResourceRoots (same as the file path;
      // required before creating the WebviewHost so CSP/localResourceRoots allow assets).
      const pluginsReactBuildUri = await this.findPluginsReactBuildUri();
      if (!this.isCurrentRender(request)) {
        return {
          ok: false,
          code: this.outcomeFor(request) === 'disposed' ? 'cancelled' : 'superseded',
        };
      }

      const hadExistingPanel = WebviewHost.currentPanel !== undefined;
      const modeImpl = VisualizerModeFactory.getMode(VisualizationMode.PRO_CODE);
      const panelOptions = modeImpl.getPanelOptions();
      const host = WebviewHost.createOrShow(extensionUri, '', panelOptions, pluginsReactBuildUri);

      this.currentHost = host;
      const plugin = this.pluginManager.getVisualizerPluginById(pluginId);
      host.setHeaderTitle(plugin?.metadata.displayName ?? plugin?.metadata.name ?? pluginId);
      host.setCurrentRenderId(request.target.renderId);
      this.registerPanelDisposeHook(host);
      this.setupPostMessageHandlers(host, request.target);
      if (!hadExistingPanel) {
        this.startSession(request.target);
      }
      this.schedulePanelLayoutTracking(host);

      host.showLoading('Loading visualization...');
      this.transition({ kind: 'paint', view: 'loading', target: request.target, host });

      const outcome: VisualizeDataOutcome = await this.visualizeData(
        raw,
        pluginId,
        request.target.renderId
      );
      if (!this.isCurrentRender(request)) {
        return {
          ok: false,
          code: this.outcomeFor(request) === 'disposed' ? 'cancelled' : 'superseded',
        };
      }
      if (outcome.error) {
        this.vsCodeLogger.warn(
          `In-memory visualization failed during ${String(outcome.error.context?.phase ?? 'unknown')}.`
        );
        if (
          this.renderState.kind !== 'error' ||
          this.renderState.renderId !== request.target.renderId
        ) {
          this.showErrorPanel({
            ...outcome.error,
            pluginId,
            context: {
              ...outcome.error.context,
              sourceKind: 'payload',
              renderId: request.target.renderId,
            },
          });
        }
        return {
          ok: false,
          code: 'plugin_error',
          error: {
            category: outcome.error.category,
            phase:
              typeof outcome.error.context?.phase === 'string'
                ? outcome.error.context.phase
                : undefined,
          },
        };
      }

      let painted: boolean;
      try {
        painted = await this.displayVisualization(
          outcome.result,
          host,
          request.target,
          request,
          pluginsReactBuildUri
        );
      } catch (error) {
        if (!this.isCurrentRender(request) || this.currentHost !== host) {
          return {
            ok: false,
            code: this.outcomeFor(request) === 'disposed' ? 'cancelled' : 'superseded',
          };
        }
        this.transition({ kind: 'paintFailed' });
        this.vsCodeLogger.error(
          `Failed to display in-memory visualization (${getSafeErrorName(error)}).`
        );
        this.telemetry.sendEvent(PayloadTelemetryEvent.DISPLAY_ERROR, {
          pluginId,
          claimedCallerId,
          category: ErrorCategory.Rendering,
          phase: 'display',
          reason: 'paint_failed',
        });
        const displayError: PluginError = {
          category: ErrorCategory.Rendering,
          message: 'Unable to display the visualization.',
          pluginId,
          context: {
            phase: 'display',
            reason: 'paint_failed',
            sourceKind: 'payload',
            renderId: request.target.renderId,
          },
        };
        try {
          this.showErrorPanel(displayError, { reportPayloadPaintFailure: false });
        } catch (fallbackError) {
          this.vsCodeLogger.error(
            `Failed to display payload error panel (${getSafeErrorName(fallbackError)}).`
          );
        }
        return {
          ok: false,
          code: 'plugin_error',
          error: { category: ErrorCategory.Rendering, phase: 'display' },
        };
      }
      if (!painted) {
        return {
          ok: false,
          code: this.outcomeFor(request) === 'disposed' ? 'cancelled' : 'superseded',
        };
      }
      this.vsCodeLogger.success('In-memory visualization displayed successfully');
      const updateToken = request.updateToken!.toString('base64url');
      capabilityIssued = true;
      return { ok: true, renderId: request.target.renderId, updateToken };
    } finally {
      if (!capabilityIssued) {
        this.revokeUpdateCapability(request);
      }
    }
  }

  /** Authenticate an update capability before any caller-controlled payload traversal. */
  authorizePayloadUpdate(
    renderId: string,
    updateToken: unknown
  ):
    | { ok: true; pluginId: string; claimedCallerId: string; updateToken: string }
    | { ok: false; code: 'cancelled' | 'stale_render' | 'unauthorized' | 'update_unsupported' } {
    if (this.disposed) {
      return { ok: false, code: 'cancelled' };
    }
    if (this.getPayloadUpdateMismatch(renderId)) {
      return { ok: false, code: 'stale_render' };
    }

    const ticket = this.currentTicket!;
    if (!this.hasValidUpdateCapability(ticket, updateToken)) {
      return { ok: false, code: 'unauthorized' };
    }

    const { target } = ticket;
    if (target.kind === 'file') {
      return { ok: false, code: 'update_unsupported' };
    }
    return {
      ok: true,
      pluginId: target.pluginId,
      claimedCallerId: target.claimedCallerId,
      updateToken,
    };
  }

  /**
   * Parse and deliver a new payload data version to an already-mounted payload
   * visualization without regenerating or repainting its HTML.
   */
  async updateVisualizerData(
    raw: unknown,
    options: {
      renderId: string;
      updateToken: string;
    }
  ): Promise<UpdateVisualizerDataResult> {
    const authorization = this.authorizePayloadUpdate(options.renderId, options.updateToken);
    if (!authorization.ok) {
      return authorization;
    }

    const { pluginId } = authorization;
    const host = this.currentHost!;
    const renderTicket = this.currentTicket!;
    const attempt = ++this.updateAttemptGeneration;
    const previousContext = this.currentPluginDataContext!;
    const previousRevision = this.committedPayloadRevision;
    const outcome = await this.parseAndValidateData(raw, pluginId);

    if (this.disposed) {
      return { ok: false, code: 'cancelled' };
    }
    if (attempt !== this.updateAttemptGeneration) {
      return {
        ok: false,
        code: renderTicket.invalidatedBy === 'disposed' ? 'cancelled' : 'superseded',
      };
    }
    const postParseAuthorization = this.authorizePayloadUpdate(
      options.renderId,
      options.updateToken
    );
    if (!postParseAuthorization.ok) {
      return postParseAuthorization;
    }
    if (outcome.error) {
      return {
        ok: false,
        code: 'plugin_error',
        error: {
          category: outcome.error.category,
          phase:
            typeof outcome.error.context?.phase === 'string'
              ? outcome.error.context.phase
              : undefined,
        },
      };
    }

    const revision = previousRevision + 1;
    const context: StoredPluginDataContext = {
      data: outcome.result.data,
      context: { kind: 'payload', pluginId },
      fileId: `${options.renderId}@${revision}`,
      revision,
      renderId: options.renderId,
      selectableNodes: outcome.result.selectableNodes,
    };

    // Committing before postMessage makes subsequent REQUEST_PLUGIN_DATA calls
    // observe the same version that is being delivered. A failed delivery rolls
    // back only while this attempt is still current.
    this.transition({ kind: 'payloadData', context });
    this.committedPayloadRevision = revision;
    let delivered: boolean;
    try {
      delivered = await host.postMessage({
        type: WebviewMessageType.PLUGIN_DATA_UPDATE,
        payload: {
          data: context.data,
          context: context.context,
          fileId: context.fileId,
          revision: context.revision,
          selectableNodes: context.selectableNodes,
        } satisfies PluginDataResponse,
        renderId: options.renderId,
      });
    } catch {
      delivered = false;
    }
    if (!delivered) {
      if (
        attempt === this.updateAttemptGeneration &&
        this.authorizePayloadUpdate(options.renderId, options.updateToken).ok
      ) {
        this.transition({ kind: 'payloadData', context: previousContext });
        this.committedPayloadRevision = previousRevision;
        return { ok: false, code: 'delivery_failed' };
      }
      return {
        ok: false,
        code:
          renderTicket.invalidatedBy === 'disposed' || this.disposed ? 'cancelled' : 'superseded',
      };
    }

    return { ok: true, renderId: options.renderId, revision };
  }

  private getPayloadUpdateMismatch(renderId: string): 'stale_render' | undefined {
    const target = this.currentTarget;
    if (
      !this.currentTicket ||
      !target ||
      target.renderId !== renderId ||
      !this.currentHost ||
      this.renderState.kind !== 'pluginContent' ||
      this.renderState.renderId !== renderId ||
      this.renderState.host !== this.currentHost ||
      this.currentPluginDataContext?.renderId !== renderId
    ) {
      return 'stale_render';
    }
    return undefined;
  }

  /**
   * Determine if the target file (or any visualization-dependent file) has unsaved changes.
   *
   * Behavior:
   * - If the responsible visualizer plugin exposes `parser.getVizDependentFilePaths(filePath)`,
   *   those paths are included in the dirty check (to account for derived/related docs).
   * - Otherwise, only the target file is checked.
   * - The check scans VS Code's open text documents and returns true if any matching
   *   document is currently marked as dirty.
   *
   * @param filePath Absolute path of the file to check.
   * @returns True if the file or any dependent file has unsaved changes; false otherwise.
   */
  private async isDocumentDirty(filePath: string): Promise<boolean> {
    const plugin = this.pluginManager.findVisualizerPluginForFile(filePath);

    const normalizedTargetPath = this.fileSystem.normalizePath(filePath);

    const pathsToCheck = [normalizedTargetPath];

    if (plugin?.parser.getVizDependentFilePaths) {
      const dependentPaths = await plugin?.parser?.getVizDependentFilePaths(filePath);
      if (dependentPaths) {
        pathsToCheck.push(...dependentPaths);
      }
    }

    for (const document of vscode.workspace.textDocuments) {
      const documentPath = this.fileSystem.normalizePath(document.fileName);

      if (document.isDirty && pathsToCheck.some((p) => p === documentPath)) {
        return true;
      }
    }

    return false;
  }

  /**
   * Display visualization result in VS Code webview
   *
   * Framework already rendered complete HTML, platform layer only handles display.
   * All plugins now use React, so we process React app HTML.
   *
   * @private
   */
  private async displayVisualization(
    result: VisualizationResult,
    host: WebviewHost,
    target: RenderTarget,
    ticket: RenderTicket,
    pluginsReactBuildUri?: vscode.Uri
  ): Promise<boolean> {
    const { plugin, rendered, validation, data, selectableNodes } = result;
    if (result.source.kind !== target.kind) {
      throw new Error(
        `Visualization source mismatch: expected ${target.kind}, received ${result.source.kind}`
      );
    }
    if (result.source.kind === 'file') {
      if (target.kind !== 'file' || result.source.filePath !== target.filePath) {
        throw new Error('Visualization source identity does not match the active render target');
      }
    } else if (
      target.kind !== 'payload' ||
      result.source.pluginId !== target.pluginId ||
      plugin.metadata.id !== target.pluginId
    ) {
      throw new Error('Visualization source identity does not match the active render target');
    }
    const metadata = plugin.metadata;
    this.vsCodeLogger.info(`Using plugin: ${metadata.name} (${metadata.id})`);

    // Show validation errors if any
    if (result.source.kind === 'file' && validation && !validation.valid) {
      this.vsCodeLogger.warn('Validation errors found:', validation.errors);
      if (validation.errors && validation.errors.length > 0) {
        VSCodeHelpers.showWarning(
          `Validation errors in ${this.fileSystem.basename(result.source.filePath)}: ${validation.errors[0]}`
        );
      }
    }
    if (validation && validation.warnings && validation.warnings.length > 0) {
      this.vsCodeLogger.debug('Validation warnings:', validation.warnings);
    }

    this.vsCodeLogger.debug('Displaying rendered HTML in webview...');

    // Process React app HTML (all plugins now use React)
    const pluginId = plugin.metadata.id;
    const html = rendered.html;
    const processedHtml = await this.processReactAppHtml(
      html,
      host.getPanel().webview,
      pluginId,
      pluginsReactBuildUri
    );
    if (
      !this.isCurrentRender(ticket) ||
      this.currentHost !== host ||
      this.currentTarget?.renderId !== target.renderId
    ) {
      return false;
    }

    // Log HTML snippet for debugging (first 500 chars)
    this.vsCodeLogger.debug(`HTML preview: ${processedHtml.substring(0, 500)}...`);

    // Pass plugin-declared trusted sources to webview for CSP directive generation
    // Used by plugins that need external CDN resources (e.g., flow/object plugins load Mermaid from cdn.jsdelivr.net)
    // WebviewHost validates and adds these to the Content-Security-Policy header
    // Caller data gets the payload CSP wherever it draws. A file drawn alone keeps the file CSP.
    const drawsPayload =
      target.kind === 'payload' ||
      ('payloadOutcome' in result && result.payloadOutcome?.status === 'applied');
    const trustedSources = this.readTrustedSources(
      metadata,
      drawsPayload ? 'payloadTrustedSources' : 'trustedSources',
      target.kind
    );

    const context: PluginDataResponse['context'] =
      target.kind === 'file'
        ? {
            kind: 'file',
            filePath: target.filePath,
            fileName: this.fileSystem.basename(target.filePath),
          }
        : { kind: 'payload', pluginId: target.pluginId };
    const pluginDataContext: StoredPluginDataContext = {
      data,
      context,
      fileId: target.renderId,
      renderId: target.renderId,
      revision: 0,
      // Vibe-edit (SelectionGraph): reuse the nodes the framework already computed
      // on the VisualizationResult (VisualizationEngine.computeSelectableNodes).
      // Recomputing here would run the parser's getSelectableNodes hook twice.
      selectableNodes,
    };
    const activeVizPaths: string[] = [];
    if (target.kind === 'file') {
      activeVizPaths.push(target.filePath);

      if (plugin?.parser.getVizDependentFilePaths) {
        const dependentPaths = await plugin?.parser?.getVizDependentFilePaths(target.filePath);
        if (dependentPaths) {
          activeVizPaths.push(...dependentPaths);
        }
      }
    }
    if (
      !this.isCurrentRender(ticket) ||
      this.currentHost !== host ||
      this.currentTarget?.renderId !== target.renderId
    ) {
      return false;
    }

    host.showContent(processedHtml, trustedSources);
    this.transition({
      kind: 'paint',
      view: 'pluginContent',
      target,
      host,
      pluginDataContext,
      activeVizPaths,
    });

    // Vibe-edit (SelectionGraph): watch the active visualization's source files
    // for on-disk changes so the panel re-renders automatically after an external
    // edit (e.g. a coding agent applying a vibe-edit). Independent of editor-open
    // state and the autoLoadVisualization setting, both of which the
    // registerListeners handlers depend on and which don't hold for agent-driven
    // file writes. Only file targets have source files to watch; extensionUri and
    // the trigger path are captured now so a later re-render can't read a
    // stale/cleared field.
    if (target.kind === 'file') {
      const extensionUri = this.extensionUriVSCode;
      if (extensionUri) {
        const triggerFilePath = target.filePath;
        // The watcher's event names no path, so a render with dependent files always redraws.
        const watchesOnlyTheFile = activeVizPaths.length === 1;
        this.vizWatcher.watch(activeVizPaths, async () => {
          if (watchesOnlyTheFile) {
            const onDisk = (await this.fileSystem.readFile(triggerFilePath)).data;
            if (onDisk !== undefined && (await this.isParsedText(triggerFilePath, onDisk))) {
              this.vsCodeLogger.debug('Skipped a refresh: the file still holds the parsed text');
              return;
            }
          }
          await this.visualizeAndRender(vscode.Uri.file(triggerFilePath), extensionUri);
        });
      }
    }

    this.trackVisualization(target, pluginId);

    // Clear active path and end session when the host is disposed. Registered once
    // per panel (not per render) so dispose listeners don't stack on the singleton.
    this.registerPanelDisposeHook(host);
    return true;
  }

  /**
   * Process React app HTML: Convert asset paths to webview URIs
   *
   * React apps have separate CSS/JS files that need to be accessible via webview URIs.
   * This method finds asset references and converts them to webview-compatible URIs.
   *
   * @param html HTML content with React asset references
   * @param webview VS Code webview instance
   * @param pluginId Plugin ID from plugin.metadata.id (e.g., 'salesforce.permissionset')
   * @returns HTML with converted asset paths
   * @private
   */
  private async processReactAppHtml(
    html: string,
    webview: vscode.Webview,
    pluginId: string,
    pluginsReactBuildUri?: vscode.Uri
  ): Promise<string> {
    this.vsCodeLogger.debug(`Processing React app HTML for plugin: ${pluginId}`);

    if (!pluginsReactBuildUri) {
      this.vsCodeLogger.warn(
        `Could not find React builds directory for plugin ${pluginId}, skipping asset conversion`
      );
      return html;
    }

    const pluginsBasePath = pluginsReactBuildUri.fsPath; // {PATH_TO_EXTENSION}}/dist/plugins
    // Use pluginId directly (metadata.id matches folder name)
    this.vsCodeLogger.debug(`Converting React asset paths for plugin: ${pluginId}`);
    html = await this.convertReactAssetPaths(
      html,
      webview,
      pluginsBasePath,
      pluginId,
      /<link[^>]*href=["']([^"']+\.css[^"']*)["'][^>]*>/gi,
      'CSS'
    );
    html = await this.convertReactAssetPaths(
      html,
      webview,
      pluginsBasePath,
      pluginId,
      /<script[^>]*src=["']([^"']+\.js[^"']*)["'][^>]*><\/script>/gi,
      'JS'
    );

    // Resolve @dist/ prefixed paths (simpler, maintainable approach)
    html = await this.resolveDistPaths(html, webview);

    return html;
  }

  private readTrustedSources(
    metadata: {
      id: string;
      trustedSources?: TrustedSources;
      payloadTrustedSources?: TrustedSources;
    },
    fieldName: 'trustedSources' | 'payloadTrustedSources',
    sourceKind: RenderTarget['kind']
  ): TrustedSources | undefined {
    const sources = metadata[fieldName];
    if (!sources) {
      return undefined;
    }

    const isHttpsSourceArray = (value: unknown): value is string[] => {
      if (value === undefined) {
        return true;
      }
      if (!Array.isArray(value) || !value.every((entry) => typeof entry === 'string')) {
        return false;
      }
      return value.every((source) => {
        try {
          return new URL(source).protocol === 'https:';
        } catch {
          return false;
        }
      });
    };

    let isValid = false;
    try {
      const record = sources as unknown as Record<string, unknown>;
      const allowedKeys = new Set(['scripts', 'styles', 'connect']);
      isValid =
        typeof sources === 'object' &&
        sources !== null &&
        !Array.isArray(sources) &&
        Object.keys(record).every((key) => allowedKeys.has(key)) &&
        isHttpsSourceArray(record.scripts) &&
        isHttpsSourceArray(record.styles) &&
        isHttpsSourceArray(record.connect);
    } catch {
      // Treat reflection traps and malformed cached values like any other invalid metadata.
    }

    if (!isValid) {
      this.vsCodeLogger.warn(
        `Ignoring invalid ${fieldName} for plugin ${metadata.id}; using the default CSP.`
      );
      this.telemetry.sendEvent(TRUSTED_SOURCES_INVALID_METADATA_EVENT, {
        pluginId: metadata.id,
        sourceKind,
        fieldName,
      });
      return undefined;
    }
    return sources;
  }

  /**
   * Convert React asset paths to webview URIs (shared logic for CSS and JS)
   *
   * @param html HTML content to process
   * @param webview VS Code webview instance
   * @param pluginsBasePath Base path to plugins directory
   * @param pluginId Plugin ID (metadata.id, matches folder name)
   * @param regex Regex pattern to match asset references
   * @param assetType Type of asset ('CSS' or 'JS') for logging
   * @returns HTML with converted asset paths
   * @private
   */
  private async convertReactAssetPaths(
    html: string,
    webview: vscode.Webview,
    pluginsBasePath: string,
    pluginId: string,
    regex: RegExp,
    assetType: 'CSS' | 'JS'
  ): Promise<string> {
    // Find all matches first
    const matches = Array.from(html.matchAll(regex));
    let result = html;

    for (const match of matches) {
      const [fullMatch, assetPath] = match;

      // Skip if already a webview URI or absolute URL
      if (assetPath.startsWith('vscode-webview:') || assetPath.startsWith('http')) {
        continue;
      }

      // Convert relative path to absolute file path
      // Asset paths in React builds are relative to the ui directory (e.g., "./assets/index.css")
      // Assets are in extension/plugins/{pluginId}/ui/ (copied by CopyWebpackPlugin)
      const uiPath = this.resolveAssetPath(assetPath, pluginsBasePath, pluginId);

      // Check if file exists
      const fileExists = await this.fileSystem.exists(uiPath);
      if (!fileExists) {
        this.vsCodeLogger.warn(`React ${assetType} asset file not found: ${uiPath}`);
        continue;
      }

      // Convert to webview URI
      const webviewUri = webview.asWebviewUri(vscode.Uri.file(uiPath));

      this.vsCodeLogger.debug(
        `Converted React ${assetType}: ${assetPath} -> ${webviewUri.toString()}`
      );

      // Replace the asset path in the result
      result = result.replace(fullMatch, fullMatch.replace(assetPath, webviewUri.toString()));
    }

    return result;
  }

  /**
   * Resolve @dist/ paths to webview URIs
   *
   * Simple string replacement - replaces @dist/ with extension dist path.
   * Works for any file in the dist folder.
   *
   * @param html HTML content to process
   * @param webview VS Code webview instance
   * @returns HTML with converted @dist/ paths
   * @private
   */
  private async resolveDistPaths(html: string, webview: vscode.Webview): Promise<string> {
    if (!html.includes('@dist/')) {
      return html;
    }

    if (!this.extensionUriVSCode) {
      this.vsCodeLogger.warn('Extension URI not available, skipping @dist/ resolution');
      return html;
    }

    const distBasePath = this.fileSystem.join(this.extensionUriVSCode.fsPath, 'dist');
    const distBaseWebviewUri = webview.asWebviewUri(vscode.Uri.file(distBasePath));

    this.vsCodeLogger.debug(`Resolving @dist/ paths to: ${distBaseWebviewUri.toString()}`);

    return html.replace(/@dist\//g, `${distBaseWebviewUri.toString()}/`);
  }

  /**
   * Resolve asset path to absolute file system path
   * @param assetPath - Relative or absolute asset path
   * @param pluginsBasePath - Base path to plugins directory
   * @param pluginId - ID of the plugin
   * @returns Resolved absolute file path
   * @private
   */
  private resolveAssetPath(assetPath: string, pluginsBasePath: string, pluginId: string): string {
    const normalizedPath = assetPath.startsWith('./') ? assetPath.substring(2) : assetPath;
    return this.fileSystem.isAbsolute(normalizedPath)
      ? normalizedPath
      : this.fileSystem.join(pluginsBasePath, pluginId, REACT_UI_DIR_NAME, normalizedPath);
  }

  /**
   * Find React builds directory URI in extension
   *
   * Returns the URI to extension/{PLUGINS_DIST_DIR}/plugins/ where React builds are copied by CopyWebpackPlugin.
   * React builds are always copied here during webpack bundling.
   *
   * @returns URI to extension/{PLUGINS_DIST_DIR}/plugins/ directory (React builds location), or undefined if not found
   * @private
   */
  private async findPluginsReactBuildUri(): Promise<vscode.Uri | undefined> {
    if (this.extensionUriVSCode) {
      const pluginsPath = this.fileSystem.join(
        this.extensionUriVSCode.fsPath,
        PLUGINS_DIST_DIR,
        PLUGINS_DIR
      );
      const pathExists = await this.fileSystem.exists(pluginsPath);
      if (pathExists) {
        this.vsCodeLogger.debug(
          `Found React builds in extension/${PLUGINS_DIST_DIR}/${PLUGINS_DIR}/: ${pluginsPath}`
        );
        return vscode.Uri.file(pluginsPath);
      }
    }
    return undefined;
  }
  /**
   * Handle unsupported files by displaying the unsupported template
   * @private
   */
  private async handleUnsupportedFile(host: WebviewHost, filePath: string): Promise<void> {
    host.showUnsupported(this.fileSystem.basename(filePath));
    this.vsCodeLogger.info('Shown unsupported template for file: ' + filePath);
  }

  /**
   * Setup error handling subscription and postMessage handlers
   * @private
   */
  private setupErrorHandling(): void {
    // Subscribe to error events with new multi-subscriber API
    this.errorListenerUnsubscribe = this.getErrorManager().onErrorReported((error: PluginError) => {
      this.handlePluginError(error);
    });
  }

  /**
   * Handle plugin errors reported by the framework or plugins
   * Automatically shows error panel in webview
   * @private
   */
  private handlePluginError(error: PluginError): void {
    const renderId = error.context?.renderId;
    if (typeof renderId !== 'string' || renderId !== this.currentTarget?.renderId) {
      this.vsCodeLogger.debug('Ignoring unattributed or stale plugin error');
      return;
    }

    this.vsCodeLogger.error(`Plugin error [${error.category}]:`, error.message);

    // Automatically show error panel when error is reported
    this.showErrorPanel(error);
  }

  /**
   * Show error panel for the given error
   */
  private showErrorPanel(
    error: PluginError,
    options: { reportPayloadPaintFailure?: boolean } = {}
  ): boolean {
    const host = this.currentHost;
    const target = this.currentTarget;
    const renderId = error.context?.renderId;
    if (!host || !target || renderId !== target.renderId) {
      this.vsCodeLogger.warn('Cannot show error panel: no active visualization');
      return false;
    }

    // Payload retry belongs to the command caller because only it can safely
    // resubmit the original data. Future work: add a host-to-caller callback
    // protocol so callers can react to post-command payload rendering failures.
    const html = ErrorTemplate.generate(error, {
      showRetry: target.kind === 'file',
      showFile: target.kind === 'file',
      showClose: target.kind === 'payload',
    });
    if (this.disposed || this.currentHost !== host || this.currentTarget?.renderId !== renderId) {
      return false;
    }
    try {
      host.showContent(html);
      this.transition({ kind: 'paint', view: 'error', target, host });
      return true;
    } catch (paintError) {
      this.transition({ kind: 'paintFailed' });
      if (target.kind !== 'payload') {
        throw paintError;
      }
      this.vsCodeLogger.error(
        `Failed to display payload error panel (${getSafeErrorName(paintError)}).`
      );
      if (options.reportPayloadPaintFailure !== false) {
        this.telemetry.sendEvent(PayloadTelemetryEvent.DISPLAY_ERROR, {
          pluginId: target.pluginId,
          claimedCallerId: target.claimedCallerId,
          category: ErrorCategory.Rendering,
          phase: 'errorCard',
          reason: 'paint_failed',
        });
      }
      return false;
    }
  }

  /**
   * Setup postMessage handlers for error-related actions
   * @private
   */
  private setupPostMessageHandlers(host: WebviewHost, target: RenderTarget): void {
    // Dispose previous handler to prevent duplicate triggers
    if (this.messageHandlerDisposable) {
      this.messageHandlerDisposable.dispose();
    }

    // One budget per render target, so a misbehaving page cannot flood telemetry
    // and a new render starts fresh.
    const telemetryLimiter = new TelemetryRateLimiter();

    this.messageHandlerDisposable = host.onDidReceiveMessage(async (message) => {
      if (
        !message ||
        message.renderId !== target.renderId ||
        this.currentTarget?.renderId !== target.renderId ||
        this.currentHost !== host
      ) {
        this.vsCodeLogger.debug('Ignoring missing or stale webview message correlation');
        return;
      }

      // Validate message structure
      if (typeof message.type !== 'string') {
        this.vsCodeLogger.warn(`Rejected invalid message: ${String(message.type)}`);
        return;
      }

      switch (message.type) {
        case WebviewMessageType.PLUGIN_ERROR:
          // Error from plugin webview (postMessage from iframe)
          if (
            this.renderState.kind === 'pluginContent' &&
            this.renderState.renderId === target.renderId &&
            this.isPluginErrorPayload(message.payload)
          ) {
            this.handleIframeError(message.payload, target);
          } else {
            this.vsCodeLogger.warn('Rejected malformed plugin error message');
          }
          break;

        case WebviewMessageType.REQUEST_PLUGIN_DATA:
          // Plugin requests data via message passing
          if (
            this.renderState.kind === 'pluginContent' &&
            this.renderState.renderId === target.renderId
          ) {
            this.handlePluginDataRequest(host, target.renderId);
          }
          break;

        case WebviewMessageType.RETRY_VISUALIZATION:
          // Retry visualization
          if (
            target.kind === 'file' &&
            this.renderState.kind === 'error' &&
            this.renderState.renderId === target.renderId
          ) {
            await this.retryVisualization(host, target.filePath);
          }
          break;

        case WebviewMessageType.CLOSE_VISUALIZER:
          if (
            target.kind === 'payload' &&
            this.renderState.kind === 'error' &&
            this.renderState.renderId === target.renderId &&
            this.renderState.host === host
          ) {
            host.dispose();
          }
          break;

        case WebviewMessageType.COPY_STACK_TRACE:
          // Copy stack trace to clipboard
          if (
            this.renderState.kind === 'error' &&
            this.renderState.renderId === target.renderId &&
            typeof message.payload === 'string'
          ) {
            await vscode.env.clipboard.writeText(message.payload);
            vscode.window.showInformationMessage('Stack trace copied to clipboard');
          }
          break;

        case WebviewMessageType.OPEN_SETTINGS:
          // Header bar settings gear (loading, error, or success view)
          this.vsCodeLogger.debug('Opening Metadata Visualizer settings...');
          await vscode.commands.executeCommand('workbench.action.focusFirstEditorGroup');
          await vscode.commands.executeCommand(
            'workbench.action.openSettings',
            VisualizerConfigStore.getSettingsFilterQuery()
          );
          break;

        case WebviewMessageType.SUBMIT_EDIT: {
          // Plugin handed us a vibe-edit request (prompt + selected elements);
          // the VibeEditHost validates it and delivers it to the coding agent.
          if (
            this.renderState.kind !== 'pluginContent' ||
            this.renderState.renderId !== target.renderId ||
            typeof message.requestId !== 'string'
          ) {
            break;
          }
          const selectableNodes = this.currentPluginDataContext?.selectableNodes;
          if (!selectableNodes) {
            this.vsCodeLogger.warn('Rejected SUBMIT_EDIT without a current selection graph');
            // Answer the request so the composer shows its error instead of
            // spinning until the ack timeout.
            void host.postMessage({
              type: WebviewMessageType.SUBMIT_EDIT_RESULT,
              payload: {
                requestId: message.requestId,
                result: {
                  delivered: false,
                  channel: 'none',
                  detail: 'No selection graph is available for the current visualization',
                },
              },
              renderId: target.renderId,
            });
            break;
          }
          // One submit at a time per render: the host can't observe the user's Send
          // click, so this bounds how many agent turns a buggy or compromised
          // plugin bundle can start without waiting for each handoff to settle.
          if (this.submitEditInFlight.has(target.renderId)) {
            this.vsCodeLogger.warn('Rejected SUBMIT_EDIT while another edit is being sent');
            void host.postMessage({
              type: WebviewMessageType.SUBMIT_EDIT_RESULT,
              payload: {
                requestId: message.requestId,
                result: {
                  delivered: false,
                  channel: 'none',
                  detail: 'Another edit is still being sent',
                },
              },
              renderId: target.renderId,
            });
            break;
          }
          // Claim the render before asking Vibes to admit the turn. This prevents
          // duplicate webview messages from causing redundant command submissions.
          this.submitEditInFlight.add(target.renderId);
          let result: Awaited<ReturnType<VibeEditHost['handleSubmitEdit']>>;
          try {
            result = await this.vibeEdit.handleSubmitEdit(
              message.payload,
              selectableNodes,
              () =>
                this.currentTarget?.renderId === target.renderId &&
                this.currentHost === host &&
                this.renderState.kind === 'pluginContent' &&
                this.renderState.renderId === target.renderId
            );
          } finally {
            this.submitEditInFlight.delete(target.renderId);
          }
          if (
            this.currentTarget?.renderId === target.renderId &&
            this.currentHost === host &&
            this.renderState.kind === 'pluginContent'
          ) {
            void host.postMessage({
              type: WebviewMessageType.SUBMIT_EDIT_RESULT,
              payload: { requestId: message.requestId, result },
              renderId: target.renderId,
            });
          }
          break;
        }

        case WebviewMessageType.TELEMETRY_EVENT: {
          // Same guard as PLUGIN_ERROR: only while this render's plugin content is showing.
          if (
            this.renderState.kind !== 'pluginContent' ||
            this.renderState.renderId !== target.renderId
          ) {
            this.vsCodeLogger.debug('Ignored telemetry event outside plugin content');
            break;
          }
          // The relay rate-limits, validates strictly and forwards to the same
          // ITelemetry as every other extension event. Host attribution is added
          // last, so the iframe can never override it.
          const result = relayTelemetryEvent(message.payload, {
            sink: this.telemetry,
            hostProperties: {
              pluginId: this.resolvePluginId(target) ?? 'unknown',
              ...(this.session ? { sessionId: this.session.sessionId } : {}),
            },
            limiter: telemetryLimiter,
          });
          if (result !== 'forwarded') {
            this.vsCodeLogger.debug(`Dropped telemetry event (${result})`);
          }
          break;
        }

        default:
          this.vsCodeLogger.warn(`Rejected unknown message type: ${message.type}`);
          break;
      }
    });
  }

  private isPluginErrorPayload(value: unknown): value is PluginError {
    try {
      if (!value || typeof value !== 'object' || Array.isArray(value)) {
        return false;
      }
      const prototype = Reflect.getPrototypeOf(value);
      if (prototype !== Object.prototype && prototype !== null) {
        return false;
      }
      const candidate = value as {
        category?: unknown;
        message?: unknown;
        stackTrace?: unknown;
        pluginId?: unknown;
        filePath?: unknown;
        context?: unknown;
      };
      const contextPrototype =
        candidate.context && typeof candidate.context === 'object'
          ? Reflect.getPrototypeOf(candidate.context)
          : undefined;
      return (
        typeof candidate.message === 'string' &&
        Object.values(ErrorCategory).includes(candidate.category as ErrorCategory) &&
        (candidate.stackTrace === undefined || typeof candidate.stackTrace === 'string') &&
        (candidate.pluginId === undefined || typeof candidate.pluginId === 'string') &&
        (candidate.filePath === undefined || typeof candidate.filePath === 'string') &&
        (candidate.context === undefined ||
          (candidate.context !== null &&
            typeof candidate.context === 'object' &&
            !Array.isArray(candidate.context) &&
            (contextPrototype === Object.prototype || contextPrototype === null)))
      );
    } catch {
      return false;
    }
  }

  /**
   * Handle plugin data request from webview
   * Sends stored plugin data context via postMessage
   * @private
   */
  private handlePluginDataRequest(host: WebviewHost, renderId: string): void {
    if (
      !this.currentPluginDataContext ||
      this.currentPluginDataContext.renderId !== renderId ||
      this.currentTarget?.renderId !== renderId
    ) {
      // Report error to ErrorManager to show error panel
      const error: PluginError = {
        category: ErrorCategory.Configuration,
        message: 'Plugin data context not available',
        context: {
          reason: 'currentPluginDataContext is null or undefined',
          hint: 'This typically happens when REQUEST_PLUGIN_DATA is sent before visualization completes',
          renderId,
          sourceKind: this.currentTarget?.kind,
        },
      };
      this.getErrorManager().reportError(error, renderId);

      // Send empty response to prevent plugin from hanging
      void host.postMessage({
        type: WebviewMessageType.PLUGIN_DATA_RESPONSE,
        payload: null,
        renderId,
      });
      return;
    }

    // Type guard: we've already checked currentPluginDataContext is not null/undefined
    const pluginDataContext = this.currentPluginDataContext;

    // Send plugin data response
    const response: PluginDataResponse = {
      data: pluginDataContext.data,
      context: pluginDataContext.context,
      fileId: pluginDataContext.fileId,
      revision: pluginDataContext.revision,
      selectableNodes: pluginDataContext.selectableNodes,
    };
    void host.postMessage({
      type: WebviewMessageType.PLUGIN_DATA_RESPONSE,
      payload: response,
      renderId,
    });
  }

  /**
   * The plugin that owns a render target, from host state only: the payload's
   * declared plugin, or the plugin registered for the file. Undefined when no
   * plugin claims the file.
   * @private
   */
  private resolvePluginId(target: RenderTarget): string | undefined {
    return target.kind === 'payload'
      ? target.pluginId
      : this.pluginManager.findVisualizerPluginForFile(target.filePath)?.metadata.id;
  }

  /**
   * Handle error from plugin webview
   * Enriches error with filePath and pluginId from current visualization context.
   * @private
   */
  private handleIframeError(error: PluginError, target: RenderTarget): void {
    if (target.renderId !== this.currentTarget?.renderId) {
      return;
    }
    const attributed: PluginError = {
      ...error,
      context: {
        ...error.context,
        renderId: target.renderId,
        sourceKind: target.kind,
      },
    };
    if (target.kind === 'file') {
      attributed.filePath = target.filePath;
      attributed.pluginId = this.resolvePluginId(target) ?? attributed.pluginId;
    } else {
      delete attributed.filePath;
      attributed.pluginId = target.pluginId;
      this.telemetry.sendEvent(PayloadTelemetryEvent.IFRAME_ERROR, {
        pluginId: target.pluginId,
        claimedCallerId: target.claimedCallerId,
        category: attributed.category,
      });
    }

    this.getErrorManager().reportError(attributed, target.renderId);
  }

  /**
   * Retry visualization after error
   * @private
   */
  private async retryVisualization(host: WebviewHost, filePath: string): Promise<void> {
    this.vsCodeLogger.info('Retrying visualization...');

    // Re-visualize
    const documentUri = vscode.Uri.file(filePath);
    if (this.extensionUriVSCode) {
      await this.visualizeAndRender(
        documentUri,
        this.extensionUriVSCode,
        VisualizationMode.PRO_CODE,
        undefined,
        'retry'
      );
    }
  }

  /**
   * Close visualizer panel
   */
  closeVisualizerPanel(): void {
    const host = WebviewHost.currentPanel;
    if (host) {
      host.dispose();
    }
  }

  // --- Session Tracking ---

  private startSession(target: RenderTarget): void {
    // A genuinely new edit session begins here (fresh visualizer panel), so drop
    // any conversationId the vibe-edit bridge was reusing — the next edit should
    // start a fresh Agentforce Vibes conversation rather than continue the old one.
    this.vibeEdit.resetConversation();
    try {
      const filePath = target.kind === 'file' ? target.filePath : undefined;
      const fileExtension = filePath ? this.fileSystem.extname(filePath) || 'unknown' : 'none';
      const plugin =
        target.kind === 'file'
          ? this.pluginManager.findVisualizerPluginForFile(target.filePath)
          : this.pluginManager.getVisualizerPluginById(target.pluginId);
      const pluginId = plugin?.metadata.id ?? 'unknown';
      const metadataType = plugin?.metadata.name ?? 'unknown';
      const autoLoad = this.configStore.get<boolean>('autoLoadVisualization', false);

      this.session = {
        sessionId: generateSessionId(),
        startTime: Date.now(),
        currentSourceKind: target.kind,
        currentFilePath: filePath,
        currentFileExtension: fileExtension,
        currentPluginId: pluginId,
        currentFileStartTime: Date.now(),
        filesVisualized: new Set(filePath ? [filePath] : []),
        payloadsVisualized: 0,
      };

      this.telemetry.sendEvent('session.started', {
        sessionId: this.session.sessionId,
        sourceKind: target.kind,
        ...(target.kind === 'file' ? { fileExtension } : {}),
        metadataType,
        pluginId,
        autoLoadVisualization: String(autoLoad ?? false),
      });
    } catch (error) {
      this.vsCodeLogger.warn('[Telemetry] Failed to send session.started event:', error);
    }
  }

  private endSession(endReason: 'panelClosed' | 'extensionDeactivated'): void {
    if (!this.session) {
      return;
    }
    try {
      this.telemetry.sendEvent(
        'session.ended',
        {
          sessionId: this.session.sessionId,
          endReason,
        },
        {
          sessionDurationMs: Date.now() - this.session.startTime,
          filesVisualized: this.session.filesVisualized.size,
          payloadsVisualized: this.session.payloadsVisualized,
        }
      );
    } catch (error) {
      this.vsCodeLogger.warn('[Telemetry] Failed to send session.ended event:', error);
    }
    this.session = undefined;
    this.panelMoveTracked = false;
  }

  private trackPanelLayout(host: WebviewHost): void {
    this.panelLayoutTimer = undefined;
    if (this.panelMoveTracked || this.disposed || this.currentHost !== host) {
      return;
    }
    this.panelMoveTracked = true;

    try {
      let previousColumn = host.getPanel().viewColumn;

      host.getPanel().onDidChangeViewState((e) => {
        try {
          const newColumn = e.webviewPanel.viewColumn;
          if (previousColumn && newColumn && newColumn !== previousColumn) {
            const nonEmptyGroups = vscode.window.tabGroups.all.filter(
              (g) => g.tabs.length > 0
            ).length;
            this.telemetry.sendEvent('panel.moved', {
              sessionId: this.session?.sessionId ?? 'unknown',
              fromColumn: String(previousColumn),
              toColumn: String(newColumn),
              totalEditorGroups: String(nonEmptyGroups),
            });
            previousColumn = newColumn;
          }
        } catch (error) {
          this.vsCodeLogger.warn('[Telemetry] Failed to send panel.moved event:', error);
        }
      });
    } catch (error) {
      this.vsCodeLogger.warn('[Telemetry] Failed to setup panel layout tracking:', error);
    }
  }

  private schedulePanelLayoutTracking(host: WebviewHost): void {
    if (this.panelMoveTracked || this.panelLayoutTimer || this.disposed) {
      return;
    }
    this.panelLayoutTimer = setTimeout(() => this.trackPanelLayout(host), 200);
  }

  private trackVisualization(target: RenderTarget, pluginId: string): void {
    if (!this.session) {
      return;
    }
    try {
      if (target.kind === 'payload') {
        this.session.payloadsVisualized += 1;
        this.session.currentSourceKind = 'payload';
        this.session.currentFilePath = undefined;
        this.session.currentFileExtension = 'none';
        this.session.currentPluginId = pluginId;
        this.session.currentFileStartTime = Date.now();
        return;
      }

      const filePath = target.filePath;
      const fileExtension = this.fileSystem.extname(filePath) || 'unknown';
      const isFileSwitch =
        this.session.currentSourceKind !== 'file' || this.session.currentFilePath !== filePath;
      if (isFileSwitch) {
        this.telemetry.sendEvent(
          'session.fileSwitch',
          {
            sessionId: this.session.sessionId,
            previousFileExtension: this.session.currentFileExtension,
            newFileExtension: fileExtension,
            previousPluginId: this.session.currentPluginId,
            newPluginId: pluginId,
          },
          {
            timeOnPreviousFileMs: Date.now() - this.session.currentFileStartTime,
          }
        );

        this.session.currentFilePath = filePath;
        this.session.currentSourceKind = 'file';
        this.session.currentFileExtension = fileExtension;
        this.session.currentPluginId = pluginId;
        this.session.currentFileStartTime = Date.now();
      }
      this.session.filesVisualized.add(filePath);
    } catch (error) {
      this.vsCodeLogger.warn('[Telemetry] Failed to track file visualized:', error);
    }
  }

  /**
   * Dispose resources
   */
  override dispose(): void {
    if (this.disposed) {
      return;
    }
    this.disposed = true;
    if (this.currentTicket) {
      this.currentTicket.invalidatedBy = 'disposed';
    }
    this.vizWatcher.dispose();
    this.generation += 1;
    if (this.panelLayoutTimer) {
      clearTimeout(this.panelLayoutTimer);
      this.panelLayoutTimer = undefined;
    }
    this.endSession('extensionDeactivated');
    const host = this.currentHost;
    this.disposeHookAttachedFor = undefined;
    this.messageHandlerDisposable?.dispose();
    this.messageHandlerDisposable = undefined;
    this.errorListenerUnsubscribe?.();
    this.errorListenerUnsubscribe = undefined;
    this.currentHost = undefined;
    this.transition({ kind: 'clear' });
    host?.dispose();
    super.dispose();
  }
}
