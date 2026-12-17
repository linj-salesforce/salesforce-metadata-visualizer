/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import { ValidationResult } from '../types/ValidationResult.js';
import { VersionInfo } from '../types/VersionInfo.js';
import { MetadataFileInfo } from '../types/MetadataFileInfo.js';
import { IPlatformContext } from '../../abstractions/core/IPlatformContext.js';
import { SelectableNode } from '../types/SelectableNode.js';

/**
 * Contract for parsing metadata files
 *
 * Parsers extract structured data from metadata files (XML, JSON, etc.)
 * and optionally validate the parsed data.
 */
export interface IMetadataParser<TData> {
  /**
   * Parse a single metadata file
   *
   * @param filePath - Path to the metadata file
   * @param versionInfo - Version information resolved by framework
   * @returns Parsed data structure
   */
  parse(filePath: string, versionInfo: VersionInfo): Promise<TData>;

  /**
   * Parse an in-memory payload directly, without reading from disk.
   *
   * Optional in-memory sibling of {@link parse}. When implemented, it enables
   * by-id in-memory rendering: a host that already holds the structured payload
   * (e.g. a typed object pushed by another extension) can have it visualized
   * without first materializing a temp file. The framework routes to this hook
   * from `VisualizationEngine.visualizeData(raw, pluginId)` when a plugin is
   * selected by id rather than by file path.
   *
   * Parsers that only ever read from disk omit this hook; nothing breaks — the
   * by-id in-memory path simply reports that the plugin does not support it.
   *
   * @param raw - The in-memory payload to parse (shape validated by the parser)
   * @returns Parsed data structure (or a promise of it)
   */
  parseContent?(raw: unknown): Promise<TData> | TData;

  /**
   * Validate the parsed data
   *
   * Optional hook for validating parsed data. If validation errors are found,
   * the framework will stop processing and show the error.
   *
   * @param data - Parsed data to validate
   * @returns Validation result with errors and warnings
   */
  validate?(data: TData): ValidationResult;

  /**
   * Combine an in-memory payload with a parsed file. Called only for a File render
   * that a host sent with a payload.
   *
   * Return the data to draw. The plugin decides how the payload and the file
   * combine. Return a new value and leave `file` unchanged.
   *
   * Throw to reject the payload. The file then draws without it, as it does when
   * this hook is missing or returns `null` or `undefined`. The framework does not
   * run {@link validate} on the returned value. Call it here if the result needs
   * it. The payload lasts one parse. Any later parse of the file draws it alone.
   *
   * Labels ({@link extractMetadataInfo}), vibe edit's selectable nodes and the
   * render's `validation` result all come from `file`, not from the returned value.
   *
   * Runs in the host process, with no timeout. Check the shape of `raw` before use.
   *
   * @param raw - The payload from the host (shape defined and checked by the plugin)
   * @param file - Data returned by `parse()` for the file being drawn
   * @returns The data to draw (or a promise of it)
   */
  parseContentWithFile?(raw: unknown, file: TData): Promise<TData> | TData;

  /**
   * Get visualization-dependent file paths
   *
   * Optional hook that returns additional file paths whose changes should trigger
   * re-visualization of the target file. Useful for plugins that generate
   * visualizations from multiple related files (e.g., metadata XML + associated files).
   *
   * When any of these dependent files are modified or marked dirty, the visualization
   * engine will detect it and can refresh the visualization accordingly.
   *
   * @param filePath - Path to the primary metadata file being visualized
   * @returns Promise of array of absolute file paths that this visualization depends on (empty array if none)
   */
  getVizDependentFilePaths?(filePath: string): Promise<string[]>;

  /**
   * Set platform context for the parser
   *
   * Optional hook for parsers that need access to platform services (logger, file system, telemetry)
   * beyond what's provided through parse() parameters. Called by plugins in their initialize() method.
   *
   * @param context - Platform context providing file system, logger, telemetry, etc.
   */
  setPlatformContext?(context: IPlatformContext): void;

  /**
   * Extract display labels from already-parsed data.
   *
   * Optional hook that lets the framework reuse the parser's output instead of
   * doing a second file read + regex scan. When implemented, the framework calls
   * this synchronously after `parse()` returns and uses the result as the file's
   * `MetadataFileInfo`.
   * @param data - Data returned by `parse()`
   * @returns Metadata info, or `null` if no labels can be derived from the data
   */
  extractMetadataInfo?(data: TData): MetadataFileInfo | null;

  /**
   * Emit the vibe-edit SelectionGraph — a flat, normalized list of the selectable
   * elements in this parsed data (SelectionGraph / C1).
   *
   * Optional, opt-in per plugin. When implemented, the parser projects its own
   * bespoke shape into uniform {@link SelectableNode}s as it walks the data it
   * already traverses to render. The framework/host caches this array and the
   * generic selection engine resolves a selected DOM element to its node by
   * `id` alone — it never introspects the plugin's opaque parsed shape (dissolves
   * the consumption side of shape-opacity). Assign each node's `id` via
   * {@link structuralId} and set `filePath` via {@link sfdxPath} so ids are
   * deterministic (host + render agree) and file paths follow SFDX conventions
   * without the plugin hand-writing path strings.
   *
   * Plugins that don't implement this fall back to the descriptor / buildContext
   * paths; nothing breaks.
   *
   * @param data - Data returned by `parse()`
   * @returns The selectable nodes for this file (empty array if none)
   */
  getSelectableNodes?(data: TData): SelectableNode[];
}
