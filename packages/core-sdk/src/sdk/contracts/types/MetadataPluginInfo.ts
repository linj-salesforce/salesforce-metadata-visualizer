/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/** External HTTPS sources that a plugin webview is permitted to use. */
export interface TrustedSources {
  /** HTTPS URLs to add to CSP script-src directive (e.g. 'https://cdn.jsdelivr.net') */
  scripts?: string[];
  /** HTTPS URLs to add to CSP style-src directive (e.g. 'https://fonts.googleapis.com') */
  styles?: string[];
  /** HTTPS URLs to add to CSP connect-src directive (e.g. 'https://api.example.com') */
  connect?: string[];
}

/**
 * Plugin metadata information
 *
 * Contains identifying and descriptive information about a plugin.
 */
export interface MetadataPluginInfo {
  /**
   * Unique identifier for the plugin.
   * Must match the plugin folder name (e.g., 'object' for plugins/object/, 'flow' for plugins/flow/).
   */
  id: string;

  /** Display name */
  name: string;

  /**
   * VS Code settings display name
   * If not provided, falls back to `name`
   */
  displayName?: string;

  /** Description */
  description?: string;

  /** Team/author */
  author: string;

  /**
   * File patterns this plugin handles.
   *
   * This array must be non-empty for file-backed plugins and must be empty when
   * {@link payloadOnly} is `true`.
   */
  filePatterns: string[];

  /**
   * Priority for plugin selection when multiple plugins can handle the same file
   * Higher values = higher priority
   * Default: 0
   */
  priority?: number;

  /**
   * Whether this plugin is enabled by default in VS Code settings
   * If not specified, defaults to true
   */
  defaultEnabled?: boolean;

  /**
   * Whether this plugin is reached only by id via in-memory rendering, never by file path.
   *
   * When `true`, the plugin opts out of file-path selection entirely: it is never
   * matched against a file's extension and is invoked only through
   * `VisualizationEngine.visualizeData(raw, pluginId)`. Because such a plugin
   * handles no files, it must declare `filePatterns: []` and its parser must
   * implement `parseContent`. Conversely, an empty `filePatterns` array is valid
   * only when this flag is `true`.
   *
   * Defaults to `false`/absent — ordinary file-handling plugins never set it and
   * are unaffected.
   */
  payloadOnly?: boolean;

  /**
   * Trusted external sources for CSP directives.
   * Allows plugins to declare CDN sources needed for external scripts, styles, or network requests.
   *
   * Security: Only HTTPS URLs are permitted. Non-HTTPS sources are filtered out.
   *
   * Example usage (Flow/Object plugins loading Mermaid from CDN):
   * ```typescript
   * trustedSources: {
   *   scripts: ['https://cdn.jsdelivr.net'],  // Allows: document.createElement('script').src = 'https://cdn.jsdelivr.net/npm/mermaid@10/...'
   * }
   * ```
   *
   * Plugins without trustedSources get strict CSP with no external script/network access.
   */
  trustedSources?: TrustedSources;

  /**
   * External sources approved specifically for in-memory payload rendering.
   *
   * Payload trust is reviewed independently: this field never inherits from
   * {@link trustedSources}. Leaving it absent gives payload webviews the strict
   * default CSP. This limits accidental webview egress; it is not a sandbox for
   * malicious plugin package code, which already executes in the extension host.
   *
   * It also applies to a file render whose payload the plugin applied with
   * `parseContentWithFile`. A file drawn without its payload keeps
   * {@link trustedSources}.
   */
  payloadTrustedSources?: TrustedSources;
}
