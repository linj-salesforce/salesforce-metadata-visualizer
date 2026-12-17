/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import {
  IPlatformContext,
  ValidationResult,
  REACT_UI_DIR_NAME,
  ILogger,
  ITelemetry,
  PluginError,
  ErrorCategory,
  ErrorBuilder,
  MetadataFileInfo,
  type SelectableNode,
} from '@salesforce/metadata-core-sdk';
import { PluginManager } from './PluginManager.js';
import { VersionInfoService } from './VersionInfoService.js';
import { HtmlVizGenerator } from './HtmlVizGenerator.js';
import { ErrorManager } from './ErrorManager.js';
import { RegisteredPlugin } from './types.js';

/** Cached set of valid ErrorCategory values for O(1) lookup. */
const ERROR_CATEGORY_VALUES = new Set<string>(Object.values(ErrorCategory));

function isPlainObject(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

/**
 * Coerce a raw `extractMetadataInfo` field into a trimmed string, an empty
 * string (whitespace-only input), or `null` when the value has the wrong type.
 *
 * Returning `''` rather than `null` for whitespace-only input lets callers
 * distinguish "plugin gave a value but it's empty" (drop silently) from
 * "plugin gave a wrong-typed value" (warn).
 */
function pickLabelString(value: unknown): string | null {
  if (value === undefined) {
    return '';
  }
  if (typeof value !== 'string') {
    return null;
  }
  return value.trim();
}

/**
 * Rendered content
 */
export interface RenderedContent {
  /** Complete HTML document */
  html: string;
}

/** Fields shared by file-backed and in-memory visualization results. */
interface BaseVisualizationResult<T> {
  /** The plugin that handled the visualization */
  plugin: RegisteredPlugin<T>;
  /** The data that draws */
  data: T;
  /** Validation result (if validation was performed) */
  validation?: ValidationResult;
  /** Required: Rendered content (always present) */
  rendered: RenderedContent;
  /**
   * SelectionGraph (vibe-edit): the flat, normalized selectable nodes for this
   * file, produced by the plugin parser's optional `getSelectableNodes(data)`.
   * The framework is the platform-agnostic producer, so hosts get nodes from
   * one seam and decide whether their feature gates allow exposing them on
   * `PLUGIN_DATA_RESPONSE.selectableNodes`. Absent when the parser doesn't opt
   * into the SelectionGraph path. A host/SPA that gates vibe-edit off drops the
   * field downstream, so its absence is the feature-off signal the plugin's
   * `useVibeEdit` degrades on.
   */
  selectableNodes?: SelectableNode[];
}

/**
 * What happened to the payload sent with a File render. A payload never fails the render.
 * - `applied`: `result.data` is what the parser's `parseContentWithFile` hook returned.
 * - `unsupported`: the parser has no `parseContentWithFile` hook. `result.data` is the file.
 * - `rejected`: the hook threw or returned no data. `result.data` is the file.
 */
export type FilePayloadOutcome =
  | { status: 'applied' }
  | { status: 'unsupported' }
  | { status: 'rejected' };

/** Result produced by the production file-backed visualization path. */
export interface FileVisualizationResult<T = unknown> extends BaseVisualizationResult<T> {
  source: { kind: 'file'; filePath: string };
  /** Extended metadata information is meaningful only for file-backed metadata. */
  metadata?: MetadataFileInfo;
  /** Absent when the caller sent no payload. */
  payloadOutcome?: FilePayloadOutcome;
}

/** Result produced by the by-id in-memory payload path. */
export interface PayloadVisualizationResult<T = unknown> extends BaseVisualizationResult<T> {
  source: { kind: 'payload'; pluginId: string };
}

/** Discriminated result contract shared by platform adapters. */
export type VisualizationResult<T = unknown> =
  | FileVisualizationResult<T>
  | PayloadVisualizationResult<T>;

/** In-band outcome for an in-memory visualization request. */
export type VisualizeDataOutcome<T = unknown> =
  | { result: PayloadVisualizationResult<T>; error: null }
  | { result: null; error: PluginError };

export interface ParsedPayloadData<T = unknown> {
  plugin: RegisteredPlugin<T>;
  data: T;
  validation?: ValidationResult;
  source: { kind: 'payload'; pluginId: string };
  selectableNodes?: SelectableNode[];
}

export type ParseAndValidateDataOutcome<T = unknown> =
  | { result: ParsedPayloadData<T>; error: null }
  | { result: null; error: PluginError };

/**
 * Main visualization engine
 *
 * Orchestrates the visualization process using registered plugins.
 * This is the main entry point for generating visualizations.
 */
export class VisualizationEngine {
  private context: IPlatformContext;
  protected pluginManager: PluginManager;
  private logger: ILogger;
  private versionInfoService: VersionInfoService;
  private errorManager: ErrorManager;
  private readonly htmlVizGenerator: HtmlVizGenerator;

  constructor(context: IPlatformContext, pluginManager: PluginManager) {
    this.context = context;
    this.pluginManager = pluginManager;
    this.logger = this.context.logger.createChild('VisualizationEngine');

    this.versionInfoService = new VersionInfoService(context.fileSystem);
    this.errorManager = new ErrorManager();
    this.htmlVizGenerator = new HtmlVizGenerator(context.fileSystem);

    this.logger.info('VisualizationEngine initialized');
  }

  /**
   * Get the plugin manager instance
   */
  getPluginManager(): PluginManager {
    return this.pluginManager;
  }

  /**
   * Visualize and render a metadata file
   *
   * Orchestrates the complete visualization lifecycle:
   * 1. Plugin discovery
   * 2. Parsing
   * 3. Validation
   * 4. Rendering
   *
   * Errors are reported to ErrorManager and handled via the platform-registered callback.
   * Does not throw errors - returns result with success flag.
   *
   * @param filePath - Path to metadata file
   * @param options.payload - Optional payload for this render only, passed with
   *   the parsed file to the parser's `parseContentWithFile` hook. Its outcome is
   *   returned in-band and never reported to ErrorManager, so a bad payload cannot
   *   hide the file.
   * @returns Complete visualization result (success or failure)
   */
  async visualize<T = unknown>(
    filePath: string,
    invocationId?: string,
    options?: { payload?: unknown }
  ): Promise<FileVisualizationResult<T> | null> {
    const telemetry = this.context.telemetry.createChild({ component: 'VisualizationEngine' });
    const fileExtension = this.context.fileSystem.extname(filePath) || 'unknown';

    const span = telemetry.startSpan('visualization', { fileExtension });
    let pluginId = 'unknown';

    try {
      this.logger.info(`Visualizing: ${filePath}`);

      // 1. Find plugin
      const plugin = this.pluginManager.findVisualizerPluginForFile(filePath);
      if (!plugin) {
        this.logger.warn(`No visualizer plugin found to handle: ${filePath}`);
        span.setAttribute('errorPhase', 'pluginDiscovery');
        span.recordError(new Error('No plugin found'));

        // Report to error manager but don't throw
        this.reportVisualizationError(
          new Error(`No visualizer plugin available for file: ${filePath}`),
          ErrorCategory.Configuration,
          pluginId,
          filePath,
          invocationId
        );
        return null;
      }

      pluginId = plugin.metadata.id;
      const pluginName = plugin.metadata.name;

      span.setAttribute('pluginId', pluginId);
      span.setAttribute('pluginName', pluginName);

      this.logger.info(`Using plugin: ${pluginName} (${pluginId})`);

      // 2. Collect version information from project configuration
      this.logger.debug('Collecting version information...');
      const versionInfo = await this.versionInfoService.collectVersionInfo(filePath);

      // 3. Parse the metadata file (version info always provided)
      this.logger.debug('Parsing metadata...');
      const fileData = await telemetry.withSpan(
        'visualization.parse',
        async (parseSpan) => {
          parseSpan.setAttribute('pluginId', pluginId);
          return plugin.parser.parse(filePath, versionInfo);
        },
        { pluginId }
      );

      // 3b. Resolve display labels from the parser's already-parsed output via
      // the optional `extractMetadataInfo` hook. Plugins that don't implement
      // the hook simply produce no metadata — the framework no longer does a
      // second file read.
      const metadata = this.extractMetadataInfoFromParser(plugin, fileData);

      // 3c. SelectionGraph (vibe-edit): project the parsed data into normalized
      // selectable nodes if the parser opts in via `getSelectableNodes()`. This
      // is the single, platform-agnostic producer. Hosts read nodes from the
      // returned result and decide whether their feature gates allow exposing
      // them. A throwing or absent hook simply yields no nodes (feature stays
      // off) rather than failing the whole visualization.
      const selectableNodes = this.computeSelectableNodes(plugin, fileData);

      // 4. Validate if validator is provided
      let validation: ValidationResult | undefined;
      if (plugin.parser.validate) {
        this.logger.debug('Validating parsed data...');
        validation = plugin.parser.validate(fileData);
        if (!validation.valid && validation.errors.length > 0) {
          this.logger.error('Validation errors found:', validation.errors);
          span.setAttribute('hasValidationErrors', 'true');
          span.recordError(new Error(`Validation failed: ${validation.errors.join(', ')}`));

          // Report to error manager but don't throw
          this.reportVisualizationError(
            new Error(`Validation failed: ${validation.errors.join(', ')}`),
            ErrorCategory.Validation,
            pluginId,
            filePath,
            invocationId
          );
          return null;
        }
        if (validation.warnings && validation.warnings.length > 0) {
          this.logger.debug('Validation warnings:', validation.warnings);
          span.setAttribute('hasValidationWarnings', 'true');
        }
      }

      // 4b. Combine the caller's payload with the file when one was sent.
      const combined =
        options?.payload === undefined
          ? undefined
          : await this.combineWithPayload(plugin, options.payload, fileData);
      const data = combined ? combined.data : fileData;

      // 5. Render visualization
      this.logger.debug('Rendering visualization...');
      const rendered = await this.renderVisualization(plugin, data);

      this.logger.success('Metadata parsed, validated, and rendered successfully');
      span.setAttribute('hasValidationErrors', 'false');

      // 7. Return complete result
      return {
        // findVisualizerPluginForFile is a by-path lookup that returns the untyped
        // RegisteredPlugin<unknown>; RegisteredPlugin is invariant in its data type,
        // so this assertion is required here (unlike visualizeData, whose by-id
        // getVisualizerPluginById<T> already yields RegisteredPlugin<T>).
        plugin: plugin as RegisteredPlugin<T>,
        data: data as T,
        validation,
        source: { kind: 'file', filePath },
        rendered,
        metadata: metadata || undefined,
        selectableNodes,
        ...(combined && { payloadOutcome: combined.outcome }),
      };
    } catch (error) {
      this.logger.error(`Failed to visualize ${filePath}:`, error);
      span.setAttribute('errorPhase', 'visualize');
      span.recordError(error);

      // Report error to error manager (don't re-throw)
      // Use Rendering category for catch-all errors during visualization
      this.reportVisualizationError(
        error,
        ErrorCategory.Rendering,
        pluginId,
        filePath,
        invocationId
      );

      // Send exception telemetry for error aggregation
      telemetry.sendException('visualization.error', error, {
        pluginId,
        errorPhase: 'visualize',
      });

      return null;
    } finally {
      span.end();
    }
  }

  /**
   * Visualize an in-memory payload, selecting the plugin by id.
   *
   * The by-id, in-memory sibling of {@link visualize}: instead of discovering a
   * plugin from a file path and reading the file from disk, the caller names the
   * plugin explicitly and hands over the already-in-hand payload. The plugin's
   * optional `parseContent(raw)` hook turns that payload into the same parsed
   * data `parse()` would have produced, and the identical validate → render tail
   * runs afterward. No synthetic file path is introduced: successful results
   * identify their source as `{ kind: 'payload', pluginId }`.
   *
   * Failures are returned in-band as a phase-specific {@link PluginError}. The
   * outcome always has exactly one non-null member, allowing extension command
   * boundaries to return failures without throwing across process boundaries.
   *
   * @param raw - The in-memory payload to visualize
   * @param pluginId - Id of the plugin that should handle the payload
   * @returns An outcome containing either a result or an error
   */
  async visualizeData<T = unknown>(
    raw: unknown,
    pluginId: string,
    invocationId?: string
  ): Promise<VisualizeDataOutcome<T>> {
    const telemetry = this.context.telemetry.createChild({ component: 'VisualizationEngine' });
    const span = telemetry.startSpan('visualization.data', { pluginId });
    this.logger.info(`Visualizing in-memory payload with plugin: ${pluginId}`);
    try {
      const prepared = await this.parseAndValidateData<T>(raw, pluginId);
      if (prepared.error) {
        return this.reportPayloadFailure<T>(
          prepared.error,
          pluginId,
          span,
          telemetry,
          invocationId
        );
      }

      const { plugin, data, validation, source, selectableNodes } = prepared.result;
      let rendered: RenderedContent;
      try {
        rendered = await this.renderVisualization(plugin, data);
      } catch (caught) {
        const error = this.toPluginError(caught, ErrorCategory.Rendering, pluginId, 'rendering');
        return this.reportPayloadFailure<T>(error, pluginId, span, telemetry, invocationId);
      }
      span.setAttribute('status', 'success');
      return {
        result: {
          plugin,
          data,
          validation,
          source,
          rendered,
          selectableNodes,
        },
        error: null,
      };
    } finally {
      span.end();
    }
  }

  /**
   * Parse and validate an in-memory payload by plugin id without rendering or
   * reporting to ErrorManager. Platform update paths use this side-effect-free
   * seam so a rejected update cannot replace the mounted view with an error.
   */
  async parseAndValidateData<T = unknown>(
    raw: unknown,
    pluginId: string
  ): Promise<ParseAndValidateDataOutcome<T>> {
    let phase = 'configuration';
    try {
      const plugin = this.pluginManager.getVisualizerPluginById<T>(pluginId);
      if (!plugin) {
        return {
          result: null,
          error: this.createPayloadError(
            ErrorCategory.Configuration,
            'No visualizer plugin is registered for the requested id.',
            pluginId,
            phase
          ),
        };
      }
      if (!plugin.metadata.payloadOnly || typeof plugin.parser.parseContent !== 'function') {
        return {
          result: null,
          error: this.createPayloadError(
            ErrorCategory.Configuration,
            'The requested plugin does not support in-memory rendering.',
            pluginId,
            phase
          ),
        };
      }

      phase = 'parsing';
      this.logger.debug('Parsing in-memory payload...');
      const data = await plugin.parser.parseContent(raw);
      const selectableNodes = this.computeSelectableNodes(plugin, data);

      phase = 'validation';
      let validation: ValidationResult | undefined;
      if (plugin.parser.validate) {
        validation = plugin.parser.validate(data);
        if (!validation.valid) {
          return {
            result: null,
            error: this.createPayloadError(
              ErrorCategory.Validation,
              'The payload failed plugin validation.',
              pluginId,
              phase
            ),
          };
        }
      }

      return {
        result: {
          plugin,
          data,
          validation,
          source: { kind: 'payload', pluginId },
          selectableNodes,
        },
        error: null,
      };
    } catch (caught) {
      const category =
        phase === 'parsing'
          ? ErrorCategory.Parsing
          : phase === 'validation'
            ? ErrorCategory.Validation
            : ErrorCategory.Configuration;
      return { result: null, error: this.toPluginError(caught, category, pluginId, phase) };
    }
  }

  private reportPayloadFailure<T>(
    reported: PluginError,
    pluginId: string,
    span: ReturnType<ITelemetry['startSpan']>,
    telemetry: ITelemetry,
    invocationId?: string
  ): VisualizeDataOutcome<T> {
    const phase = typeof reported.context?.phase === 'string' ? reported.context.phase : 'unknown';
    const error: PluginError = {
      ...reported,
      context: { ...reported.context, renderId: invocationId },
    };
    this.errorManager.reportError(error, invocationId);
    span.setAttribute('status', 'error');
    span.setAttribute('errorPhase', phase);
    span.recordError(new Error('In-memory visualization failed.'));
    telemetry.sendEvent('visualization.data.failed', {
      pluginId,
      errorPhase: phase,
      category: error.category,
    });
    return { result: null, error };
  }

  private createPayloadError(
    category: ErrorCategory,
    message: string,
    pluginId: string,
    phase: string
  ): PluginError {
    return {
      category,
      message,
      pluginId,
      context: { phase, sourceKind: 'payload' },
    };
  }

  private toPluginError(
    caught: unknown,
    category: ErrorCategory,
    pluginId: string,
    phase: string,
    invocationId?: string
  ): PluginError {
    if (this.isPluginError(caught)) {
      return {
        ...caught,
        category,
        pluginId: caught.pluginId ?? pluginId,
        context: { ...caught.context, phase, sourceKind: 'payload', renderId: invocationId },
      };
    }
    return {
      ...ErrorBuilder.fromError(category, caught).build(),
      pluginId,
      context: { phase, sourceKind: 'payload', renderId: invocationId },
    };
  }

  /**
   * Render visualization
   *
   * Framework auto detects React plugins build artifacts.
   *
   * @private
   */
  private async renderVisualization<T>(
    plugin: RegisteredPlugin<T>,
    _data: T
  ): Promise<RenderedContent> {
    try {
      const pluginId = plugin.metadata.id;
      this.logger.debug(`Auto-detecting React plugin: ${pluginId}`);

      const html = await this.processReactRendering({
        pluginId,
      });

      return {
        html,
      };
    } catch (error) {
      this.logger.error('Error rendering visualization:', error);
      throw error;
    }
  }

  /**
   * Check if a file can be visualized
   */
  canVisualize(filePath: string): boolean {
    return this.pluginManager.isSupportedFileForVisualization(filePath);
  }

  /**
   * Get supported file patterns
   */
  getSupportedFilePatterns(): string[] {
    return this.pluginManager.getSupportedFilePatterns();
  }

  /**
   * Process React rendering
   *
   * Constructs React build path using base path from platform context.
   * Framework builds path: {reactBuildsBasePath}/{directoryName}/ui/
   * Note: Uses directory name (extracted from metadata ID) to match build output structure.
   */
  private async processReactRendering(params: { pluginId: string }): Promise<string> {
    const { pluginId } = params;
    // Use pluginId directly (metadata.id matches folder name)
    const reactBuildPath = this.context.fileSystem.join(
      this.context.reactBuildsBasePath,
      pluginId,
      REACT_UI_DIR_NAME
    );

    // Validate that build directory exists
    if (!(await this.context.fileSystem.exists(reactBuildPath))) {
      throw ErrorBuilder.create()
        .category(ErrorCategory.Configuration)
        .message(
          `React build directory not found for plugin "${pluginId}": ${reactBuildPath}. ` +
            `Ensure React app is built and copied to the expected location.`
        )
        .build();
    }

    const indexPath = this.context.fileSystem.join(reactBuildPath, 'index.html');
    if (!(await this.context.fileSystem.exists(indexPath))) {
      throw ErrorBuilder.create()
        .category(ErrorCategory.Configuration)
        .message(
          `React build index.html not found: ${indexPath}. ` +
            `Ensure React app build output includes index.html`
        )
        .build();
    }

    this.logger.debug(`Resolved React build path: ${reactBuildPath}`);

    return this.htmlVizGenerator.generate({
      buildDir: reactBuildPath,
      pluginId,
    });
  }

  /**
   * Derive `MetadataFileInfo` from the parser's already-parsed output.
   *
   * Returns the parser's result when its optional `extractMetadataInfo` hook
   * yields a non-empty info, otherwise `null`. Plugin hooks that throw — or
   * return malformed values (non-string fields, etc.) — are downgraded to a
   * warn log + null so visualization is never blocked by label-extraction
   * issues. Empty / whitespace-only labels are normalized to `undefined`.
   *
   * @private
   */
  private extractMetadataInfoFromParser<T>(
    plugin: RegisteredPlugin<T>,
    data: T
  ): MetadataFileInfo | null {
    const parser = plugin.parser.extractMetadataInfo;
    if (!parser) {
      return null;
    }
    let raw: unknown;
    try {
      raw = parser.call(plugin.parser, data);
    } catch (error) {
      this.logger.warn(
        `Plugin ${plugin.metadata.id} extractMetadataInfo threw; metadata will be undefined`,
        error
      );
      return null;
    }
    return this.normalizeMetadataInfo(plugin.metadata.id, raw);
  }

  /**
   * SelectionGraph (vibe-edit): project the parser's already-parsed output into
   * normalized `SelectableNode[]` via its optional `getSelectableNodes()` hook.
   *
   * Returns `undefined` when the parser doesn't opt in (so the result field is
   * simply omitted and vibe-edit stays off downstream). A hook that throws is
   * downgraded to a warn log + `undefined` so a selection-graph bug never blocks
   * the visualization itself. This is the single platform-agnostic producer —
   * both the VS Code host and the web/App Studio path consume the result.
   *
   * @private
   */
  private computeSelectableNodes<T>(
    plugin: RegisteredPlugin<T>,
    data: T
  ): SelectableNode[] | undefined {
    const getNodes = plugin.parser.getSelectableNodes;
    if (!getNodes) {
      return undefined;
    }
    try {
      return getNodes.call(plugin.parser, data);
    } catch (error) {
      this.logger.warn(
        `Plugin ${plugin.metadata.id} getSelectableNodes threw; selection graph will be unavailable`,
        error
      );
      return undefined;
    }
  }

  /**
   * Run the parser's optional `parseContentWithFile` hook on a host payload and
   * the parsed file. A hook that throws or returns no data rejects only the
   * payload, so the file still draws. `validate` is not run on the result.
   *
   * @private
   */
  private async combineWithPayload<T>(
    plugin: RegisteredPlugin<T>,
    raw: unknown,
    file: T
  ): Promise<{ data: T; outcome: FilePayloadOutcome }> {
    const combine = plugin.parser.parseContentWithFile;
    if (!combine) {
      return { data: file, outcome: { status: 'unsupported' } };
    }
    let reason: 'threw' | 'returned no data';
    try {
      const data = await combine.call(plugin.parser, raw, file);
      if (data !== null && data !== undefined) {
        return { data, outcome: { status: 'applied' } };
      }
      reason = 'returned no data';
    } catch {
      // The log names the reason only: the payload and the error message can carry customer content.
      reason = 'threw';
    }
    this.logger.warn(`Plugin ${plugin.metadata.id} rejected the payload (${reason})`);
    return { data: file, outcome: { status: 'rejected' } };
  }

  /**
   * Validate and normalize a value returned by an `extractMetadataInfo` hook.
   *
   * Plugins are typed against `MetadataFileInfo`, but JS plugins or future
   * shape drift could return non-string fields. Anything other than a plain
   * object with optional string `label` / `pluralLabel` is rejected; whitespace-
   * only strings collapse to `undefined`; empty results return `null`.
   */
  private normalizeMetadataInfo(pluginId: string, raw: unknown): MetadataFileInfo | null {
    if (raw === null || raw === undefined) {
      return null;
    }
    if (!isPlainObject(raw)) {
      this.logger.warn(`Plugin ${pluginId} extractMetadataInfo returned non-object; ignoring`, raw);
      return null;
    }
    const label = pickLabelString(raw.label);
    const pluralLabel = pickLabelString(raw.pluralLabel);
    if (raw.label !== undefined && label === null) {
      this.logger.warn(
        `Plugin ${pluginId} extractMetadataInfo returned non-string label; ignoring`,
        raw.label
      );
    }
    if (raw.pluralLabel !== undefined && pluralLabel === null) {
      this.logger.warn(
        `Plugin ${pluginId} extractMetadataInfo returned non-string pluralLabel; ignoring`,
        raw.pluralLabel
      );
    }
    if (!label && !pluralLabel) {
      return null;
    }
    return {
      label: label || undefined,
      pluralLabel: pluralLabel || undefined,
    };
  }

  /**
   * Get the error manager instance
   *
   * Allows platform-specific implementations to access and subscribe to errors.
   *
   * @returns The ErrorManager instance
   */
  getErrorManager(): ErrorManager {
    return this.errorManager;
  }

  /**
   * Report a visualization error to the error manager
   *
   * Converts caught exceptions into structured PluginError objects.
   * If the error is already a PluginError, enriches it with additional context.
   *
   * @private
   */
  private reportVisualizationError(
    error: unknown,
    category: ErrorCategory,
    pluginId: string,
    filePath: string,
    invocationId?: string
  ): void {
    let pluginError: PluginError;

    // Check if error is already a PluginError (thrown by plugin parser)
    if (this.isPluginError(error)) {
      // Use the existing PluginError and enrich with framework context
      pluginError = {
        ...error,
        pluginId: error.pluginId || pluginId,
        filePath: error.filePath || filePath,
        context: { ...error.context, renderId: invocationId },
      };
    } else {
      // Create new PluginError using ErrorBuilder with explicit category
      pluginError = ErrorBuilder.fromError(category, error).build();

      // Enrich with framework context
      pluginError.pluginId = pluginId;
      pluginError.filePath = filePath;
      pluginError.context = { ...pluginError.context, renderId: invocationId };
    }

    this.errorManager.reportError(pluginError, invocationId);
  }

  /**
   * Check if an error is a PluginError with valid shape and constrained category.
   * Category must be a defined ErrorCategory; message must be a string.
   * Optional stackTrace (string) and context (plain object) are validated only when present.
   *
   * @private
   */
  private isPluginError(error: unknown): error is PluginError {
    if (!isPlainObject(error)) {
      return false;
    }
    const { category, message, stackTrace, context } = error;
    if (typeof category !== 'string' || !ERROR_CATEGORY_VALUES.has(category)) {
      return false;
    }
    if (typeof message !== 'string') {
      return false;
    }
    if (stackTrace !== undefined && typeof stackTrace !== 'string') {
      return false;
    }
    // context is optional; when present it must be a plain object
    if (context !== undefined && !isPlainObject(context)) {
      return false;
    }
    return true;
  }

  /**
   * Dispose resources
   */
  dispose(): void {
    this.errorManager.dispose();
    this.logger.info('VisualizationEngine disposed');
  }
}
