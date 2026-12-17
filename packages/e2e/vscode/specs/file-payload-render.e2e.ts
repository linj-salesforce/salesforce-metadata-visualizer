/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

/**
 * E2E BASELINE (PRs touching this get the `e2e:tests-changed` label) — a File render with a payload.
 *
 * Another extension opens a metadata file with a payload (host data such as a
 * debug path) through `sf.metadata.viz.showVisualizerData` with a `filePath`.
 * The plugin gets the payload together with the parsed file and decides what to
 * draw. The caller must be an installed extension, the payload plain data and
 * `pluginId` the plugin that renders the file, or nothing renders. A payload
 * lasts until the next render, and `sf.metadata.viz.updateVisualizerData` cannot
 * change it. The probe runs the command in the extension host, as a caller
 * extension would. Args reach it as JSON, so the hostile payloads here are ones
 * JSON can carry: an own `__proto__` key, and nesting too deep.
 */
import { pluginCase } from '../../shared/plugin-cases.js';
import { drawn } from '../../shared/selectors.js';
import { CORE_EXTENSION_ID } from '../helpers/provision.js';
import type { Probe } from '../helpers/probe.js';
import { expect, test } from '../helpers/vscode-test.js';
import { openFile, tab, VISUALIZATION_TAB, visualizerFrame } from '../helpers/workbench.js';

const SHOW = 'sf.metadata.viz.showVisualizerData';
const FLOW = pluginCase('flow');
const SCHEMA = pluginCase('schema');
const EDITED_LABEL = `${FLOW.text} Edited`;

type Shown = { ok: true; renderId: string; updateToken: string } | { ok: false; code: string };

const PAYLOAD = { executedElements: ['Route_By_Priority'] };

// In an object literal `__proto__` sets the prototype. JSON.parse makes it an own
// key, and it stays one through the probe's JSON round trip.
const OWN_PROTO_KEY: unknown = JSON.parse('{ "__proto__": { "polluted": true } }');

/** Deeper than the 64 levels the command allows. */
const tooDeep = (): unknown => {
  let value: unknown = 'leaf';
  for (let i = 0; i < 100; i++) {
    value = { child: value };
  }
  return value;
};

const withPayload = (filePath: string, overrides: Record<string, unknown> = {}) => ({
  callerId: CORE_EXTENSION_ID,
  pluginId: FLOW.id,
  filePath,
  data: PAYLOAD,
  ...overrides,
});

const show = (probe: Probe, arg: unknown) => probe.execute<Shown>(SHOW, [arg]);

const editLabel = (original: string) =>
  original.replace(`<label>${FLOW.text}</label>`, `<label>${EDITED_LABEL}</label>`);

test('a payload for a plugin without the hook draws the file and reports file_payload_unsupported', async ({
  page,
  probe,
  workspace,
}) => {
  // Schema, not flow: the flow plugin may gain a parseContentWithFile hook.
  const arg = withPayload(workspace.file(SCHEMA.file), { pluginId: SCHEMA.id });
  expect(await show(probe, arg)).toEqual({ ok: false, code: 'file_payload_unsupported' });
  await expect(drawn(visualizerFrame(page), SCHEMA.text)).toBeVisible();
});

test.describe('refused before any render', () => {
  const cases: Array<[string, string, Record<string, unknown>, string]> = [
    ['a payload with an own __proto__ key', FLOW.file, { data: OWN_PROTO_KEY }, 'unsafe_payload'],
    ['a payload nested too deep', FLOW.file, { data: tooDeep() }, 'unsafe_payload'],
    [
      'a caller that is not installed',
      FLOW.file,
      { callerId: 'nobody.not-installed' },
      'caller_not_installed',
    ],
    ['a file no plugin renders', 'sfdx-project.json', {}, 'file_not_supported'],
    [
      'a plugin that does not render the file',
      FLOW.file,
      { pluginId: SCHEMA.id },
      'file_not_supported',
    ],
    // Never plugin_not_payload_capable: callers read that code as "visualizer too old".
    ['a payload-only plugin', FLOW.file, { pluginId: 'flowintent' }, 'file_not_supported'],
  ];
  for (const [name, file, overrides, code] of cases) {
    test(`for ${name}`, async ({ page, probe, workspace }) => {
      expect(await show(probe, withPayload(workspace.file(file), overrides))).toEqual({
        ok: false,
        code,
      });
      await expect(tab(page, VISUALIZATION_TAB)).toHaveCount(0);
    });
  }
});

test('a flow with unsaved changes reports unsaved_changes and shows the unsaved screen', async ({
  page,
  probe,
  workspace,
}) => {
  const file = workspace.file(FLOW.file);
  await openFile(page, probe, file);
  await probe.edit(file, editLabel(workspace.read(FLOW.file)));

  expect(await show(probe, withPayload(file))).toEqual({ ok: false, code: 'unsaved_changes' });
  await expect(
    visualizerFrame(page).locator('body').getByText('Unsaved changes detected')
  ).toBeVisible();
});
