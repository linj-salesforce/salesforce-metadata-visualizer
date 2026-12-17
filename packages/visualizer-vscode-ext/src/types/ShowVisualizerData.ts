/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import type { ErrorCategory } from '@salesforce/metadata-core-sdk';

/**
 * Failure codes of a call without `filePath`. A call with `filePath` can return
 * all of them except `plugin_not_payload_capable`.
 *
 * Refusals before any parse (`invalid_arguments` through `payload_too_large`)
 * open no panel. `plugin_error` shows the error panel. `superseded` and
 * `cancelled` mean a later render or shutdown took over.
 */
export type PayloadRenderFailureCode =
  | 'invalid_arguments'
  | 'caller_not_installed'
  | 'plugin_not_found'
  | 'plugin_disabled'
  | 'plugin_unavailable'
  | 'plugin_not_payload_capable'
  | 'unsafe_payload'
  | 'payload_too_large'
  | 'plugin_error'
  | 'superseded'
  | 'cancelled';

/**
 * Failure codes only a call with `filePath` returns.
 * - `file_not_supported` opens no panel. It covers a plugin that does not render
 *   the file (including a payload-only plugin) and a file that does not exist.
 * - `unsaved_changes` shows the unsaved-changes notice.
 * - `file_payload_unsupported` and `file_payload_rejected` show the file
 *   without the payload.
 */
export type FileRenderFailureCode =
  | 'file_not_supported'
  | 'unsaved_changes'
  | 'file_payload_unsupported'
  | 'file_payload_rejected';

export type ShowVisualizerDataFailureCode = PayloadRenderFailureCode | FileRenderFailureCode;

export interface SanitizedPluginError {
  category: ErrorCategory;
  phase?: string;
}

export type ShowVisualizerDataResult =
  | {
      /**
       * A call with `filePath` succeeds only when the plugin applied the payload.
       * `updateVisualizerData` refuses such a render with `update_unsupported`
       * until live updates exist.
       */
      ok: true;
      renderId: string;
      /** Private capability required to update this render. Never expose it to the webview. */
      updateToken: string;
    }
  | {
      ok: false;
      code: ShowVisualizerDataFailureCode;
      error?: SanitizedPluginError;
    };

export interface ShowVisualizerDataArgs {
  /**
   * The payload for the named plugin. Without `filePath`, a payload-only plugin
   * parses it on its own. With `filePath`, the plugin that renders that file
   * gets it together with the parsed file, for one parse.
   */
  data: unknown;
  /** With `filePath`, must be the plugin that renders that file, else `file_not_supported`. */
  pluginId: string;
  callerId: string;
  /** Workspace file to render. Absolute, or relative to the first workspace folder. */
  filePath?: string;
}
