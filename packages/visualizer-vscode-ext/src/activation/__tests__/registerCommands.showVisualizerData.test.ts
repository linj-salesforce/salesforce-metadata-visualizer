/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { PluginManager } from '@salesforce/metadata-visualizer-core';
import { registerCommands } from '../registerCommands';
import { resolvePluginSettings } from '../../utils/resolvePluginSettings';

jest.mock('@salesforce/metadata-plugins', () => ({ getAllVisualizers: jest.fn(() => []) }));

describe('registerCommands — sf.metadata.viz.showVisualizerData', () => {
  const UPDATE_TOKEN = 'A'.repeat(43);
  const handlers = new Map<string, (...args: any[]) => any>();
  let engine: any;
  let telemetry: any;
  let pluginManager: any;

  const createPayloadManager = async (
    advancedSettings: Record<string, unknown>
  ): Promise<PluginManager> => {
    const logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      success: jest.fn(),
      debug: jest.fn(),
      createChild: jest.fn().mockReturnThis(),
    };
    const manager = new PluginManager({
      logger,
      pluginSettings: resolvePluginSettings({}, advancedSettings, new Map()),
    } as any);
    await manager.registerVisualizer({
      getMetadataPluginInfo: jest.fn(() => ({
        id: 'flowintent',
        name: 'Flow Intent',
        author: 'Test',
        filePatterns: [],
        payloadOnly: true,
      })),
      parser: {
        parse: jest.fn(),
        parseContent: jest.fn(),
      },
      canHandle: jest.fn(() => false),
    } as any);
    return manager;
  };

  beforeEach(() => {
    jest.clearAllMocks();
    handlers.clear();
    (vscode.commands.registerCommand as jest.Mock).mockImplementation((id, handler) => {
      handlers.set(id, handler);
      return { dispose: jest.fn() };
    });
    (vscode.extensions.getExtension as jest.Mock).mockReturnValue({ isActive: true });
    const plugin = {
      metadata: { id: 'flowintent', payloadOnly: true },
      parser: { parseContent: jest.fn() },
    };
    pluginManager = {
      getPluginStatus: jest.fn(() => ({
        id: 'flowintent',
        origin: 'bundled',
        availability: 'ready',
        payloadCapable: true,
        plugin,
      })),
      onDidChangePluginRegistry: jest.fn(() => jest.fn()),
    };
    engine = {
      visualizeDataAndRender: jest
        .fn()
        .mockResolvedValue({ ok: true, renderId: 'r1', updateToken: UPDATE_TOKEN }),
      authorizePayloadUpdate: jest.fn((_renderId: string, updateToken: unknown) =>
        updateToken === UPDATE_TOKEN
          ? {
              ok: true,
              pluginId: 'flowintent',
              claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
              updateToken,
            }
          : { ok: false, code: 'unauthorized' }
      ),
      updateVisualizerData: jest.fn().mockResolvedValue({ ok: true, renderId: 'r1', revision: 1 }),
      getLogger: jest.fn(() => ({ warn: jest.fn(), info: jest.fn() })),
      getPluginManager: jest.fn(() => pluginManager),
      canVisualize: jest.fn(),
    };
    telemetry = { sendEvent: jest.fn(), sendException: jest.fn() };
    registerCommands(
      { subscriptions: [], extensionUri: vscode.Uri.file('/ext') } as any,
      engine,
      telemetry
    );
  });

  it('returns the engine result and passes validated caller identity', async () => {
    const data = { kind: 'intent' };
    const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
      data,
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    });
    expect(result).toEqual({ ok: true, renderId: 'r1', updateToken: UPDATE_TOKEN });
    expect(engine.visualizeDataAndRender).toHaveBeenCalledWith(data, expect.anything(), {
      pluginId: 'flowintent',
      claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
    });
  });

  it('sanitizes unexpected payload-command failures by default', async () => {
    const thrown = new Error('customer-authored secret');
    engine.visualizeDataAndRender.mockRejectedValueOnce(thrown);

    const result = handlers.get('sf.metadata.viz.showVisualizerData')!({
      data: { label: 'private payload value' },
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    });

    await expect(result).rejects.toBe(thrown);
    expect(telemetry.sendException).toHaveBeenCalledWith(
      'command.error',
      expect.objectContaining({ message: 'Visualizer command failed.' }),
      {
        commandId: 'sf.metadata.viz.showVisualizerData',
        entryPoint: 'externalExtension',
        pluginId: 'flowintent',
        claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      }
    );
    expect(JSON.stringify(telemetry.sendException.mock.calls)).not.toContain(
      'customer-authored secret'
    );
  });

  it('returns invalid_arguments without a toast or panel mutation', async () => {
    const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
      data: {},
      pluginId: 'flowintent',
    });
    expect(result).toEqual({ ok: false, code: 'invalid_arguments' });
    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    expect(vscode.window.showWarningMessage).not.toHaveBeenCalled();
  });

  it('rejects a caller that is not an installed extension', async () => {
    (vscode.extensions.getExtension as jest.Mock).mockReturnValue(undefined);
    const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
      data: {},
      pluginId: 'flowintent',
      callerId: 'unknown.caller',
    });
    expect(result.code).toBe('caller_not_installed');
    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
  });

  it('rejects unsafe nested accessors without evaluating them', async () => {
    const getter = jest.fn(() => 'secret');
    const nested = {};
    Object.defineProperty(nested, 'label', { get: getter, enumerable: true });
    const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
      data: { nested },
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    });
    expect(result.code).toBe('unsafe_payload');
    expect(getter).not.toHaveBeenCalled();
  });

  it('rejects an accessor on the command envelope without evaluating it', async () => {
    const getter = jest.fn(() => ({ private: true }));
    const envelope = {
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    } as Record<string, unknown>;
    Object.defineProperty(envelope, 'data', { get: getter, enumerable: true });

    const result = await handlers.get('sf.metadata.viz.showVisualizerData')!(envelope);

    expect(result).toEqual({ ok: false, code: 'unsafe_payload' });
    expect(getter).not.toHaveBeenCalled();
  });

  it('normalizes a thrown command-envelope reflection trap instead of rejecting', async () => {
    const envelope = new Proxy(
      {},
      {
        getPrototypeOf: () => {
          throw new Error('trap');
        },
      }
    );

    await expect(handlers.get('sf.metadata.viz.showVisualizerData')!(envelope)).resolves.toEqual({
      ok: false,
      code: 'unsafe_payload',
    });
  });

  const statusCases: Array<readonly [unknown, string]> = [
    [undefined, 'plugin_not_found'],
    [
      {
        id: 'flowintent',
        origin: 'bundled',
        availability: 'disabled',
        payloadCapable: true,
      },
      'plugin_disabled',
    ],
    [
      {
        id: 'flowintent',
        origin: 'bundled',
        availability: 'unavailable',
        payloadCapable: false,
      },
      'plugin_unavailable',
    ],
  ];
  for (const [status, code] of statusCases) {
    it(`returns the authoritative ${code} status`, async () => {
      pluginManager.getPluginStatus.mockReturnValue(status);
      const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
        data: {},
        pluginId: 'flowintent',
        callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      });
      expect(result).toEqual({ ok: false, code });
      expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    });
  }

  it('returns plugin_not_payload_capable for a plugin that renders only files', async () => {
    pluginManager.getPluginStatus.mockReturnValue({
      id: 'flow',
      origin: 'bundled',
      availability: 'ready',
      payloadCapable: false,
      plugin: {},
    });

    await expect(
      handlers.get('sf.metadata.viz.showVisualizerData')!({
        data: {},
        pluginId: 'flow',
        callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      })
    ).resolves.toEqual({ ok: false, code: 'plugin_not_payload_capable' });

    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.data.rejected', {
      status: 'invalid',
      reason: 'plugin_not_payload_capable',
      claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      pluginId: 'flow',
    });
  });

  it('returns payload_too_large for data over the size limit', async () => {
    await expect(
      handlers.get('sf.metadata.viz.showVisualizerData')!({
        data: { text: 'x'.repeat(1024 * 1024 + 1) },
        pluginId: 'flowintent',
        callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      })
    ).resolves.toEqual({ ok: false, code: 'payload_too_large' });

    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.data.rejected', {
      status: 'invalid',
      reason: 'too_large',
      claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      pluginId: 'flowintent',
    });
  });

  it('treats filePath: undefined exactly like no filePath key', async () => {
    const command = handlers.get('sf.metadata.viz.showVisualizerData')!;
    const submissions: Array<Record<string, unknown>> = [
      {
        data: { kind: 'intent' },
        pluginId: 'flowintent',
        callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      },
      { data: {}, pluginId: 'flowintent' },
    ];
    const submitAll = async (extra: Record<string, unknown>) => {
      telemetry.sendEvent.mockClear();
      engine.visualizeDataAndRender.mockClear();
      const results: unknown[] = [];
      for (const submission of submissions) {
        results.push(await command({ ...submission, ...extra }));
      }
      return {
        results,
        events: telemetry.sendEvent.mock.calls.map(([name, properties]: unknown[]) => [
          name,
          properties,
        ]),
        renders: [...engine.visualizeDataAndRender.mock.calls],
      };
    };

    const withoutKey = await submitAll({});
    const withUndefined = await submitAll({ filePath: undefined });

    expect(withUndefined).toEqual(withoutKey);
    expect(withoutKey.results).toEqual([
      { ok: true, renderId: 'r1', updateToken: UPDATE_TOKEN },
      { ok: false, code: 'invalid_arguments' },
    ]);
    expect(withoutKey.renders).toHaveLength(1);
  });

  const payloadAllowlistCases: Array<readonly [string, Record<string, unknown>]> = [
    ['missing', {}],
    ['empty', { payloadPlugins: [] }],
  ];
  for (const [caseName, advancedSettings] of payloadAllowlistCases) {
    it(`returns plugin_disabled through the real payload allowlist when advanced.payloadPlugins is ${caseName}`, async () => {
      engine.getPluginManager.mockReturnValue(await createPayloadManager(advancedSettings));

      const result = await handlers.get('sf.metadata.viz.showVisualizerData')!({
        data: {},
        pluginId: 'flowintent',
        callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      });

      expect(result).toEqual({ ok: false, code: 'plugin_disabled' });
      expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.data.rejected', {
        status: 'invalid',
        reason: 'plugin_disabled',
        claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
        pluginId: 'flowintent',
      });
    });
  }

  it('accepts 128-character identifiers and rejects 129-character identifiers', async () => {
    const command = handlers.get('sf.metadata.viz.showVisualizerData')!;
    const acceptedId = 'a'.repeat(128);

    await expect(
      command({ data: {}, pluginId: acceptedId, callerId: acceptedId })
    ).resolves.toEqual({ ok: true, renderId: 'r1', updateToken: UPDATE_TOKEN });
    expect(engine.visualizeDataAndRender).toHaveBeenCalledWith({}, expect.anything(), {
      pluginId: acceptedId,
      claimedCallerId: acceptedId,
    });

    engine.visualizeDataAndRender.mockClear();
    await expect(
      command({ data: {}, pluginId: 'p'.repeat(129), callerId: acceptedId })
    ).resolves.toEqual({ ok: false, code: 'invalid_arguments' });
    await expect(
      command({ data: {}, pluginId: acceptedId, callerId: 'c'.repeat(129) })
    ).resolves.toEqual({ ok: false, code: 'invalid_arguments' });
    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
  });

  it('passes a detached snapshot so caller mutation cannot change the active render', async () => {
    let finish!: (value: unknown) => void;
    engine.visualizeDataAndRender.mockReturnValue(
      new Promise((resolve) => {
        finish = resolve;
      })
    );
    const data = { nested: { label: 'before' }, ignored: ['safe'] };

    const pending = handlers.get('sf.metadata.viz.showVisualizerData')!({
      data,
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    });
    data.nested.label = 'after';

    const submitted = engine.visualizeDataAndRender.mock.calls[0][0];
    expect(submitted).toEqual({ nested: { label: 'before' }, ignored: ['safe'] });
    expect(submitted).not.toBe(data);
    expect(submitted.nested).not.toBe(data.nested);
    finish({ ok: true, renderId: 'r1', updateToken: UPDATE_TOKEN });
    await expect(pending).resolves.toEqual({
      ok: true,
      renderId: 'r1',
      updateToken: UPDATE_TOKEN,
    });
  });

  it('emits large-payload telemetry only on the false-to-true edge per caller and plugin', async () => {
    const command = handlers.get('sf.metadata.viz.showVisualizerData')!;
    const args = {
      pluginId: 'flowintent',
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
    };

    await command({ ...args, data: { text: 'x'.repeat(300_000) } });
    await command({ ...args, data: { text: 'x'.repeat(300_000) } });
    await command({ ...args, data: { text: 'small' } });
    await command({ ...args, data: { text: 'x'.repeat(300_000) } });

    const events = telemetry.sendEvent.mock.calls.filter(
      ([name]: [string]) => name === 'visualization.data.largePayload'
    );
    expect(events).toHaveLength(2);
  });

  it('validates, snapshots, and forwards the payload update contract', async () => {
    const authenticatedToken = 'C'.repeat(43);
    engine.authorizePayloadUpdate.mockReturnValueOnce({
      ok: true,
      pluginId: 'flowintent',
      claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      updateToken: authenticatedToken,
    });
    const data = { nested: { label: 'before' } };
    const pending = handlers.get('sf.metadata.viz.updateVisualizerData')!({
      renderId: 'r1',
      updateToken: UPDATE_TOKEN,
      data,
    });
    data.nested.label = 'after';

    await expect(pending).resolves.toEqual({ ok: true, renderId: 'r1', revision: 1 });
    expect(engine.updateVisualizerData).toHaveBeenCalledWith(
      { nested: { label: 'before' } },
      {
        renderId: 'r1',
        updateToken: authenticatedToken,
      }
    );
    expect(telemetry.sendEvent).toHaveBeenCalledWith(
      'command.executed',
      {
        commandId: 'sf.metadata.viz.updateVisualizerData',
        status: 'success',
        entryPoint: 'externalExtension',
        pluginId: 'flowintent',
        claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      },
      expect.objectContaining({ executionTimeMs: expect.any(Number) })
    );
  });

  it('rejects an unsafe or missing update render id before reaching the engine', async () => {
    const command = handlers.get('sf.metadata.viz.updateVisualizerData')!;
    const getter = jest.fn(() => 'r1');
    const envelope = {
      data: {},
      updateToken: UPDATE_TOKEN,
    } as Record<string, unknown>;
    Object.defineProperty(envelope, 'renderId', { enumerable: true, get: getter });

    await expect(command(envelope)).resolves.toEqual({ ok: false, code: 'unsafe_payload' });
    expect(getter).not.toHaveBeenCalled();
    await expect(
      command({
        data: {},
        updateToken: UPDATE_TOKEN,
      })
    ).resolves.toEqual({ ok: false, code: 'invalid_arguments' });
    expect(engine.updateVisualizerData).not.toHaveBeenCalled();
  });

  it('returns unauthorized for a missing or malformed update capability', async () => {
    const command = handlers.get('sf.metadata.viz.updateVisualizerData')!;

    await expect(command({ renderId: 'r1', data: {} })).resolves.toEqual({
      ok: false,
      code: 'unauthorized',
    });
    await expect(command({ renderId: 'r1', updateToken: 'malformed', data: {} })).resolves.toEqual({
      ok: false,
      code: 'unauthorized',
    });
    expect(engine.updateVisualizerData).not.toHaveBeenCalled();
  });

  it('authenticates before traversing caller-controlled update data', async () => {
    const reflectTrap = jest.fn(() => Object.prototype);
    const data = new Proxy({}, { getPrototypeOf: reflectTrap });

    await expect(
      handlers.get('sf.metadata.viz.updateVisualizerData')!({
        renderId: 'r1',
        updateToken: 'B'.repeat(43),
        data,
      })
    ).resolves.toEqual({ ok: false, code: 'unauthorized' });

    expect(reflectTrap).not.toHaveBeenCalled();
    expect(engine.updateVisualizerData).not.toHaveBeenCalled();
  });

  it('rejects unsafe envelope descriptors and prototypes for both payload commands', async () => {
    const show = handlers.get('sf.metadata.viz.showVisualizerData')!;
    const update = handlers.get('sf.metadata.viz.updateVisualizerData')!;
    const getter = jest.fn(() => 'secret');
    const showBase = {
      callerId: 'salesforce.salesforcedx-vscode-flow-jam',
      pluginId: 'flowintent',
      data: {},
    };
    const updateBase = { renderId: 'r1', updateToken: UPDATE_TOKEN, data: {} };

    for (const key of ['callerId', 'pluginId', 'data'] as const) {
      const envelope = { ...showBase } as Record<string, unknown>;
      Object.defineProperty(envelope, key, { enumerable: true, get: getter });
      await expect(show(envelope)).resolves.toEqual({ ok: false, code: 'unsafe_payload' });
    }
    for (const key of ['renderId', 'updateToken', 'data'] as const) {
      const envelope = { ...updateBase } as Record<string, unknown>;
      Object.defineProperty(envelope, key, { enumerable: true, get: getter });
      await expect(update(envelope)).resolves.toEqual({ ok: false, code: 'unsafe_payload' });
    }

    const nonEnumerable = { ...updateBase } as Record<string, unknown>;
    Object.defineProperty(nonEnumerable, 'updateToken', {
      value: UPDATE_TOKEN,
      enumerable: false,
    });
    await expect(update(nonEnumerable)).resolves.toEqual({
      ok: false,
      code: 'unsafe_payload',
    });

    const customPrototype = Object.assign(Object.create({ inherited: true }), showBase);
    await expect(show(customPrototype)).resolves.toEqual({
      ok: false,
      code: 'unsafe_payload',
    });

    expect(getter).not.toHaveBeenCalled();
    expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    expect(engine.updateVisualizerData).not.toHaveBeenCalled();
  });

  it('sanitizes unexpected update exceptions by default using authenticated ticket telemetry', async () => {
    const thrown = new Error('private updated payload detail');
    engine.updateVisualizerData.mockRejectedValueOnce(thrown);

    const result = handlers.get('sf.metadata.viz.updateVisualizerData')!({
      renderId: 'r1',
      updateToken: UPDATE_TOKEN,
      data: {},
    });

    await expect(result).rejects.toBe(thrown);
    expect(telemetry.sendException).toHaveBeenCalledWith(
      'command.error',
      expect.objectContaining({ message: 'Visualizer command failed.' }),
      {
        commandId: 'sf.metadata.viz.updateVisualizerData',
        entryPoint: 'externalExtension',
        pluginId: 'flowintent',
        claimedCallerId: 'salesforce.salesforcedx-vscode-flow-jam',
      }
    );
    expect(JSON.stringify(telemetry.sendException.mock.calls)).not.toContain(
      'private updated payload detail'
    );
  });

  it('preserves exception detail for commands that do not process untrusted payloads', async () => {
    const thrown = new Error('local plugin registry detail');
    pluginManager.getAllVisualizerPlugins = jest.fn(() => {
      throw thrown;
    });

    const result = handlers.get('sf.metadata.viz.listPlugins')!();

    await expect(result).rejects.toBe(thrown);
    expect(telemetry.sendException).toHaveBeenCalledWith('command.error', thrown, {
      commandId: 'sf.metadata.viz.listPlugins',
    });
  });

  describe('with filePath: a file render with a payload', () => {
    const CALLER_ID = 'salesforce.salesforcedx-vscode-flow-jam';
    const FLOW_PATH = 'force-app/main/default/flows/Route_Support_Case.flow-meta.xml';
    let logger: any;

    const showFileWithPayload = (arg?: unknown) =>
      handlers.get('sf.metadata.viz.showVisualizerData')!(arg);
    const validArgs = (overrides: Record<string, unknown> = {}) => ({
      callerId: CALLER_ID,
      pluginId: 'flow',
      filePath: FLOW_PATH,
      data: { elements: [{ name: 'Decision', note: 'secret note' }] },
      ...overrides,
    });
    const withDescriptor = (key: string, descriptor: PropertyDescriptor) => {
      const envelope = validArgs();
      Object.defineProperty(envelope, key, descriptor);
      return envelope;
    };
    const nestedTooDeep = (): unknown => {
      let value: Record<string, unknown> = {};
      for (let depth = 0; depth < 70; depth++) {
        value = { child: value };
      }
      return value;
    };

    beforeEach(() => {
      logger = { warn: jest.fn(), info: jest.fn() };
      engine.getLogger.mockReturnValue(logger);
      engine.visualizeFileWithPayloadAndRender = jest
        .fn()
        .mockResolvedValue({ ok: true, renderId: 'r2', updateToken: UPDATE_TOKEN });
      (vscode.workspace as any).workspaceFolders = [
        { uri: { toString: () => 'file:///workspace/project' } },
      ];
    });

    afterEach(() => {
      (vscode.workspace as any).workspaceFolders = [];
    });

    it('renders the workspace file with a detached snapshot of data as the payload', async () => {
      const payload = { elements: [{ name: 'Decision' }] };

      const result = await showFileWithPayload(
        validArgs({ data: payload, callerId: ` ${CALLER_ID} ` })
      );

      expect(result).toEqual({ ok: true, renderId: 'r2', updateToken: UPDATE_TOKEN });
      expect(engine.visualizeFileWithPayloadAndRender).toHaveBeenCalledWith(
        expect.objectContaining({ path: `file:///workspace/project/${FLOW_PATH}` }),
        expect.objectContaining({ fsPath: '/ext' }),
        {
          pluginId: 'flow',
          payload: { elements: [{ name: 'Decision' }] },
          claimedCallerId: CALLER_ID,
        }
      );
      const sent = engine.visualizeFileWithPayloadAndRender.mock.calls[0][2].payload;
      payload.elements[0].name = 'Changed after submit';
      expect(sent).not.toBe(payload);
      expect(sent).toEqual({ elements: [{ name: 'Decision' }] });
      expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
    });

    it('opens no text editor', async () => {
      const showTextDocument = jest.fn();
      (vscode.window as any).showTextDocument = showTextDocument;

      await showFileWithPayload(validArgs());

      expect(showTextDocument).not.toHaveBeenCalled();
    });

    it.each([
      'file_not_supported',
      'unsaved_changes',
      'file_payload_unsupported',
      'file_payload_rejected',
      'superseded',
      'cancelled',
      'plugin_error',
    ])('returns the engine outcome %s', async (code) => {
      engine.visualizeFileWithPayloadAndRender.mockResolvedValueOnce({ ok: false, code });

      await expect(showFileWithPayload(validArgs())).resolves.toEqual({ ok: false, code });
    });

    it.each([true, false])(
      'never refuses with plugin_not_payload_capable (payloadCapable: %s): the engine decides whether the plugin renders the file',
      async (payloadCapable) => {
        pluginManager.getPluginStatus.mockReturnValue({
          id: 'flowintent',
          origin: 'bundled',
          availability: 'ready',
          payloadCapable,
          plugin: {},
        });
        engine.visualizeFileWithPayloadAndRender.mockResolvedValueOnce({
          ok: false,
          code: 'file_not_supported',
        });

        await expect(showFileWithPayload(validArgs({ pluginId: 'flowintent' }))).resolves.toEqual({
          ok: false,
          code: 'file_not_supported',
        });

        expect(engine.visualizeFileWithPayloadAndRender).toHaveBeenCalledWith(
          expect.anything(),
          expect.anything(),
          expect.objectContaining({ pluginId: 'flowintent' })
        );
      }
    );

    it.each([
      [
        'a missing data key',
        { callerId: CALLER_ID, pluginId: 'flow', filePath: FLOW_PATH },
        'invalid_arguments',
      ],
      [
        'a missing callerId key',
        { pluginId: 'flow', filePath: FLOW_PATH, data: {} },
        'invalid_arguments',
      ],
      [
        'a missing pluginId key',
        { callerId: CALLER_ID, filePath: FLOW_PATH, data: {} },
        'invalid_arguments',
      ],
      ['a null data', validArgs({ data: null }), 'invalid_arguments'],
      ['an undefined data', validArgs({ data: undefined }), 'invalid_arguments'],
      ['an empty callerId', validArgs({ callerId: '  ' }), 'invalid_arguments'],
      ['an over-long callerId', validArgs({ callerId: 'c'.repeat(129) }), 'invalid_arguments'],
      ['an over-long pluginId', validArgs({ pluginId: 'p'.repeat(129) }), 'invalid_arguments'],
      ['an empty filePath', validArgs({ filePath: '' }), 'invalid_arguments'],
      ['a non-string filePath', validArgs({ filePath: 42 }), 'invalid_arguments'],
      ['a null filePath', validArgs({ filePath: null }), 'invalid_arguments'],
      [
        'an accessor filePath',
        withDescriptor('filePath', { get: () => FLOW_PATH, enumerable: true }),
        'invalid_arguments',
      ],
      [
        'a non-enumerable filePath',
        withDescriptor('filePath', { value: FLOW_PATH, enumerable: false }),
        'invalid_arguments',
      ],
      [
        'an accessor on the envelope',
        withDescriptor('data', { get: () => ({}), enumerable: true }),
        'unsafe_payload',
      ],
      [
        'an own __proto__ key in data',
        validArgs({ data: JSON.parse('{"__proto__": {"polluted": true}}') }),
        'unsafe_payload',
      ],
      ['data nested too deep', validArgs({ data: nestedTooDeep() }), 'unsafe_payload'],
      [
        'data over the size limit',
        validArgs({ data: { text: 'x'.repeat(1024 * 1024 + 1) } }),
        'payload_too_large',
      ],
    ])('refuses %s with %s and never renders', async (_label, arg, code) => {
      await expect(showFileWithPayload(arg)).resolves.toEqual({ ok: false, code });

      expect(engine.visualizeFileWithPayloadAndRender).not.toHaveBeenCalled();
      expect(engine.visualizeDataAndRender).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledTimes(1);
      expect(telemetry.sendEvent).toHaveBeenCalledWith(
        'visualization.filePayload.rejected',
        expect.objectContaining({ reason: code })
      );
    });

    it('refuses a caller that is not an installed extension', async () => {
      (vscode.extensions.getExtension as jest.Mock).mockReturnValue(undefined);

      await expect(showFileWithPayload(validArgs({ callerId: 'unknown.caller' }))).resolves.toEqual(
        {
          ok: false,
          code: 'caller_not_installed',
        }
      );

      expect(engine.visualizeFileWithPayloadAndRender).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.filePayload.rejected', {
        claimedCallerId: 'unknown.caller',
        reason: 'caller_not_installed',
      });
    });

    for (const [status, code] of statusCases) {
      it(`refuses with the authoritative ${code} status`, async () => {
        pluginManager.getPluginStatus.mockReturnValue(status);

        await expect(showFileWithPayload(validArgs())).resolves.toEqual({ ok: false, code });

        expect(engine.visualizeFileWithPayloadAndRender).not.toHaveBeenCalled();
        expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.filePayload.rejected', {
          claimedCallerId: CALLER_ID,
          reason: code,
        });
      });
    }

    it('refuses a relative filePath when there is no workspace folder', async () => {
      (vscode.workspace as any).workspaceFolders = [];

      await expect(showFileWithPayload(validArgs())).resolves.toEqual({
        ok: false,
        code: 'invalid_arguments',
      });

      expect(engine.visualizeFileWithPayloadAndRender).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.filePayload.rejected', {
        claimedCallerId: CALLER_ID,
        reason: 'invalid_arguments',
      });
    });

    it('keeps payload mode for an argument that is not a plain envelope, even with filePath', async () => {
      const customPrototype = Object.assign(Object.create({ inherited: true }), validArgs());

      await expect(showFileWithPayload(customPrototype)).resolves.toEqual({
        ok: false,
        code: 'unsafe_payload',
      });

      expect(engine.visualizeFileWithPayloadAndRender).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.data.rejected', {
        status: 'invalid',
        reason: 'unsafe_shape',
      });
    });

    it('keeps the payload and the path out of telemetry and logs', async () => {
      const secret = { note: 'secret note' };
      const secretPath = 'force-app/main/default/flows/Secret_Flow.flow-meta.xml';
      const submit = (data: unknown) =>
        showFileWithPayload(validArgs({ data, filePath: secretPath }));
      (vscode.extensions.getExtension as jest.Mock).mockReturnValueOnce(undefined);
      await submit(secret);
      await submit({ secret, deep: nestedTooDeep() });
      await submit({ secret, text: 'x'.repeat(1024 * 1024) });
      await submit(secret);
      engine.visualizeFileWithPayloadAndRender.mockRejectedValueOnce(
        new Error('secret note in error')
      );
      await expect(submit(secret)).rejects.toThrow();

      const recorded = JSON.stringify([
        telemetry.sendEvent.mock.calls,
        telemetry.sendException.mock.calls,
        logger.warn.mock.calls,
        logger.info.mock.calls,
      ]);
      expect(recorded).not.toMatch(/secret/i);
      expect(telemetry.sendException).toHaveBeenCalledWith(
        'command.error',
        expect.objectContaining({ message: 'Visualizer command failed.' }),
        {
          commandId: 'sf.metadata.viz.showVisualizerData',
          entryPoint: 'externalExtension',
          pluginId: 'flow',
          claimedCallerId: CALLER_ID,
        }
      );
    });

    it('passes update_unsupported through updateVisualizerData without parsing the data', async () => {
      engine.authorizePayloadUpdate.mockReturnValueOnce({
        ok: false,
        code: 'update_unsupported',
      });

      await expect(
        handlers.get('sf.metadata.viz.updateVisualizerData')!({
          renderId: 'r2',
          updateToken: UPDATE_TOKEN,
          data: {},
        })
      ).resolves.toEqual({ ok: false, code: 'update_unsupported' });

      expect(engine.updateVisualizerData).not.toHaveBeenCalled();
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.data.rejected', {
        status: 'invalid',
        reason: 'update_unsupported',
      });
    });
  });
});
