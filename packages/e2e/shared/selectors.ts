/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * E2E BASELINE (PRs touching this get the `e2e:tests-changed` label) — selectors both lanes share.
 *
 * The plugin view always mounts under `#root`. What differs is how a test
 * reaches it: the web lane puts the bundle in `<iframe id="plugin">`; VS Code
 * nests it two frames deep (`iframe.webview.ready` > `#active-frame`).
 */
import type { FrameLocator, Page } from '@playwright/test';

/** Where every plugin mounts its view. */
export const PLUGIN_ROOT = '#root';

/** Web lane: the iframe `parent.html` loads the bundle into. */
export const WEB_PLUGIN_FRAME = '#plugin';

/** VS Code: the webview's outer iframe, present once its content is ready. */
export const VSCODE_WEBVIEW_OUTER = 'iframe.webview.ready';

/** VS Code: the inner iframe that holds the page the extension painted. */
export const VSCODE_WEBVIEW_INNER = '#active-frame';

/** The web lane's plugin frame. */
export const webPluginFrame = (page: Page): FrameLocator => page.frameLocator(WEB_PLUGIN_FRAME);

/**
 * An element under `#root` whose whole text is `text`: drawn by the view, not
 * part of a longer message (an error or loading text can't satisfy it).
 */
export const drawn = (frame: FrameLocator, text: string) =>
  frame.locator(PLUGIN_ROOT).getByText(text, { exact: true }).first();

/** The flow view's raw JSON block, present only on a Decorated render. */
export const flowDecorationBlock = (frame: FrameLocator) =>
  frame.locator(PLUGIN_ROOT).locator('[data-testid="flow-decoration-debug"]');
