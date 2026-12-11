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
});
