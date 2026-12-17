/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import type { PayloadRenderFailureCode, SanitizedPluginError } from './ShowVisualizerData';

/** `update_unsupported` is the answer for a valid token from a render made with `filePath`. */
export type UpdateVisualizerDataFailureCode =
  | PayloadRenderFailureCode
  | 'stale_render'
  | 'unauthorized'
  | 'update_unsupported'
  | 'delivery_failed';

export type UpdateVisualizerDataResult =
  | {
      ok: true;
      renderId: string;
      /** Monotonic only within this render; use renderId as the outer ordering key. */
      revision: number;
    }
  | {
      ok: false;
      code: UpdateVisualizerDataFailureCode;
      error?: SanitizedPluginError;
    };

export interface UpdateVisualizerDataArgs {
  renderId: string;
  updateToken: string;
  data: unknown;
}
