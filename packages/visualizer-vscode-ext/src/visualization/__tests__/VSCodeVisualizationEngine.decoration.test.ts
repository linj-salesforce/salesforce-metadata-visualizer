/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import type {
  DecorationOutcome,
  FileVisualizationResult,
} from '@salesforce/metadata-visualizer-core';
import { ErrorCategory } from '@salesforce/metadata-core-sdk';
import { VSCodeVisualizationEngine, type RenderCause } from '../VSCodeVisualizationEngine';
import { WebviewHost } from '../webview/WebviewHost';

jest.mock('@salesforce/metadata-plugins', () => ({ getAllVisualizers: jest.fn(() => []) }));
jest.mock('../webview/WebviewHost');
(vscode.window as any).tabGroups = { all: [] };

function createMockHost() {
  const receiveHandlers: Array<(message: any) => Promise<void> | void> = [];
  let disposeHandler: (() => void) | undefined;
  const panel = {
    webview: { asWebviewUri: jest.fn((uri: any) => uri), postMessage: jest.fn() },
    viewColumn: vscode.ViewColumn.One,
    onDidChangeViewState: jest.fn(),
    onDidDispose: jest.fn((handler) => {
      disposeHandler = handler;
      return { dispose: jest.fn() };
    }),
  };
  return {
    showLoading: jest.fn(),
    showContent: jest.fn(),
    showUnsupported: jest.fn(),
    showUnsavedChanges: jest.fn(),
    setHeaderTitle: jest.fn(),
    setCurrentRenderId: jest.fn(),
    onDidReceiveMessage: jest.fn((handler) => {
      receiveHandlers.push(handler);
      return {
        dispose: jest.fn(() => receiveHandlers.splice(receiveHandlers.indexOf(handler), 1)),
      };
    }),
    postMessage: jest.fn().mockResolvedValue(true),
    emitMessage: async (message: any) => {
      for (const handler of [...receiveHandlers]) {
        await handler(message);
      }
    },
    emitDispose: () => disposeHandler?.(),
    dispose: jest.fn(() => disposeHandler?.()),
    getPanel: jest.fn(() => panel),
  };
}

describe('VSCodeVisualizationEngine Decorated renders', () => {
  const extensionUri = vscode.Uri.file('/ext');
  const documentUri = vscode.Uri.file('/flows/Route_Support_Case.flow-meta.xml');
  const filePath = documentUri.fsPath;
  const rawDecoration = { elements: [{ name: 'Decision', note: 'secret note' }] };
  const appliedDecoration = { highlighted: ['secret-element'] };
  const options = { decoration: rawDecoration, claimedCallerId: 'salesforce.caller' };
  const filePlugin: any = {
    metadata: { id: 'flow', name: 'Flow', author: 'Test', filePatterns: ['.flow-meta.xml'] },
    parser: { parse: jest.fn() },
    canHandle: jest.fn(() => true),
  };
  const fileVisualization: FileVisualizationResult = {
    plugin: filePlugin,
    data: { parsed: true },
    source: { kind: 'file', filePath },
    rendered: { html: '<html>file viz</html>' },
  };

  let engine: VSCodeVisualizationEngine;
  let host: ReturnType<typeof createMockHost>;
  let logger: any;
  let telemetry: any;

  /** Model the framework contract: a Decoration outcome only when one was supplied. */
  const frameworkDecorationOutcome = (outcome: DecorationOutcome) =>
    jest
      .spyOn(engine, 'visualize')
      .mockImplementation(async (_filePath, _renderId, visualizeOptions) =>
        visualizeOptions?.decoration === undefined
          ? fileVisualization
          : { ...fileVisualization, decoration: outcome }
      );

  const currentRenderId = (): string => host.setCurrentRenderId.mock.calls.at(-1)?.[0];

  const requestPluginData = async (): Promise<any> => {
    const renderId = currentRenderId();
    host.postMessage.mockClear();
    await host.emitMessage({ type: 'REQUEST_PLUGIN_DATA', renderId });
    const response = host.postMessage.mock.calls.find(
      ([message]) => message.type === 'PLUGIN_DATA_RESPONSE'
    );
    return response?.[0].payload;
  };

  const everythingLoggedOrSent = (): string =>
    JSON.stringify([
      telemetry.sendEvent.mock.calls,
      telemetry.sendException.mock.calls,
      Object.values(logger).map((fn: any) => fn.mock?.calls),
    ]);

  beforeEach(() => {
    jest.clearAllMocks();
    (vscode.workspace as any).textDocuments = [];
    (vscode.workspace.getConfiguration as jest.Mock).mockImplementation(() => ({
      get: jest.fn((_: string, defaultValue?: unknown) => defaultValue),
    }));
    host = createMockHost();
    let currentPanel: ReturnType<typeof createMockHost> | undefined;
    Object.defineProperty(WebviewHost, 'currentPanel', {
      configurable: true,
      get: () => currentPanel,
    });
    (WebviewHost.createOrShow as jest.Mock).mockImplementation(() => {
      currentPanel ??= host;
      return currentPanel;
    });
    logger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      success: jest.fn(),
      debug: jest.fn(),
      createChild: jest.fn().mockReturnThis(),
    };
    telemetry = {
      sendEvent: jest.fn(),
      sendException: jest.fn(),
      createChild: jest.fn().mockReturnThis(),
      startSpan: jest.fn(() => ({
        setAttribute: jest.fn(),
        recordError: jest.fn(),
        end: jest.fn(),
      })),
    };
    const context: any = {
      fileSystem: {
        exists: jest.fn().mockResolvedValue(false),
        join: jest.fn((...parts: string[]) => parts.join('/')),
        basename: jest.fn((value: string) => value.split('/').pop() ?? value),
        extname: jest.fn(() => ''),
        normalizePath: jest.fn((value: string) => value),
      },
      logger,
      telemetry,
      reactBuildsBasePath: '/react',
    };
    const manager: any = {
      getVisualizerPluginById: jest.fn(() => undefined),
      findVisualizerPluginForFile: jest.fn(() => filePlugin),
      isSupportedFileForVisualization: jest.fn(() => true),
    };
    engine = new VSCodeVisualizationEngine(context, manager);
  });

  it('sends the applied Decoration to the plugin UI with the file data', async () => {
    const visualize = frameworkDecorationOutcome({
      status: 'applied',
      decoration: appliedDecoration,
    });

    await expect(
      engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
    ).resolves.toEqual({ ok: true });

    expect(visualize).toHaveBeenCalledWith(filePath, currentRenderId(), {
      decoration: rawDecoration,
    });
    expect(host.showContent).toHaveBeenCalledTimes(1);
    expect(await requestPluginData()).toEqual({
      data: { parsed: true },
      context: { kind: 'file', filePath, fileName: 'Route_Support_Case.flow-meta.xml' },
      fileId: currentRenderId(),
      revision: 0,
      selectableNodes: undefined,
      decoration: appliedDecoration,
    });
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.decoration.applied', {
      pluginId: 'flow',
      claimedCallerId: 'salesforce.caller',
    });
    expect(everythingLoggedOrSent()).not.toMatch(/secret/);
  });

  it.each([
    ['unsupported', 'decoration_unsupported'],
    ['rejected', 'decoration_rejected'],
  ] as const)(
    'paints the file without the Decoration when the plugin outcome is %s',
    async (status, code) => {
      frameworkDecorationOutcome({ status });

      await expect(
        engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
      ).resolves.toEqual({ ok: false, code });

      expect(host.showContent).toHaveBeenCalledTimes(1);
      expect(host.showContent.mock.calls[0][0]).toContain('file viz');
      const payload = await requestPluginData();
      expect(payload.data).toEqual({ parsed: true });
      expect(payload).not.toHaveProperty('decoration');
      expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.decoration.rejected', {
        pluginId: 'flow',
        claimedCallerId: 'salesforce.caller',
        reason: code,
      });
      expect(everythingLoggedOrSent()).not.toMatch(/secret/);
    }
  );

  it.each<RenderCause>(['manual', 'saveRefresh', 'textChangeRefresh', 'autoload'])(
    'drops the Decoration on the next %s render',
    async (cause) => {
      const visualize = frameworkDecorationOutcome({
        status: 'applied',
        decoration: appliedDecoration,
      });
      await engine.visualizeDecoratedAndRender(documentUri, extensionUri, options);

      await expect(
        engine.visualizeAndRender(documentUri, extensionUri, undefined, undefined, cause)
      ).resolves.toBe('success');

      expect(visualize).toHaveBeenLastCalledWith(filePath, currentRenderId());
      expect(await requestPluginData()).not.toHaveProperty('decoration');
    }
  );

  it('drops the Decoration when the user retries after an error', async () => {
    const visualize = frameworkDecorationOutcome({
      status: 'applied',
      decoration: appliedDecoration,
    });
    await engine.visualizeDecoratedAndRender(documentUri, extensionUri, options);
    const decoratedRenderId = currentRenderId();
    await host.emitMessage({
      type: 'PLUGIN_ERROR',
      renderId: decoratedRenderId,
      payload: { category: ErrorCategory.Rendering, message: 'iframe crashed' },
    });

    await host.emitMessage({ type: 'RETRY_VISUALIZATION', renderId: decoratedRenderId });

    expect(currentRenderId()).not.toBe(decoratedRenderId);
    expect(visualize).toHaveBeenLastCalledWith(filePath, currentRenderId());
    expect(await requestPluginData()).not.toHaveProperty('decoration');
  });

  it('reports the unsupported template as file_not_supported, while a plain render still succeeds', async () => {
    const visualize = jest.spyOn(engine, 'visualize');
    jest.spyOn(engine, 'canVisualize').mockReturnValue(false);

    await expect(
      engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
    ).resolves.toEqual({ ok: false, code: 'file_not_supported' });
    await expect(engine.visualizeAndRender(documentUri, extensionUri)).resolves.toBe('success');

    expect(host.showUnsupported).toHaveBeenCalledTimes(2);
    expect(visualize).not.toHaveBeenCalled();
  });

  it('reports the unsaved-changes template as unsaved_changes, while a plain render still succeeds', async () => {
    const visualize = jest.spyOn(engine, 'visualize');
    (vscode.workspace as any).textDocuments = [{ fileName: filePath, isDirty: true }];

    await expect(
      engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
    ).resolves.toEqual({ ok: false, code: 'unsaved_changes' });
    await expect(engine.visualizeAndRender(documentUri, extensionUri)).resolves.toBe('success');

    expect(host.showUnsavedChanges).toHaveBeenCalledTimes(2);
    expect(visualize).not.toHaveBeenCalled();
  });

  it('reports plugin_error and shows the error panel when the plugin throws while the view is drawn', async () => {
    const throwingPlugin = {
      ...filePlugin,
      parser: {
        ...filePlugin.parser,
        getVizDependentFilePaths: jest.fn().mockRejectedValue(new Error('secret failure')),
      },
    };
    jest.spyOn(engine, 'visualize').mockResolvedValue({
      ...fileVisualization,
      plugin: throwingPlugin,
      decoration: { status: 'applied', decoration: appliedDecoration },
    });

    await expect(
      engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
    ).resolves.toEqual({ ok: false, code: 'plugin_error' });

    expect(host.showContent).toHaveBeenCalledTimes(1);
    expect(host.showContent.mock.calls[0][0]).toContain('Unable to display the visualization.');
    expect(await requestPluginData()).toBeUndefined();
    expect(telemetry.sendEvent).toHaveBeenCalledWith('visualization.decoration.rejected', {
      claimedCallerId: 'salesforce.caller',
      reason: 'plugin_error',
    });
    expect(everythingLoggedOrSent()).not.toMatch(/secret/);
  });

  it('opens no text editor', async () => {
    const showTextDocument = jest.fn();
    (vscode.window as any).showTextDocument = showTextDocument;
    frameworkDecorationOutcome({ status: 'applied', decoration: appliedDecoration });

    await engine.visualizeDecoratedAndRender(documentUri, extensionUri, options);

    expect(showTextDocument).not.toHaveBeenCalled();
  });

  it('reports a failed, superseded or disposed render by code only', async () => {
    const visualize = jest.spyOn(engine, 'visualize').mockResolvedValueOnce(null);
    await expect(
      engine.visualizeDecoratedAndRender(documentUri, extensionUri, options)
    ).resolves.toEqual({ ok: false, code: 'plugin_error' });

    let resolveSuperseded!: (value: FileVisualizationResult) => void;
    visualize.mockReturnValueOnce(new Promise((resolve) => (resolveSuperseded = resolve)));
    const superseded = engine.visualizeDecoratedAndRender(documentUri, extensionUri, options);
    await new Promise((resolve) => setImmediate(resolve));
    visualize.mockResolvedValueOnce(fileVisualization);
    await engine.visualizeAndRender(documentUri, extensionUri);
    resolveSuperseded(fileVisualization);
    await expect(superseded).resolves.toEqual({ ok: false, code: 'superseded' });

    let resolveDisposed!: (value: FileVisualizationResult) => void;
    visualize.mockReturnValueOnce(new Promise((resolve) => (resolveDisposed = resolve)));
    const disposed = engine.visualizeDecoratedAndRender(documentUri, extensionUri, options);
    await new Promise((resolve) => setImmediate(resolve));
    host.emitDispose();
    resolveDisposed(fileVisualization);
    await expect(disposed).resolves.toEqual({ ok: false, code: 'cancelled' });
  });
});
