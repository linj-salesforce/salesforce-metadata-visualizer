/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * Why a Decorated render did not show the Decoration. For `file_not_supported`,
 * `unsaved_changes`, `decoration_unsupported` and `decoration_rejected` the panel
 * still shows the file (or its template), just without the Decoration.
 */
export type ShowDecoratedVisualizerFailureCode =
  | 'invalid_arguments'
  | 'caller_not_installed'
  | 'unsafe_decoration'
  | 'decoration_too_large'
  | 'file_not_supported'
  | 'unsaved_changes'
  | 'plugin_error'
  | 'decoration_unsupported'
  | 'decoration_rejected'
  | 'superseded'
  | 'cancelled';

/** Never carries error detail: the Decoration and plugin errors can hold customer content. */
export type ShowDecoratedVisualizerResult =
  | { ok: true }
  | { ok: false; code: ShowDecoratedVisualizerFailureCode };

export interface ShowDecoratedVisualizerArgs {
  callerId: string;
  filePath: string;
  decoration: unknown;
}
