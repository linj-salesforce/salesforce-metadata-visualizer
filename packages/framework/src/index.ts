/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * Salesforce Metadata Visualizer - Public API
 *
 * This module exports the core functionality of the Salesforce Metadata Visualizer
 * for use as a library in other applications.
 *
 * Platform-agnostic - works with VS Code, Node.js, and other platforms
 */

// Export core framework classes (platform-agnostic only)
export { PluginManager } from './core/PluginManager.js';
export type {
  PluginStatus,
  PluginAvailability,
  PluginOrigin,
  PluginRegistryEvent,
} from './core/PluginManager.js';
export { VisualizationEngine } from './core/VisualizationEngine.js';
export type {
  VisualizationResult,
  FilePayloadOutcome,
  FileVisualizationResult,
  PayloadVisualizationResult,
  VisualizeDataOutcome,
  ParsedPayloadData,
  ParseAndValidateDataOutcome,
} from './core/VisualizationEngine.js';
export type { RenderedContent } from './core/VisualizationEngine.js';
export { HtmlVizGenerator } from './core/HtmlVizGenerator.js';
export type { HtmlVizConfig } from './core/HtmlVizGenerator.js';
export { ErrorManager } from './core/ErrorManager.js';
export type { ErrorListener } from './core/ErrorManager.js';
export type { RegisteredPlugin } from './core/types.js';

// Framework utilities are internal - no exports needed
