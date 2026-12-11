/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import * as vscode from 'vscode';
import { ITelemetry } from '@salesforce/metadata-core-sdk';
import { RegisteredPlugin } from '@salesforce/metadata-visualizer-core';
import { VSCodeVisualizationEngine } from '../visualization/VSCodeVisualizationEngine';
import { VisualizerInfo } from '../types/VisualizerInfo';
import {
  ShowVisualizerDataResult,
  type ShowVisualizerDataFailureCode,
} from '../types/ShowVisualizerData';
import {
  ShowDecoratedVisualizerResult,
  type ShowDecoratedVisualizerFailureCode,
} from '../types/ShowDecoratedVisualizer';
import { UpdateVisualizerDataResult } from '../types/UpdateVisualizerData';
import { validateAndSnapshotPayload } from '../utils/validatePayload';
import { PayloadTelemetryEvent } from '../telemetry/payloadTelemetry';
import { DecorationTelemetryEvent } from '../telemetry/decorationTelemetry';

const normalizeIdentifier = (value: unknown): string | undefined => {
  if (typeof value !== 'string') {
    return undefined;
  }
  const normalized = value.trim();
  return normalized.length >= 1 && normalized.length <= 128 ? normalized : undefined;
};

type CommandEnvelopeResult =
  | { ok: true; values: Record<string, unknown> }
  | { ok: false; unsafe: boolean };

/** Read the cross-extension command envelope without invoking accessors. */
const readCommandEnvelope = (
  value: unknown,
  requiredKeys: readonly string[]
): CommandEnvelopeResult => {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return { ok: false, unsafe: false };
  }
  try {
    const prototype = Reflect.getPrototypeOf(value);
    if (prototype !== Object.prototype && prototype !== null) {
      return { ok: false, unsafe: true };
    }
    const values: Record<string, unknown> = {};
    for (const key of requiredKeys) {
      const descriptor = Object.getOwnPropertyDescriptor(value, key);
      if (!descriptor) {
        return { ok: false, unsafe: false };
      }
      if (!descriptor.enumerable || !('value' in descriptor)) {
        return { ok: false, unsafe: true };
      }
      values[key] = descriptor.value as unknown;
    }
    return { ok: true, values };
  } catch {
    return { ok: false, unsafe: true };
  }
};

type CallerCheckResult =
  | { ok: true; claimedCallerId: string }
  | { ok: false; code: 'invalid_arguments' }
  | { ok: false; code: 'caller_not_installed'; claimedCallerId: string };

/**
 * VS Code exposes only a caller-provided extension id. Installation and
 * equality checks provide correlation, not caller authentication.
 */
const checkCaller = (callerIdValue: unknown): CallerCheckResult => {
  const claimedCallerId = normalizeIdentifier(callerIdValue);
  if (!claimedCallerId) {
    return { ok: false, code: 'invalid_arguments' };
  }
  if (!vscode.extensions.getExtension(claimedCallerId)) {
    return { ok: false, code: 'caller_not_installed', claimedCallerId };
  }
  return { ok: true, claimedCallerId };
};

const readPayloadCommandEnvelope = (value: unknown): CommandEnvelopeResult =>
  readCommandEnvelope(value, ['callerId', 'pluginId', 'data']);

const readPayloadUpdateEnvelope = (value: unknown): CommandEnvelopeResult => {
  const envelope = readCommandEnvelope(value, ['renderId', 'data']);
  if (!envelope.ok) {
    return envelope;
  }
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, 'updateToken');
    if (!descriptor) {
      return { ok: true, values: { ...envelope.values, updateToken: undefined } };
    }
    if (!descriptor.enumerable || !('value' in descriptor)) {
      return { ok: false, unsafe: true };
    }
    return { ok: true, values: { ...envelope.values, updateToken: descriptor.value } };
  } catch {
    return { ok: false, unsafe: true };
  }
};

/**
 * Infer the UI trigger that initiated a visualization command.
 * VS Code doesn't expose which surface invoked a command, so we infer from the arguments.
 * Editor title button is handled by a dedicated wrapper command for precise attribution.
 */
function inferVisualizationTrigger(uriOrPath: vscode.Uri | string | undefined): string {
  if (uriOrPath instanceof vscode.Uri) {
    return 'contextMenu';
  }
  if (typeof uriOrPath === 'string') {
    return 'externalExtension';
  }
  return 'commandPalette';
}

/**
 * Register all VS Code commands
 *
 * Uses VSCodeVisualizationEngine which handles both parsing and rendering
 */
export function registerCommands(
  context: vscode.ExtensionContext,
  engine: VSCodeVisualizationEngine,
  telemetry: ITelemetry
): void {
  const largePayloadState = new Map<string, Map<string, boolean>>();
  const clearLargePayloadPlugin = (pluginId: string): void => {
    for (const [claimedCallerId, plugins] of largePayloadState) {
      plugins.delete(pluginId);
      if (plugins.size === 0) {
        largePayloadState.delete(claimedCallerId);
      }
    }
  };
  const unsubscribeRegistry = engine.getPluginManager().onDidChangePluginRegistry((event) => {
    if (event.type === 'unregistered') {
      clearLargePayloadPlugin(event.pluginId);
    }
  });
  context.subscriptions.push({
    dispose: () => {
      unsubscribeRegistry();
      largePayloadState.clear();
    },
  });

  const validatePayloadSubmission = (
    callerIdValue: unknown,
    pluginIdValue: unknown,
    data: unknown
  ):
    | { ok: true; claimedCallerId: string; pluginId: string; snapshot: unknown }
    | { ok: false; code: ShowVisualizerDataFailureCode } => {
    const caller = checkCaller(callerIdValue);
    const pluginId = normalizeIdentifier(pluginIdValue);
    if (
      !pluginId ||
      (!caller.ok && caller.code === 'invalid_arguments') ||
      data === null ||
      data === undefined
    ) {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'invalid_arguments',
      });
      return { ok: false, code: 'invalid_arguments' };
    }

    if (!caller.ok) {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'caller_not_installed',
        claimedCallerId: caller.claimedCallerId,
        pluginId,
      });
      engine.getLogger().warn('Rejected in-memory visualization from an unknown caller.');
      return { ok: false, code: 'caller_not_installed' };
    }
    const { claimedCallerId } = caller;

    const status = engine.getPluginManager().getPluginStatus(pluginId);
    if (!status) {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'plugin_not_found',
        claimedCallerId,
        pluginId,
      });
      return { ok: false, code: 'plugin_not_found' };
    }
    if (status.availability === 'disabled') {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'plugin_disabled',
        claimedCallerId,
        pluginId,
      });
      return { ok: false, code: 'plugin_disabled' };
    }
    if (status.availability === 'unavailable' || !status.plugin) {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'plugin_unavailable',
        claimedCallerId,
        pluginId,
      });
      return { ok: false, code: 'plugin_unavailable' };
    }
    if (!status.payloadCapable) {
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: 'plugin_not_payload_capable',
        claimedCallerId,
        pluginId,
      });
      return { ok: false, code: 'plugin_not_payload_capable' };
    }

    const inspection = validateAndSnapshotPayload(data);
    if (!inspection.valid) {
      const code = inspection.reason === 'too_large' ? 'payload_too_large' : 'unsafe_payload';
      telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
        status: 'invalid',
        reason: inspection.reason,
        claimedCallerId,
        pluginId,
      });
      engine.getLogger().warn(`Rejected in-memory visualization payload: ${inspection.reason}.`);
      return { ok: false, code };
    }

    const callerState = largePayloadState.get(claimedCallerId) ?? new Map<string, boolean>();
    const wasLarge = callerState.get(pluginId) ?? false;
    callerState.set(pluginId, inspection.exceedsSoftLimit);
    largePayloadState.set(claimedCallerId, callerState);
    if (inspection.exceedsSoftLimit && !wasLarge) {
      telemetry.sendEvent(
        PayloadTelemetryEvent.LARGE_PAYLOAD,
        { claimedCallerId, pluginId, sizeBand: 'over_256k' },
        { payloadBytes: inspection.byteSize }
      );
    }

    return { ok: true, claimedCallerId, pluginId, snapshot: inspection.snapshot };
  };

  // Visualize command - mode-agnostic, opens in rightmost column
  // Accepts either a vscode.Uri (from context menus) or a string path (from external extensions)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.showVisualizer',
      (uriOrPath?: vscode.Uri | string) => {
        const trigger = inferVisualizationTrigger(uriOrPath);
        let uri: vscode.Uri | undefined;
        if (typeof uriOrPath === 'string') {
          uri = resolvePathToUri(uriOrPath, engine);
        } else {
          uri = uriOrPath;
        }

        return commandWrapper(
          'sf.metadata.viz.showVisualizer',
          telemetry,
          () => visualizeHandler(uri, context, engine),
          { entryPoint: trigger },
          { reportDetailedException: true }
        );
      }
    )
  );

  // Thin wrapper for editor title button — VS Code menus don't support custom args,
  // so a dedicated command is needed to distinguish editor title from context menu clicks.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.showVisualizerFromEditorTitle',
      (uri?: vscode.Uri) => {
        return commandWrapper(
          'sf.metadata.viz.showVisualizer',
          telemetry,
          () => visualizeHandler(uri, context, engine),
          { entryPoint: 'editorTitle' },
          { reportDetailedException: true }
        );
      }
    )
  );

  // Maximize visualizer
  // This command will invoke the native maximize group command which will expand the current active tab group to full width
  // Additionally will preserve the opened tabs in other columns upon minimizing. Minimize icon is show upon executing maximize toggle.
  context.subscriptions.push(
    vscode.commands.registerCommand('sf.metadata.viz.visualizeFullScreen', () =>
      commandWrapper(
        'sf.metadata.viz.visualizeFullScreen',
        telemetry,
        () => {
          // This command is the key: it uses the built-in command.
          vscode.commands.executeCommand('workbench.action.toggleMaximizeEditorGroup');
        },
        {},
        { reportDetailedException: true }
      )
    )
  );

  // List plugins
  context.subscriptions.push(
    vscode.commands.registerCommand('sf.metadata.viz.listPlugins', () =>
      commandWrapper(
        'sf.metadata.viz.listPlugins',
        telemetry,
        () => {
          const plugins = engine.getPluginManager().getAllVisualizerPlugins();

          if (plugins.length === 0) {
            vscode.window.showInformationMessage('No visualizer plugins loaded.');
            return;
          }

          const pluginInfo = plugins
            .map((p: RegisteredPlugin) => {
              return (
                `• ${p.metadata.name}\n` +
                `  Author: ${p.metadata.author}\n` +
                `  Supports: ${p.metadata.filePatterns.join(', ')}`
              );
            })
            .join('\n\n');

          vscode.window.showInformationMessage(
            `Loaded Plugins (${plugins.length}):\n\n${pluginInfo}`,
            {
              modal: true,
            }
          );
        },
        {},
        { reportDetailedException: true }
      )
    )
  );

  // *** In-memory payload render command (programmatic-only) ***
  // Lets another extension push a typed payload to be visualized by a plugin
  // selected by id, with no file on disk. Hidden from the command palette
  // ("when": "false" in package.json contributions) — invoked only via
  // executeCommand by a host that already holds the payload + plugin id.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.showVisualizerData',
      async (arg?: unknown): Promise<ShowVisualizerDataResult> => {
        const envelope = readPayloadCommandEnvelope(arg);
        if (!envelope.ok) {
          telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
            status: 'invalid',
            reason: envelope.unsafe ? 'unsafe_shape' : 'invalid_arguments',
          });
          return {
            ok: false,
            code: envelope.unsafe ? 'unsafe_payload' : 'invalid_arguments',
          };
        }
        const validated = validatePayloadSubmission(
          envelope.values.callerId,
          envelope.values.pluginId,
          envelope.values.data
        );
        if (!validated.ok) {
          return validated;
        }
        const { claimedCallerId, pluginId, snapshot } = validated;

        return commandWrapper(
          'sf.metadata.viz.showVisualizerData',
          telemetry,
          () =>
            engine.visualizeDataAndRender(snapshot, context.extensionUri, {
              pluginId,
              claimedCallerId,
            }),
          { entryPoint: 'externalExtension', pluginId, claimedCallerId }
        );
      }
    )
  );

  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.updateVisualizerData',
      async (arg?: unknown): Promise<UpdateVisualizerDataResult> => {
        const envelope = readPayloadUpdateEnvelope(arg);
        if (!envelope.ok) {
          telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
            status: 'invalid',
            reason: envelope.unsafe ? 'unsafe_shape' : 'invalid_arguments',
          });
          return {
            ok: false,
            code: envelope.unsafe ? 'unsafe_payload' : 'invalid_arguments',
          };
        }
        const renderId = normalizeIdentifier(envelope.values.renderId);
        if (!renderId) {
          return { ok: false, code: 'invalid_arguments' };
        }
        const authorization = engine.authorizePayloadUpdate(renderId, envelope.values.updateToken);
        if (!authorization.ok) {
          telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
            status: 'invalid',
            reason: authorization.code,
          });
          return authorization;
        }
        const validated = validatePayloadSubmission(
          authorization.claimedCallerId,
          authorization.pluginId,
          envelope.values.data
        );
        if (!validated.ok) {
          return validated;
        }
        const { claimedCallerId, pluginId, snapshot } = validated;
        return commandWrapper(
          'sf.metadata.viz.updateVisualizerData',
          telemetry,
          () =>
            engine.updateVisualizerData(snapshot, {
              renderId,
              updateToken: authorization.updateToken,
            }),
          { entryPoint: 'externalExtension', pluginId, claimedCallerId }
        );
      }
    )
  );

  // *** Decorated File render command (programmatic-only) ***
  // Lets another extension render a workspace file with a Decoration that the
  // file's plugin checks against its parsed data, for that one render. Hidden
  // from the command palette ("when": "false" in package.json contributions).
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.showDecoratedVisualizer',
      async (arg?: unknown): Promise<ShowDecoratedVisualizerResult> => {
        const refuse = (
          code: ShowDecoratedVisualizerFailureCode,
          claimedCallerId?: string
        ): ShowDecoratedVisualizerResult => {
          telemetry.sendEvent(
            DecorationTelemetryEvent.REJECTED,
            claimedCallerId === undefined ? { reason: code } : { claimedCallerId, reason: code }
          );
          return { ok: false, code };
        };

        const envelope = readCommandEnvelope(arg, ['callerId', 'filePath', 'decoration']);
        if (!envelope.ok) {
          return refuse(envelope.unsafe ? 'unsafe_decoration' : 'invalid_arguments');
        }
        const { callerId, filePath, decoration } = envelope.values;
        if (decoration === null || decoration === undefined) {
          return refuse('invalid_arguments');
        }

        const caller = checkCaller(callerId);
        if (!caller.ok) {
          if (caller.code === 'invalid_arguments') {
            return refuse(caller.code);
          }
          engine.getLogger().warn('Rejected decorated visualization from an unknown caller.');
          return refuse(caller.code, caller.claimedCallerId);
        }
        const { claimedCallerId } = caller;

        const inspection = validateAndSnapshotPayload(decoration);
        if (!inspection.valid) {
          engine.getLogger().warn(`Rejected Decoration: ${inspection.reason}.`);
          return refuse(
            inspection.reason === 'too_large' ? 'decoration_too_large' : 'unsafe_decoration',
            claimedCallerId
          );
        }

        const uri =
          typeof filePath === 'string' && filePath.length > 0
            ? resolvePathToUri(filePath, engine)
            : undefined;
        if (!uri) {
          return refuse('invalid_arguments', claimedCallerId);
        }

        return commandWrapper(
          'sf.metadata.viz.showDecoratedVisualizer',
          telemetry,
          () =>
            engine.visualizeDecoratedAndRender(uri, context.extensionUri, {
              decoration: inspection.snapshot,
              claimedCallerId,
            }),
          { entryPoint: 'externalExtension', claimedCallerId }
        );
      }
    )
  );

  // *** A4D Integration Command ***
  // These commands expose visualization capabilities for cross-extension communication
  // with Agentforce Vibes (cline-fork). They are hidden from the command palette.

  // Get visualizer info for a file (null = not visualizable)
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.getVisualizerInfo',
      (filePath: string): VisualizerInfo | null => {
        if (!filePath || !engine.canVisualize(filePath)) {
          return null;
        }
        const plugin = engine.getPluginManager().findVisualizerPluginForFile(filePath);
        if (!plugin) {
          return null;
        }
        return {
          pluginId: plugin.metadata.id,
          pluginName: plugin.metadata.name,
        };
      }
    )
  );
}

/**
 * Resolves a file path (absolute or relative) to a vscode.Uri.
 * Relative paths are resolved against the first workspace folder.
 * Uses the standard URL API for resolution, except Windows absolute paths
 * (drive letter or UNC), which URL would misread as a scheme (`C:/...` -> `c:`).
 */
function resolvePathToUri(
  filePath: string,
  engine: VSCodeVisualizationEngine
): vscode.Uri | undefined {
  if (!filePath) {
    return undefined;
  }

  if (/^[A-Za-z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\')) {
    return vscode.Uri.file(filePath);
  }

  const workspaceFolders = vscode.workspace.workspaceFolders;
  if (!workspaceFolders || workspaceFolders.length === 0) {
    engine.getLogger().warn('No workspace folder found to resolve relative path:', filePath);
    return undefined;
  }

  const base = workspaceFolders[0].uri.toString();
  const baseWithSlash = base.endsWith('/') ? base : `${base}/`;
  const normalizedPath = filePath.replace(/\\/g, '/');
  const resolved = new URL(normalizedPath, baseWithSlash);
  return vscode.Uri.parse(resolved.toString());
}

async function commandWrapper<T>(
  commandId: string,
  telemetry: ITelemetry,
  fn: () => Promise<T> | T,
  properties: Record<string, string> = {},
  options: { reportDetailedException?: true } = {}
): Promise<T> {
  const start = Date.now();
  try {
    const result = await fn();
    const status =
      typeof result === 'object' && result !== null && 'ok' in result && result.ok === false
        ? 'failure'
        : 'success';
    telemetry.sendEvent(
      'command.executed',
      { commandId, status, ...properties },
      { executionTimeMs: Date.now() - start }
    );
    return result;
  } catch (error) {
    telemetry.sendEvent(
      'command.error',
      { commandId, status: 'error', ...properties },
      { executionTimeMs: Date.now() - start }
    );
    const reportedError = options.reportDetailedException
      ? error
      : new Error('Visualizer command failed.');
    telemetry.sendException('command.error', reportedError, {
      commandId,
      ...properties,
    });
    throw error;
  }
}

/**
 * Handles the visualization logic
 */
const visualizeHandler = async (
  uri: vscode.Uri | undefined,
  context: vscode.ExtensionContext,
  engine: VSCodeVisualizationEngine
): Promise<void> => {
  // 1. Determine the target file
  // If triggered from Explorer, 'uri' is provided.
  // If triggered from Command Palette/Shortcut, use active editor.
  let targetUri = uri;
  if (!targetUri && vscode.window.activeTextEditor) {
    targetUri = vscode.window.activeTextEditor.document.uri;
  }

  if (!targetUri) {
    vscode.window.showInformationMessage('Please select a file to visualize.');
    return;
  }

  // If triggered from explorer/context, ensure the file is open in the editor (Col 1)
  // This ensures we get the split view (Text Left | Visualizer Right)
  // BUT: Only force this if the file is not already visible.
  // If it is visible (e.g. user right-clicked in a split pane), respect their current layout.
  if (uri) {
    const isVisible = vscode.window.visibleTextEditors.some(
      (editor) => editor.document.uri.fsPath === uri.fsPath
    );

    if (!isVisible) {
      await vscode.window.showTextDocument(uri, { viewColumn: vscode.ViewColumn.One });
    }
  }

  // 3. Visualize and render the active file in the rightmost column
  await engine.visualizeAndRender(targetUri, context.extensionUri);
};
