/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { registerCommands } from '../registerCommands';

jest.mock('@salesforce/metadata-plugins', () => ({ getAllVisualizers: jest.fn(() => []) }));

const COMMAND_ID = 'sf.metadata.viz.showDecoratedVisualizer';
const CALLER_ID = 'salesforce.salesforcedx-vscode-flow-jam';
const FLOW_PATH = 'force-app/main/default/flows/Route_Support_Case.flow-meta.xml';

const nestedTooDeep = (): unknown => {
  let value: Record<string, unknown> = {};
  for (let depth = 0; depth < 70; depth++) {
    value = { child: value };
  }
  return value;
};

describe('registerCommands — sf.metadata.viz.showDecoratedVisualizer', () => {
  const handlers = new Map<string, (...args: any[]) => any>();
  let engine: any;
  let logger: any;
  let telemetry: any;

  const showDecorated = (arg?: unknown) => handlers.get(COMMAND_ID)!(arg);
  const validArgs = (overrides: Record<string, unknown> = {}) => ({
    callerId: CALLER_ID,
    filePath: FLOW_PATH,
    decoration: { elements: [{ name: 'Decision', note: 'secret note' }] },
    ...overrides,
  });

  beforeEach(() => {
    jest.clearAllMocks();
    handlers.clear();
    (vscode.commands.registerCommand as jest.Mock).mockImplementation((id, handler) => {
      handlers.set(id, handler);
      return { dispose: jest.fn() };
    });
    (vscode.extensions.getExtension as jest.Mock).mockReturnValue({ isActive: true });
    (vscode.workspace as any).workspaceFolders = [
      { uri: { toString: () => 'file:///workspace/project' } },
    ];
    logger = { warn: jest.fn(), info: jest.fn() };
    engine = {
      visualizeDecoratedAndRender: jest.fn().mockResolvedValue({ ok: true }),
      getLogger: jest.fn(() => logger),
      getPluginManager: jest.fn(() => ({ onDidChangePluginRegistry: jest.fn(() => jest.fn()) })),
    };
    telemetry = { sendEvent: jest.fn(), sendException: jest.fn() };
    registerCommands(
      { subscriptions: [], extensionUri: vscode.Uri.file('/ext') } as any,
      engine,
      telemetry
    );
  });

  afterEach(() => {
    (vscode.workspace as any).workspaceFolders = [];
  });

  it('renders the workspace file with a detached Decoration snapshot', async () => {
    const decoration = { elements: [{ name: 'Decision' }] };
    engine.visualizeDecoratedAndRender.mockResolvedValueOnce({
      ok: false,
      code: 'decoration_rejected',
    });

    const result = await showDecorated(validArgs({ decoration, callerId: ` ${CALLER_ID} ` }));

    expect(result).toEqual({ ok: false, code: 'decoration_rejected' });
    expect(engine.visualizeDecoratedAndRender).toHaveBeenCalledWith(
      expect.objectContaining({ path: `file:///workspace/project/${FLOW_PATH}` }),
      expect.objectContaining({ fsPath: '/ext' }),
      { decoration: { elements: [{ name: 'Decision' }] }, claimedCallerId: CALLER_ID }
    );
    const sent = engine.visualizeDecoratedAndRender.mock.calls[0][2].decoration;
    decoration.elements[0].name = 'Changed after submit';
    expect(sent).not.toBe(decoration);
    expect(sent).toEqual({ elements: [{ name: 'Decision' }] });
  });

  it('opens no text editor', async () => {
    const showTextDocument = jest.fn();
    (vscode.window as any).showTextDocument = showTextDocument;

    await expect(showDecorated(validArgs())).resolves.toEqual({ ok: true });

    expect(showTextDocument).not.toHaveBeenCalled();
  });

  const withAccessor = (key: string) => {
    const envelope = validArgs();
    Object.defineProperty(envelope, key, { get: () => 'value', enumerable: true });
    return envelope;
  };

  it.each([
    ['no argument', undefined, 'invalid_arguments'],
    ['a string argument', FLOW_PATH, 'invalid_arguments'],
    ['an array argument', [validArgs()], 'invalid_arguments'],
    ['a missing decoration key', { callerId: CALLER_ID, filePath: FLOW_PATH }, 'invalid_arguments'],
    ['a missing filePath key', { callerId: CALLER_ID, decoration: {} }, 'invalid_arguments'],
    ['a missing callerId key', { filePath: FLOW_PATH, decoration: {} }, 'invalid_arguments'],
    ['a null decoration', validArgs({ decoration: null }), 'invalid_arguments'],
    ['an undefined decoration', validArgs({ decoration: undefined }), 'invalid_arguments'],
    ['an empty callerId', validArgs({ callerId: '  ' }), 'invalid_arguments'],
    ['an over-long callerId', validArgs({ callerId: 'c'.repeat(129) }), 'invalid_arguments'],
    ['an accessor on the envelope', withAccessor('decoration'), 'unsafe_decoration'],
    [
      'an own __proto__ key in the decoration',
      validArgs({ decoration: JSON.parse('{"__proto__": {"polluted": true}}') }),
      'unsafe_decoration',
    ],
    [
      'a decoration nested too deep',
      validArgs({ decoration: nestedTooDeep() }),
      'unsafe_decoration',
    ],
    [
      'a decoration over the size limit',
      validArgs({ decoration: { text: 'x'.repeat(1024 * 1024 + 1) } }),
      'decoration_too_large',
    ],
    ['an empty filePath', validArgs({ filePath: '' }), 'invalid_arguments'],
    ['a non-string filePath', validArgs({ filePath: 42 }), 'invalid_arguments'],
  ])('refuses %s with %s and never renders', async (_label, arg, code) => {
    await expect(showDecorated(arg)).resolves.toEqual({ ok: false, code });

    expect(engine.visualizeDecoratedAndRender).not.toHaveBeenCalled();
    expect(telemetry.sendEvent).toHaveBeenCalledTimes(1);
    expect(telemetry.sendEvent).toHaveBeenCalledWith(
      'visualization.decoration.rejected',
      expect.objectContaining({ reason: code })
    );
  });

  it('refuses a caller that is not an installed extension', async () => {
    (vscode.extensions.getExtension as jest.Mock).mockReturnValue(undefined);

    await expect(showDecorated(validArgs({ callerId: 'unknown.caller' }))).resolves.toEqual({
      ok: false,
      code: 'caller_not_installed',
    });

    expect(engine.visualizeDecoratedAndRender).not.toHaveBeenCalled();
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.decoration.rejected', {
      claimedCallerId: 'unknown.caller',
      reason: 'caller_not_installed',
    });
  });

  it('refuses a relative filePath when there is no workspace folder', async () => {
    (vscode.workspace as any).workspaceFolders = [];

    await expect(showDecorated(validArgs())).resolves.toEqual({
      ok: false,
      code: 'invalid_arguments',
    });

    expect(engine.visualizeDecoratedAndRender).not.toHaveBeenCalled();
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.decoration.rejected', {
      claimedCallerId: CALLER_ID,
      reason: 'invalid_arguments',
    });
  });

  it('keeps Decoration content out of telemetry and logs', async () => {
    const secret = { note: 'secret note' };
    (vscode.extensions.getExtension as jest.Mock).mockReturnValueOnce(undefined);
    await showDecorated(validArgs({ decoration: secret }));
    await showDecorated(validArgs({ decoration: { secret, deep: nestedTooDeep() } }));
    await showDecorated(validArgs({ decoration: { secret, text: 'x'.repeat(1024 * 1024) } }));
    await showDecorated(validArgs({ decoration: secret }));
    engine.visualizeDecoratedAndRender.mockRejectedValueOnce(new Error('secret note in error'));
    await expect(showDecorated(validArgs({ decoration: secret }))).rejects.toThrow();

    const recorded = JSON.stringify([
      telemetry.sendEvent.mock.calls,
      telemetry.sendException.mock.calls,
      logger.warn.mock.calls,
      logger.info.mock.calls,
    ]);
    expect(recorded).not.toContain('secret');
    expect(telemetry.sendException).toHaveBeenCalledWith(
      'command.error',
      expect.objectContaining({ message: 'Visualizer command failed.' }),
      { commandId: COMMAND_ID, entryPoint: 'externalExtension', claimedCallerId: CALLER_ID }
    );
  });
});
