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
  type PayloadRenderFailureCode,
  type ShowVisualizerDataFailureCode,
} from '../types/ShowVisualizerData';
import { UpdateVisualizerDataResult } from '../types/UpdateVisualizerData';
import { validateAndSnapshotPayload } from '../utils/validatePayload';
import { PayloadTelemetryEvent } from '../telemetry/payloadTelemetry';
import { FilePayloadTelemetryEvent } from '../telemetry/filePayloadTelemetry';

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

type OwnValue = { kind: 'absent' } | { kind: 'value'; value: unknown } | { kind: 'unsafe' };

/** Read one own property without invoking accessors. */
const readOwnValue = (value: object, key: string): OwnValue => {
  try {
    const descriptor = Object.getOwnPropertyDescriptor(value, key);
    if (!descriptor) {
      return { kind: 'absent' };
    }
    if (!descriptor.enumerable || !('value' in descriptor)) {
      return { kind: 'unsafe' };
    }
    return { kind: 'value', value: descriptor.value as unknown };
  } catch {
    return { kind: 'unsafe' };
  }
};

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
  } catch {
    return { ok: false, unsafe: true };
  }
  const values: Record<string, unknown> = {};
  for (const key of requiredKeys) {
    const own = readOwnValue(value, key);
    if (own.kind !== 'value') {
      return { ok: false, unsafe: own.kind === 'unsafe' };
    }
    values[key] = own.value;
  }
  return { ok: true, values };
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
  const updateToken = readOwnValue(value as object, 'updateToken');
  if (updateToken.kind === 'unsafe') {
    return { ok: false, unsafe: true };
  }
  return {
    ok: true,
    values: {
      ...envelope.values,
      updateToken: updateToken.kind === 'value' ? updateToken.value : undefined,
    },
  };
};

type ShowVisualizerDataMode = { kind: 'payload' } | { kind: 'file'; filePath: string | undefined };

/**
 * A `filePath` that is absent or `undefined` keeps payload mode, as does an
 * argument that is not an envelope, so payload refusals stay as they were. Any
 * other `filePath` selects file mode; one that is not a non-empty string data
 * property reads as `undefined`.
 */
const readShowVisualizerDataMode = (value: unknown): ShowVisualizerDataMode => {
  if (!readCommandEnvelope(value, []).ok) {
    return { kind: 'payload' };
  }
  const filePath = readOwnValue(value as object, 'filePath');
  if (filePath.kind === 'absent' || (filePath.kind === 'value' && filePath.value === undefined)) {
    return { kind: 'payload' };
  }
  return {
    kind: 'file',
    filePath:
      filePath.kind === 'value' && typeof filePath.value === 'string' && filePath.value.length > 0
        ? filePath.value
        : undefined,
  };
};

/**
 * A refused submission. Each mode reports it in its own telemetry event and log
 * words. `reason` is the payload-mode telemetry reason.
 */
interface Refusal {
  code: PayloadRenderFailureCode;
  reason: string;
  claimedCallerId?: string;
  pluginId?: string;
}

type Checked<T> = ({ ok: true } & T) | { ok: false; refusal: Refusal };

const INVALID_ARGUMENTS: Refusal = { code: 'invalid_arguments', reason: 'invalid_arguments' };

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

  /** Shared by both modes: the arguments, the caller and the named plugin's status. */
  const checkSubmitter = (
    callerIdValue: unknown,
    pluginIdValue: unknown,
    data: unknown
  ): Checked<{ claimedCallerId: string; pluginId: string; payloadCapable: boolean }> => {
    const caller = checkCaller(callerIdValue);
    const pluginId = normalizeIdentifier(pluginIdValue);
    if (
      !pluginId ||
      (!caller.ok && caller.code === 'invalid_arguments') ||
      data === null ||
      data === undefined
    ) {
      return { ok: false, refusal: INVALID_ARGUMENTS };
    }
    if (!caller.ok) {
      return {
        ok: false,
        refusal: {
          code: 'caller_not_installed',
          reason: 'caller_not_installed',
          claimedCallerId: caller.claimedCallerId,
          pluginId,
        },
      };
    }
    const { claimedCallerId } = caller;
    const refuse = (code: PayloadRenderFailureCode): { ok: false; refusal: Refusal } => ({
      ok: false,
      refusal: { code, reason: code, claimedCallerId, pluginId },
    });

    const status = engine.getPluginManager().getPluginStatus(pluginId);
    if (!status) {
      return refuse('plugin_not_found');
    }
    if (status.availability === 'disabled') {
      return refuse('plugin_disabled');
    }
    if (status.availability === 'unavailable' || !status.plugin) {
      return refuse('plugin_unavailable');
    }
    return { ok: true, claimedCallerId, pluginId, payloadCapable: status.payloadCapable };
  };

  /** Shared by both modes: a detached snapshot of `data`, within the size limit. */
  const snapshotData = (
    data: unknown,
    claimedCallerId: string,
    pluginId: string
  ): Checked<{ snapshot: unknown; byteSize: number; exceedsSoftLimit: boolean }> => {
    const inspection = validateAndSnapshotPayload(data);
    if (!inspection.valid) {
      return {
        ok: false,
        refusal: {
          code: inspection.reason === 'too_large' ? 'payload_too_large' : 'unsafe_payload',
          reason: inspection.reason,
          claimedCallerId,
          pluginId,
        },
      };
    }
    const { snapshot, byteSize, exceedsSoftLimit } = inspection;
    return { ok: true, snapshot, byteSize, exceedsSoftLimit };
  };

  const refusePayload = (refusal: Refusal): { ok: false; code: PayloadRenderFailureCode } => {
    const { code, reason, claimedCallerId, pluginId } = refusal;
    telemetry.sendEvent(PayloadTelemetryEvent.REJECTED, {
      status: 'invalid',
      reason,
      ...(claimedCallerId !== undefined && { claimedCallerId }),
      ...(pluginId !== undefined && { pluginId }),
    });
    if (code === 'caller_not_installed') {
      engine.getLogger().warn('Rejected in-memory visualization from an unknown caller.');
    } else if (code === 'unsafe_payload' || code === 'payload_too_large') {
      engine.getLogger().warn(`Rejected in-memory visualization payload: ${reason}.`);
    }
    return { ok: false, code };
  };

  const refuseFilePayload = (
    refusal: Refusal
  ): { ok: false; code: ShowVisualizerDataFailureCode } => {
    const { code, reason, claimedCallerId } = refusal;
    telemetry.sendEvent(
      FilePayloadTelemetryEvent.REJECTED,
      claimedCallerId === undefined ? { reason: code } : { claimedCallerId, reason: code }
    );
    if (code === 'caller_not_installed') {
      engine.getLogger().warn('Rejected file payload render from an unknown caller.');
    } else if (code === 'unsafe_payload' || code === 'payload_too_large') {
      engine.getLogger().warn(`Rejected file payload: ${reason}.`);
    }
    return { ok: false, code };
  };

  const validatePayloadSubmission = (
    callerIdValue: unknown,
    pluginIdValue: unknown,
    data: unknown
  ):
    | { ok: true; claimedCallerId: string; pluginId: string; snapshot: unknown }
    | { ok: false; code: PayloadRenderFailureCode } => {
    const submitter = checkSubmitter(callerIdValue, pluginIdValue, data);
    if (!submitter.ok) {
      return refusePayload(submitter.refusal);
    }
    const { claimedCallerId, pluginId } = submitter;
    if (!submitter.payloadCapable) {
      return refusePayload({
        code: 'plugin_not_payload_capable',
        reason: 'plugin_not_payload_capable',
        claimedCallerId,
        pluginId,
      });
    }

    const inspection = snapshotData(data, claimedCallerId, pluginId);
    if (!inspection.ok) {
      return refusePayload(inspection.refusal);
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

  /** File mode: render the workspace file at `filePath`, combined with the payload in `data`. */
  const showFileWithPayload = async (
    arg: unknown,
    filePath: string | undefined
  ): Promise<ShowVisualizerDataResult> => {
    if (filePath === undefined) {
      return refuseFilePayload(INVALID_ARGUMENTS);
    }
    const envelope = readPayloadCommandEnvelope(arg);
    if (!envelope.ok) {
      return refuseFilePayload(
        envelope.unsafe ? { code: 'unsafe_payload', reason: 'unsafe_shape' } : INVALID_ARGUMENTS
      );
    }
    const submitter = checkSubmitter(
      envelope.values.callerId,
      envelope.values.pluginId,
      envelope.values.data
    );
    if (!submitter.ok) {
      return refuseFilePayload(submitter.refusal);
    }
    const { claimedCallerId, pluginId } = submitter;
    const inspection = snapshotData(envelope.values.data, claimedCallerId, pluginId);
    if (!inspection.ok) {
      return refuseFilePayload(inspection.refusal);
    }
    const uri = resolvePathToUri(filePath, engine);
    if (!uri) {
      return refuseFilePayload({ ...INVALID_ARGUMENTS, claimedCallerId });
    }

    return commandWrapper(
      'sf.metadata.viz.showVisualizerData',
      telemetry,
      () =>
        engine.visualizeFileWithPayloadAndRender(uri, context.extensionUri, {
          pluginId,
          payload: inspection.snapshot,
          claimedCallerId,
        }),
      { entryPoint: 'externalExtension', pluginId, claimedCallerId }
    );
  };

  // *** In-memory payload render command (programmatic-only) ***
  // Lets another extension push a typed payload to be visualized by a plugin
  // selected by id, with no file on disk. With `filePath`, renders that
  // workspace file instead, combined with `data` for one parse. Not
  // contributed in package.json, so it never shows in the command palette. A
  // host that already holds the plugin id calls it through executeCommand.
  context.subscriptions.push(
    vscode.commands.registerCommand(
      'sf.metadata.viz.showVisualizerData',
      async (arg?: unknown): Promise<ShowVisualizerDataResult> => {
        const mode = readShowVisualizerDataMode(arg);
        if (mode.kind === 'file') {
          return showFileWithPayload(arg, mode.filePath);
        }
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
