/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { registerListeners } from '../registerListeners';
import { VisualizationMode } from '../../types/VisualizationMode';

// registerListeners registers workspace.onDidChangeTextDocument, which the shared
// vscode mock does not define — add it here.
(vscode.workspace as any).onDidChangeTextDocument = jest.fn();

describe('registerListeners — automatic file render causes', () => {
  const PARSED_TEXT = '<Flow/>';
  let context: any;
  let engine: any;
  let telemetry: any;
  let activeEditorHandler: (editor: any) => Promise<void>;
  let saveHandler: (doc: any) => Promise<void>;
  let textChangeHandler: (event: any) => Promise<void>;
  let pathSequence = 0;

  beforeEach(() => {
    jest.useFakeTimers();
    jest.clearAllMocks();

    (vscode.window.onDidChangeActiveTextEditor as jest.Mock).mockImplementation((cb: any) => {
      activeEditorHandler = cb;
      return { dispose: jest.fn() };
    });
    (vscode.workspace.onDidSaveTextDocument as jest.Mock).mockImplementation((cb: any) => {
      saveHandler = cb;
      return { dispose: jest.fn() };
    });
    (vscode.workspace.onDidChangeTextDocument as jest.Mock).mockImplementation((cb: any) => {
      textChangeHandler = cb;
      return { dispose: jest.fn() };
    });
    (vscode.workspace.onDidChangeConfiguration as jest.Mock).mockReturnValue({
      dispose: jest.fn(),
    });
    (vscode.window as any).activeTextEditor = undefined;

    context = { subscriptions: [], extensionUri: vscode.Uri.file('/ext') };
    engine = {
      activeVizPaths: [],
      isParsedText: jest.fn(async (_filePath: string, text: string) => text === PARSED_TEXT),
      canVisualize: jest.fn().mockReturnValue(true),
      visualizeAndRender: jest.fn().mockResolvedValue(undefined),
      getConfig: jest.fn(() => ({ get: jest.fn(() => true) })),
      getFileSystem: jest.fn(() => ({ extname: jest.fn(() => '.xml') })),
      getLogger: jest.fn(() => ({ warn: jest.fn() })),
      getSession: jest.fn(() => undefined),
    };
    telemetry = {
      sendEvent: jest.fn(),
      withSpan: jest
        .fn()
        .mockImplementation(async (_n: string, fn: any) => fn({ setAttribute: jest.fn() })),
    };

    registerListeners(context, engine, telemetry);
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  it('forwards the autoload cause from an active-editor change', async () => {
    const uri = vscode.Uri.file(`/autoload-${++pathSequence}.xml`);

    await activeEditorHandler({ document: { fileName: uri.fsPath, uri } });
    await jest.runOnlyPendingTimersAsync();

    expect(engine.visualizeAndRender).toHaveBeenCalledWith(
      uri,
      context.extensionUri,
      VisualizationMode.PRO_CODE,
      undefined,
      'autoload'
    );
  });

  it('deduplicates a successful autoload and suppresses duplicate events while pending', async () => {
    let resolveRender!: (value: string) => void;
    engine.visualizeAndRender.mockReturnValue(
      new Promise((resolve) => {
        resolveRender = resolve;
      })
    );
    const uri = vscode.Uri.file(`/pending-${++pathSequence}.xml`);
    const editor = { document: { fileName: uri.fsPath, uri } };

    await activeEditorHandler(editor);
    jest.advanceTimersByTime(50);
    await activeEditorHandler(editor);
    expect(engine.visualizeAndRender).toHaveBeenCalledTimes(1);

    resolveRender('success');
    await Promise.resolve();
    await activeEditorHandler(editor);
    jest.advanceTimersByTime(50);
    expect(engine.visualizeAndRender).toHaveBeenCalledTimes(1);
  });

  it('does not cancel a scheduled autoload when the same editor event repeats', async () => {
    engine.visualizeAndRender.mockResolvedValue('success');
    const uri = vscode.Uri.file(`/scheduled-${++pathSequence}.xml`);
    const editor = { document: { fileName: uri.fsPath, uri } };

    await activeEditorHandler(editor);
    await activeEditorHandler(editor);
    await jest.runOnlyPendingTimersAsync();

    expect(engine.visualizeAndRender).toHaveBeenCalledTimes(1);
  });

  for (const outcome of ['failed', 'superseded', 'disposed'] as const) {
    it(`allows retry after a ${outcome} outcome`, async () => {
      engine.visualizeAndRender.mockResolvedValue(outcome);
      const uri = vscode.Uri.file(`/retry-${outcome}-${++pathSequence}.xml`);
      const editor = { document: { fileName: uri.fsPath, uri } };

      await activeEditorHandler(editor);
      await jest.runOnlyPendingTimersAsync();
      await activeEditorHandler(editor);
      await jest.runOnlyPendingTimersAsync();

      expect(engine.visualizeAndRender).toHaveBeenCalledTimes(2);
    });
  }

  it('starts the final A request in an A to B to A sequence while the first A is unresolved', async () => {
    let resolveFirst!: (value: string) => void;
    engine.visualizeAndRender
      .mockReturnValueOnce(new Promise((resolve) => (resolveFirst = resolve)))
      .mockResolvedValueOnce('success');
    const a = vscode.Uri.file(`/a-${++pathSequence}.xml`);
    const b = vscode.Uri.file(`/b-${++pathSequence}.xml`);
    const editorA = { document: { fileName: a.fsPath, uri: a } };
    const editorB = { document: { fileName: b.fsPath, uri: b } };

    await activeEditorHandler(editorA);
    jest.advanceTimersByTime(50);
    await Promise.resolve();
    await activeEditorHandler(editorB);
    await activeEditorHandler(editorA);
    await jest.runOnlyPendingTimersAsync();

    expect(engine.visualizeAndRender).toHaveBeenCalledTimes(2);
    expect(engine.visualizeAndRender.mock.calls[1][0]).toEqual(a);
    resolveFirst('superseded');
  });

  it('returns to the last successful A while B is pending', async () => {
    engine.visualizeAndRender.mockResolvedValue('success');
    const a = vscode.Uri.file(`/successful-a-${++pathSequence}.xml`);
    const b = vscode.Uri.file(`/pending-b-${++pathSequence}.xml`);
    const editorA = { document: { fileName: a.fsPath, uri: a } };
    const editorB = { document: { fileName: b.fsPath, uri: b } };

    await activeEditorHandler(editorA);
    await jest.runOnlyPendingTimersAsync();
    await activeEditorHandler(editorB);
    await activeEditorHandler(editorA);
    await jest.runOnlyPendingTimersAsync();

    expect(engine.visualizeAndRender).toHaveBeenCalledTimes(2);
    expect(engine.visualizeAndRender.mock.calls[1][0]).toEqual(a);
  });

  it('forwards the saveRefresh cause without a payload-preview guard', async () => {
    const uri = vscode.Uri.file('/save.xml');
    const document = { fileName: uri.fsPath, uri };
    (vscode.window as any).visibleTextEditors = [{ document }];

    await saveHandler(document);

    expect(engine.visualizeAndRender).toHaveBeenCalledWith(
      uri,
      context.extensionUri,
      VisualizationMode.PRO_CODE,
      undefined,
      'saveRefresh'
    );
  });

  it('forwards the textChangeRefresh cause for an active visualization path', async () => {
    const uri = vscode.Uri.file('/dependency.xml');
    engine.activeVizPaths = [uri.fsPath];

    await textChangeHandler({
      document: { fileName: uri.fsPath, uri, getText: () => '<Flow>edited</Flow>' },
    });
    await jest.runOnlyPendingTimersAsync();

    expect(engine.visualizeAndRender).toHaveBeenCalledWith(
      uri,
      context.extensionUri,
      VisualizationMode.PRO_CODE,
      undefined,
      'textChangeRefresh'
    );
  });

  it('does not refresh when the document holds the text the panel already parsed', async () => {
    const uri = vscode.Uri.file('/flow.xml');
    engine.activeVizPaths = [uri.fsPath];

    await textChangeHandler({
      document: { fileName: uri.fsPath, uri, getText: () => PARSED_TEXT },
    });
    await jest.runOnlyPendingTimersAsync();

    expect(engine.isParsedText).toHaveBeenCalledWith(uri.fsPath, PARSED_TEXT);
    expect(engine.visualizeAndRender).not.toHaveBeenCalled();
  });
});
