/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { ITelemetry } from '@salesforce/metadata-core-sdk';
import {
  VSCodeVisualizationEngine,
  type FileRenderOutcome,
} from '../visualization/VSCodeVisualizationEngine';
import { WebviewHost } from '../visualization/webview/WebviewHost';
import { VisualizationMode } from '../types/VisualizationMode';

/**
 * Register event listeners for automatic visualization updates
 *
 * Uses VSCodeVisualizationEngine which handles both parsing and rendering
 */
export function registerListeners(
  context: vscode.ExtensionContext,
  engine: VSCodeVisualizationEngine,
  telemetry?: ITelemetry
): void {
  let debounceTimer: NodeJS.Timeout | undefined;
  let pendingAutoload: { filePath: string; token: symbol } | undefined;
  let lastSuccessfullyProcessedFile: string | undefined;

  /**
   * Check if autoLoadVisualization is enabled
   */
  function isAutoLoadEnabled(): boolean {
    return engine.getConfig().get<boolean>('autoLoadVisualization', false) ?? false;
  }

  /**
   * Update context variable based on file visualization capability
   * Bascially checks if the active file opened has a registered visualization, if so returns true via engine.canVisualize
   */
  async function setShowVisualizationBtnContext(canVisualize: boolean): Promise<void> {
    await vscode.commands.executeCommand(
      'setContext',
      'sf.metadata.viz.ctx.showVisualizationButton',
      canVisualize
    );
  }

  // Update context variable when active editor changes
  const onDidChangeActiveTextEditor = vscode.window.onDidChangeActiveTextEditor(
    async (editor: vscode.TextEditor | undefined) => {
      if (!editor) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
          pendingAutoload = undefined;
        }
        await setShowVisualizationBtnContext(false);
        return;
      }

      const filePath = editor.document.fileName;

      // Update context variable based on file visualization capability
      await setShowVisualizationBtnContext(engine.canVisualize(filePath));

      // Only auto-load if autoLoadVisualization is enabled
      if (!isAutoLoadEnabled()) {
        if (debounceTimer) {
          clearTimeout(debounceTimer);
          debounceTimer = undefined;
        }
        pendingAutoload = undefined;
        lastSuccessfullyProcessedFile = undefined;

        // Track context preservation when autoload is disabled
        sendContextPreservedEvent(engine, telemetry, filePath, 'autoloadDisabled');
        return;
      }

      // Suppress duplicate events for the latest scheduled/running autoload.
      // A last-success match is suppressible only when no different request is
      // pending: returning from B to A must supersede B even if A was the last
      // successful view.
      if (
        filePath === pendingAutoload?.filePath ||
        (!pendingAutoload && filePath === lastSuccessfullyProcessedFile)
      ) {
        return;
      }

      // A different editor event replaces a render that is still only in its
      // debounce window. Running renders have debounceTimer cleared below and
      // are superseded when the new render begins.
      if (debounceTimer) {
        clearTimeout(debounceTimer);
        debounceTimer = undefined;
        pendingAutoload = undefined;
      }

      // Show side panel visualization
      if (engine.canVisualize(filePath)) {
        const token = Symbol(filePath);
        pendingAutoload = { filePath, token };
        // Debounce to prevent rapid re-renders
        debounceTimer = setTimeout(async () => {
          debounceTimer = undefined;
          try {
            let outcome: FileRenderOutcome;
            if (telemetry) {
              outcome = await telemetry.withSpan(
                'command.autoload',
                async (span) => {
                  span.setAttribute('trigger', 'onDidChangeActiveTextEditor');
                  span.setAttribute(
                    'fileExtension',
                    engine.getFileSystem().extname(filePath) || 'unknown'
                  );
                  return engine.visualizeAndRender(
                    editor.document.uri,
                    context.extensionUri,
                    VisualizationMode.PRO_CODE,
                    undefined,
                    'autoload'
                  );
                },
                { commandId: 'sf.metadata.viz.autoload' }
              );
            } else {
              // Fallback when telemetry is not available
              outcome = await engine.visualizeAndRender(
                editor.document.uri,
                context.extensionUri,
                VisualizationMode.PRO_CODE,
                undefined,
                'autoload'
              );
            }
            if (pendingAutoload?.token === token && outcome === 'success') {
              lastSuccessfullyProcessedFile = filePath;
            }
          } catch {
            // Error already recorded by withSpan (status: 'error', errorType, errorMessage)
          } finally {
            if (pendingAutoload?.token === token) {
              pendingAutoload = undefined;
            }
          }
        }, 50);
      } else {
        pendingAutoload = undefined;
        lastSuccessfullyProcessedFile = undefined;

        // Track context preservation when the new file has no matching plugin
        sendContextPreservedEvent(engine, telemetry, filePath, 'fileNotVisualizable');
      }
    }
  );

  const onDidChangeTextDocument = vscode.workspace.onDidChangeTextDocument(async (e) => {
    const document = e.document;
    // Show loading only if the panel is showing visualization
    // of the current file or its dependencies, and not for the text it already parsed
    if (
      engine.canVisualize(document.fileName) &&
      engine.activeVizPaths.some((path) => path === document.fileName)
    ) {
      const text = document.getText();
      setTimeout(async () => {
        if (await engine.isParsedText(document.fileName, text)) {
          return;
        }
        await engine.visualizeAndRender(
          document.uri,
          context.extensionUri,
          VisualizationMode.PRO_CODE,
          undefined,
          'textChangeRefresh'
        );
      }, 10);
    }
  });

  // Refresh visualization panel when files are saved
  const onDidSaveTextDocument = vscode.workspace.onDidSaveTextDocument(
    async (document: vscode.TextDocument) => {
      // Only auto-refresh if autoLoadVisualization is enabled
      if (!isAutoLoadEnabled()) {
        return;
      }

      const editor = vscode.window.visibleTextEditors.find(
        (editor) => editor.document === document
      );
      if (!editor) {
        return;
      }

      // Refresh side panel visualization if file can be visualized
      if (engine.canVisualize(document.fileName)) {
        await engine.visualizeAndRender(
          document.uri,
          context.extensionUri,
          VisualizationMode.PRO_CODE,
          undefined,
          'saveRefresh'
        );
      }
    }
  );

  // Track settings changes for telemetry (Auto-Open & Decoupled Mode)
  const SETTINGS_TO_TRACK = ['autoLoadVisualization'] as const;
  const CONFIG_SECTION = 'salesforce.metadataVisualizer';

  const onDidChangeConfiguration = vscode.workspace.onDidChangeConfiguration((event) => {
    if (!telemetry || !event.affectsConfiguration(CONFIG_SECTION)) {
      return;
    }
    try {
      const config = vscode.workspace.getConfiguration(CONFIG_SECTION);
      for (const key of SETTINGS_TO_TRACK) {
        if (event.affectsConfiguration(`${CONFIG_SECTION}.${key}`)) {
          const newValue = config.get(key);
          telemetry.sendEvent('settings.changed', {
            settingKey: key,
            newValue: String(newValue ?? ''),
          });
        }
      }
    } catch (error) {
      engine.getLogger().warn('[Telemetry] Failed to send settings.changed event:', error);
    }
  });

  // Initialize context variable on startup
  const activeEditor = vscode.window.activeTextEditor;
  if (activeEditor) {
    setShowVisualizationBtnContext(engine.canVisualize(activeEditor.document.fileName));
  } else {
    setShowVisualizationBtnContext(false);
  }

  context.subscriptions.push(
    onDidChangeActiveTextEditor,
    onDidChangeTextDocument,
    onDidSaveTextDocument,
    onDidChangeConfiguration
  );
}

/**
 * Send context preservation event when the active editor changes
 * but the visualization panel stays on the previous file.
 */
function sendContextPreservedEvent(
  engine: VSCodeVisualizationEngine,
  telemetry: ITelemetry | undefined,
  newEditorFilePath: string,
  reason: 'autoloadDisabled' | 'fileNotVisualizable'
): void {
  if (!telemetry) {
    return;
  }
  try {
    const webviewHost = WebviewHost.currentPanel;
    if (!webviewHost || !webviewHost.isVisible()) {
      return;
    }

    const session = engine.getSession();
    if (!session) {
      return;
    }

    // Only send if the viz is showing a different file than the new editor
    if (session.currentFilePath === newEditorFilePath) {
      return;
    }

    telemetry.sendEvent('session.contextPreserved', {
      sessionId: session.sessionId,
      reason,
      preservedPluginId: session.currentPluginId,
      preservedFileExtension: session.currentFileExtension,
      newEditorFileExtension: engine.getFileSystem().extname(newEditorFilePath) || 'unknown',
    });
  } catch (error) {
    engine.getLogger().warn('[Telemetry] Failed to send session.contextPreserved event:', error);
  }
}
