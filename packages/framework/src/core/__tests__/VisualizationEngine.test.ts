/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import type {
  IPlatformContext,
  IMetadataParser,
  MetadataPluginInfo,
  VersionInfo,
} from '@salesforce/metadata-core-sdk';
import { ErrorCategory } from '@salesforce/metadata-core-sdk';
import { PluginManager } from '../PluginManager.js';
import { RegisteredPlugin } from '../types.js';
import * as path from 'path';

// Mock HtmlVizGenerator as constructor returning instance with generate (async)
jest.mock('../HtmlVizGenerator.js', () => {
  const mockGenerate = jest.fn().mockResolvedValue('<html>Test HTML</html>');
  const MockClass = jest.fn().mockImplementation(() => ({ generate: mockGenerate }));
  (MockClass as any).__mockGenerate = mockGenerate;
  return { HtmlVizGenerator: MockClass };
});

import { VisualizationEngine } from '../VisualizationEngine.js';
import { VersionInfoService } from '../VersionInfoService.js';
import { HtmlVizGenerator } from '../HtmlVizGenerator.js';

const getHtmlVizGeneratorMockGenerate = () => (HtmlVizGenerator as any).__mockGenerate as jest.Mock;

// Don't spy here - will be done in beforeEach

describe('VisualizationEngine', () => {
  let mockContext: jest.Mocked<IPlatformContext>;
  let mockLogger: any;
  let mockFileSystem: any;
  let mockPluginManager: jest.Mocked<PluginManager>;
  let engine: VisualizationEngine;

  // Helper to create mock plugin
  const createMockPlugin = (
    id: string,
    name: string,
    filePatterns: string[],
    parser?: Partial<IMetadataParser<any>>
  ): RegisteredPlugin => {
    const metadata: MetadataPluginInfo = {
      id,
      name,
      author: 'Test Author',
      filePatterns,
      ...(filePatterns.length === 0 ? { payloadOnly: true } : {}),
    };

    const mockParser: IMetadataParser<any> = {
      parse: jest.fn().mockResolvedValue({ test: 'data' }),
      ...parser,
    };

    return {
      getMetadataPluginInfo: jest.fn().mockReturnValue(metadata),
      parser: mockParser,
      canHandle: jest.fn().mockReturnValue(true),
      initialize: jest.fn().mockResolvedValue(undefined),
      metadata,
    } as RegisteredPlugin;
  };

  beforeEach(() => {
    // Create mock logger
    mockLogger = {
      info: jest.fn(),
      warn: jest.fn(),
      error: jest.fn(),
      success: jest.fn(),
      debug: jest.fn(),
      createChild: jest.fn().mockReturnThis(),
    };

    // Create mock file system (engine uses fileSystem.exists() for React build path checks)
    mockFileSystem = {
      readFile: jest.fn(),
      writeFile: jest.fn(),
      exists: jest.fn().mockResolvedValue(true),
      readDirectory: jest.fn(),
      getMetadata: jest.fn(),
      findFiles: jest.fn(),
      getWorkspaceRoot: jest.fn(),
      normalizePath: jest.fn((p: string) => p),
      separator: path.sep,
      basename: jest.fn((p: string, ext?: string) => path.basename(p, ext)),
      dirname: jest.fn((p: string) => path.dirname(p)),
      join: jest.fn((...segments: string[]) => path.join(...segments)),
      extname: jest.fn((p: string) => path.extname(p)),
      parse: jest.fn((p: string) => path.parse(p)),
      relative: jest.fn((from: string, to: string) => path.relative(from, to)),
      resolve: jest.fn((...segments: string[]) => path.resolve(...segments)),
      isAbsolute: jest.fn((p: string) => path.isAbsolute(p)),
    };

    // Create mock telemetry span
    const mockSpan = {
      setAttribute: jest.fn(),
      recordError: jest.fn(),
      end: jest.fn(),
    };

    // Create mock telemetry
    const mockTelemetry: any = {
      sendEvent: jest.fn(),
      sendException: jest.fn(),
      createChild: jest.fn().mockReturnThis(),
      startSpan: jest.fn().mockReturnValue(mockSpan),
      withSpan: jest.fn().mockImplementation(async (_name: string, fn: any) => fn(mockSpan)),
      isTelemetryEnabled: jest.fn().mockReturnValue(true),
      dispose: jest.fn().mockResolvedValue(undefined),
    };

    // Create mock platform context
    mockContext = {
      fileSystem: mockFileSystem,
      logger: mockLogger,
      telemetry: mockTelemetry,
      reactBuildsBasePath: '/test/react-builds',
    } as any;

    // Create mock plugin manager
    mockPluginManager = {
      findVisualizerPluginForFile: jest.fn(),
      getVisualizerPluginById: jest.fn(),
      isSupportedFileForVisualization: jest.fn(),
      getSupportedFilePatterns: jest.fn(),
    } as any;

    // Mock VersionInfoService.collectVersionInfo
    (VersionInfoService.prototype.collectVersionInfo as jest.Mock) = jest.fn().mockResolvedValue({
      packageVersion: '61.0',
      sourceApiVersion: '61.0',
    });

    getHtmlVizGeneratorMockGenerate().mockResolvedValue('<html>Test HTML</html>');

    engine = new VisualizationEngine(mockContext, mockPluginManager);

    // Clear all mocks
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with platform context and plugin manager', () => {
      // Clear previous calls from beforeEach
      jest.clearAllMocks();

      // Create a new engine to test constructor
      const newEngine = new VisualizationEngine(mockContext, mockPluginManager);
      expect(newEngine).toBeInstanceOf(VisualizationEngine);
      expect(mockLogger.createChild).toHaveBeenCalledWith('VisualizationEngine');
      expect(mockLogger.info).toHaveBeenCalledWith('VisualizationEngine initialized');
    });
  });

  describe('visualize', () => {
    const testFilePath = '/test/path/object-meta.xml';
    const mockVersionInfo: VersionInfo = {
      packageVersion: '61.0',
      sourceApiVersion: '61.0',
    };

    it('should successfully visualize a file', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result).toEqual({
        plugin: mockPlugin,
        data: mockData,
        validation: undefined,
        source: { kind: 'file', filePath: testFilePath },
        rendered: {
          html: '<html>Test HTML</html>',
        },
        metadata: undefined,
        selectableNodes: undefined,
      });

      expect(mockPluginManager.findVisualizerPluginForFile).toHaveBeenCalledWith(testFilePath);
      expect(VersionInfoService.prototype.collectVersionInfo).toHaveBeenCalledWith(testFilePath);
      expect(mockPlugin.parser.parse).toHaveBeenCalledWith(testFilePath, mockVersionInfo);
      expect(mockLogger.info).toHaveBeenCalledWith(`Visualizing: ${testFilePath}`);
      expect(mockLogger.success).toHaveBeenCalledWith(
        'Metadata parsed, validated, and rendered successfully'
      );
    });

    it('should surface metadata labels returned by the parser hook', async () => {
      const objectFilePath = '/test/path/Governance_Event__c.object-meta.xml';
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest
          .fn()
          .mockReturnValue({ label: 'Governance Event', pluralLabel: 'Governance Events' }),
      });
      const mockData = { name: 'Governance_Event__c', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(objectFilePath);

      expect(result).not.toBeNull();
      expect(result!.metadata).toEqual({
        label: 'Governance Event',
        pluralLabel: 'Governance Events',
      });
      expect(mockPlugin.parser.extractMetadataInfo).toHaveBeenCalledWith(mockData);
      // Engine no longer reads files for label extraction.
      expect(mockFileSystem.readFile).not.toHaveBeenCalled();
    });

    it('should leave metadata undefined when the parser does not implement the hook', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.metadata).toBeUndefined();
      expect(mockFileSystem.readFile).not.toHaveBeenCalled();
    });

    it('should leave metadata undefined when the parser hook throws', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest.fn().mockImplementation(() => {
          throw new Error('hook exploded');
        }),
      });
      const mockData = { name: 'TestObject', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.metadata).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalled();
    });

    it('should normalize whitespace-only labels from the parser hook to undefined', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest
          .fn()
          .mockReturnValue({ label: '   ', pluralLabel: 'Governance Events' }),
      });
      const mockData = { name: 'Governance_Event__c', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result!.metadata).toEqual({
        label: undefined,
        pluralLabel: 'Governance Events',
      });
    });

    it('should drop the parser hook result entirely when both labels are whitespace-only', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest.fn().mockReturnValue({ label: '   ', pluralLabel: '' }),
      });
      const mockData = { name: 'TestObject', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result!.metadata).toBeUndefined();
    });

    it('should reject non-string label / pluralLabel values from a misbehaving plugin', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest
          .fn()
          .mockReturnValue({ label: 42, pluralLabel: 'Governance Events' } as unknown as never),
      });
      const mockData = { name: 'Governance_Event__c', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      // The bogus label is dropped; the valid pluralLabel survives.
      expect(result!.metadata).toEqual({
        label: undefined,
        pluralLabel: 'Governance Events',
      });
      expect(mockLogger.warn).toHaveBeenCalledWith(expect.stringContaining('non-string label'), 42);
    });

    it('should reject a non-object return value from the parser hook', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        extractMetadataInfo: jest.fn().mockReturnValue('Governance Event' as unknown as never),
      });
      const mockData = { name: 'TestObject', fields: [] };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result!.metadata).toBeUndefined();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('non-object'),
        'Governance Event'
      );
    });

    it('should return null when no plugin found', async () => {
      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(undefined);

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        `No visualizer plugin found to handle: ${testFilePath}`
      );
    });

    it('should visualize with validation when validator exists', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: ['Minor warning'],
        }),
      });
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.validation).toEqual({
        valid: true,
        errors: [],
        warnings: ['Minor warning'],
      });

      expect(mockPlugin.parser.validate).toHaveBeenCalledWith(mockData);
      expect(mockLogger.debug).toHaveBeenCalledWith('Validation warnings:', ['Minor warning']);
    });

    it('should return null when validation fails', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        validate: jest.fn().mockReturnValue({
          valid: false,
          errors: ['Error 1', 'Error 2'],
          warnings: [],
        }),
      });
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith('Validation errors found:', [
        'Error 1',
        'Error 2',
      ]);
    });

    it('should handle validation with warnings but no errors', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: ['Warning 1', 'Warning 2'],
        }),
      });
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.validation?.warnings).toEqual(['Warning 1', 'Warning 2']);
      expect(mockLogger.debug).toHaveBeenCalledWith('Validation warnings:', [
        'Warning 1',
        'Warning 2',
      ]);
    });

    it('should skip validation when validator does not exist', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.validation).toBeUndefined();
      expect(mockLogger.debug).not.toHaveBeenCalledWith(
        expect.stringContaining('Validating parsed data')
      );
    });

    it('should return null when parsing fails', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const parseError = new Error('Parse failed');

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockRejectedValue(parseError);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Failed to visualize ${testFilePath}:`,
        parseError
      );
    });

    it('should return null when version info collection fails', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const versionError = new Error('Version info failed');

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockRejectedValue(
        versionError
      );

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Failed to visualize ${testFilePath}:`,
        versionError
      );
    });

    it('should return null when rendering fails', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject' };
      const renderError = new Error('Render failed');

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );
      getHtmlVizGeneratorMockGenerate().mockRejectedValue(renderError);

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith('Error rendering visualization:', renderError);
    });

    it('should log plugin information when visualizing', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      await engine.visualize(testFilePath);

      expect(mockLogger.info).toHaveBeenCalledWith('Using plugin: Object Visualizer (object)');
    });

    it('should handle plugin with unknown metadata', async () => {
      const mockPlugin = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'unknown',
          name: 'Unknown',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: {
          parse: jest.fn().mockResolvedValue({}),
        },
        canHandle: jest.fn(),
        metadata: { id: 'unknown', name: 'Unknown', filePatterns: ['.xml'] }, // Set metadata
      } as any;

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );

      await engine.visualize(testFilePath);

      expect(mockLogger.info).toHaveBeenCalledWith('Using plugin: Unknown (unknown)');
    });
  });

  describe('visualize with a payload', () => {
    const testFilePath = '/test/path/Route_Support_Case.flow-meta.xml';
    const fileData = { elements: ['Start', 'Decision'] };
    const payload = { pathElements: [{ name: 'Decision', detail: 'secret-path' }] };
    const combinedData = { elements: ['Start', 'Decision'], debugPath: ['Decision'] };
    let errorListener: jest.Mock;
    let unsubscribe: () => void;

    const visualizeWith = (parser: Partial<IMetadataParser<any>>, options?: object) => {
      const plugin = createMockPlugin('flow', 'Flow', ['.flow-meta.xml'], {
        parse: jest.fn().mockResolvedValue(fileData),
        ...parser,
      });
      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(plugin);
      return engine.visualize(testFilePath, 'render-1', options);
    };

    beforeEach(() => {
      errorListener = jest.fn();
      unsubscribe = engine.getErrorManager().onErrorReported(errorListener);
    });

    afterEach(() => unsubscribe());

    it('draws the file and never calls the hook when no payload is sent', async () => {
      const parseContentWithFile = jest.fn();

      for (const options of [undefined, {}, { payload: undefined }]) {
        const result = await visualizeWith({ parseContentWithFile }, options);
        expect(result!.data).toBe(fileData);
        expect(result).not.toHaveProperty('payloadOutcome');
      }
      expect(parseContentWithFile).not.toHaveBeenCalled();
    });

    it('draws what the hook returns, called once with the payload and the file data', async () => {
      const parseContentWithFile = jest.fn().mockResolvedValue(combinedData);

      const result = await visualizeWith({ parseContentWithFile }, { payload });

      expect(parseContentWithFile).toHaveBeenCalledTimes(1);
      expect(parseContentWithFile).toHaveBeenCalledWith(payload, fileData);
      expect(result!.data).toBe(combinedData);
      expect(result!.payloadOutcome).toEqual({ status: 'applied' });
      expect(result!.rendered.html).toBe('<html>Test HTML</html>');
    });

    it('takes labels and selectable nodes from the file data, not the returned data', async () => {
      const extractMetadataInfo = jest.fn().mockReturnValue({ label: 'Route Support Case' });
      const getSelectableNodes = jest.fn().mockReturnValue([]);

      await visualizeWith(
        {
          parseContentWithFile: jest.fn().mockResolvedValue(combinedData),
          extractMetadataInfo,
          getSelectableNodes,
        },
        { payload }
      );

      expect(extractMetadataInfo).toHaveBeenCalledWith(fileData);
      expect(getSelectableNodes).toHaveBeenCalledWith(fileData);
    });

    it('validates only the file data, so a returned value validate would fail still draws', async () => {
      const validate = jest.fn((data: unknown) =>
        data === fileData
          ? { valid: true, errors: [], warnings: [] }
          : { valid: false, errors: ['not a file'], warnings: [] }
      );

      const result = await visualizeWith(
        { validate, parseContentWithFile: jest.fn().mockResolvedValue(combinedData) },
        { payload }
      );

      expect(validate).toHaveBeenCalledTimes(1);
      expect(validate).toHaveBeenCalledWith(fileData);
      expect(result!.data).toBe(combinedData);
      expect(result!.payloadOutcome).toEqual({ status: 'applied' });
      expect(errorListener).not.toHaveBeenCalled();
    });

    it('reports unsupported and draws the file when the plugin has no hook', async () => {
      const result = await visualizeWith({}, { payload });

      expect(result!.payloadOutcome).toEqual({ status: 'unsupported' });
      expect(result!.data).toBe(fileData);
      expect(errorListener).not.toHaveBeenCalled();
    });

    it.each<[string, () => Promise<unknown>, string]>([
      ['throws', () => Promise.reject(new Error('bad element secret-path')), 'threw'],
      ['returns null', () => Promise.resolve(null), 'returned no data'],
      ['returns undefined', () => Promise.resolve(undefined), 'returned no data'],
    ])(
      'reports rejected, draws the file and logs no payload content when the hook %s',
      async (_case, hook, reason) => {
        const result = await visualizeWith({ parseContentWithFile: jest.fn(hook) }, { payload });

        expect(result!.payloadOutcome).toEqual({ status: 'rejected' });
        expect(result!.data).toBe(fileData);
        expect(result!.rendered.html).toBe('<html>Test HTML</html>');
        expect(errorListener).not.toHaveBeenCalled();
        expect(mockLogger.warn).toHaveBeenCalledWith(
          `Plugin flow rejected the payload (${reason})`
        );
        const logged = JSON.stringify([
          mockLogger.warn.mock.calls,
          mockLogger.error.mock.calls,
          mockLogger.debug.mock.calls,
        ]);
        expect(logged).not.toContain('secret-path');
      }
    );

    it('calls only parseContentWithFile on the file route of a plugin with both hooks', async () => {
      const parseContent = jest.fn();
      const parseContentWithFile = jest.fn().mockResolvedValue(combinedData);

      await visualizeWith({ parseContent, parseContentWithFile }, { payload });

      expect(parseContentWithFile).toHaveBeenCalledTimes(1);
      expect(parseContent).not.toHaveBeenCalled();
    });

    it('calls only parseContent on the payload route of a plugin with both hooks', async () => {
      const parseContent = jest.fn().mockResolvedValue({ parsed: 'from-memory' });
      const parseContentWithFile = jest.fn();
      const plugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent,
        parseContentWithFile,
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(plugin);

      const outcome = await engine.visualizeData(payload, 'flowintent');

      expect(outcome.error).toBeNull();
      expect(parseContent).toHaveBeenCalledWith(payload);
      expect(parseContentWithFile).not.toHaveBeenCalled();
    });

    it('takes the existing error path without calling the hook when parsing fails', async () => {
      const parseContentWithFile = jest.fn();

      const result = await visualizeWith(
        { parse: jest.fn().mockRejectedValue(new Error('Parse failed')), parseContentWithFile },
        { payload }
      );

      expect(result).toBeNull();
      expect(parseContentWithFile).not.toHaveBeenCalled();
      expect(errorListener).toHaveBeenCalledWith(
        expect.objectContaining({ category: ErrorCategory.Rendering, pluginId: 'flow' })
      );
    });

    it('takes the existing error path without calling the hook when validation fails', async () => {
      const parseContentWithFile = jest.fn();

      const result = await visualizeWith(
        {
          validate: jest.fn().mockReturnValue({ valid: false, errors: ['bad'], warnings: [] }),
          parseContentWithFile,
        },
        { payload }
      );

      expect(result).toBeNull();
      expect(parseContentWithFile).not.toHaveBeenCalled();
      expect(errorListener).toHaveBeenCalledWith(
        expect.objectContaining({ category: ErrorCategory.Validation })
      );
    });
  });

  describe('visualizeData', () => {
    const rawPayload = { kind: 'intent', nodes: [] };

    it('should select the plugin by id and parse the payload via parseContent (no file read)', async () => {
      const parsedData = { parsed: 'from-memory' };
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockResolvedValue(parsedData),
      });

      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const result = await engine.visualizeData(rawPayload, 'flowintent');

      expect(result.error).toBeNull();
      expect(mockPluginManager.getVisualizerPluginById).toHaveBeenCalledWith('flowintent');
      expect(mockPlugin.parser.parseContent).toHaveBeenCalledWith(rawPayload);
      // The disk parse() entry point is never touched on the in-memory path.
      expect(mockPlugin.parser.parse).not.toHaveBeenCalled();
      expect(result.result!.data).toBe(parsedData);
      expect(result.result!.plugin).toBe(mockPlugin);
      expect(result.result!.rendered.html).toBe('<html>Test HTML</html>');
      expect(result.result!.source).toEqual({ kind: 'payload', pluginId: 'flowintent' });
    });

    it('returns a payload result without a synthetic file path', async () => {
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockResolvedValue({ ok: true }),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const result = await engine.visualizeData(rawPayload, 'flowintent');

      expect(result.result!.source).toEqual({ kind: 'payload', pluginId: 'flowintent' });
      expect(result.result).not.toHaveProperty('filePath');
      expect(result.result).not.toHaveProperty('metadata');
    });

    it('should return a configuration error when no plugin is registered under the given id', async () => {
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(undefined);

      const outcome = await engine.visualizeData(rawPayload, 'missing');
      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe('Configuration');
    });

    it('should return a configuration error when the selected plugin has no parseContent hook', async () => {
      // parse-only plugin: no in-memory sibling → cannot render from a payload.
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const outcome = await engine.visualizeData(rawPayload, 'object');
      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe('Configuration');
    });

    it('should return an in-band validation error when validation fails', async () => {
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockResolvedValue({ bad: true }),
        validate: jest.fn().mockReturnValue({
          valid: false,
          errors: ['Missing start node', 'Dangling edge'],
          warnings: [],
        }),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const outcome = await engine.visualizeData(rawPayload, 'flowintent');
      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe('Validation');
    });

    it('should carry validation warnings through on the success path', async () => {
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockResolvedValue({ ok: true }),
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: ['Heads up'],
        }),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const result = await engine.visualizeData(rawPayload, 'flowintent');

      expect(result.result!.validation).toEqual({
        valid: true,
        errors: [],
        warnings: ['Heads up'],
      });
    });

    it('should support a synchronous parseContent hook', async () => {
      const parsedData = { parsed: 'sync' };
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockReturnValue(parsedData),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);

      const result = await engine.visualizeData(rawPayload, 'flowintent');

      expect(result.result!.data).toBe(parsedData);
    });

    it('returns configuration failures without rendering or reporting errors', async () => {
      const listener = jest.fn();
      const unsubscribe = engine.getErrorManager().onErrorReported(listener);
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(undefined);
      const render = getHtmlVizGeneratorMockGenerate();
      render.mockClear();

      const outcome = await engine.parseAndValidateData(rawPayload, 'missing');

      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe(ErrorCategory.Configuration);
      expect(render).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('returns parsing failures without rendering or reporting errors', async () => {
      const listener = jest.fn();
      const unsubscribe = engine.getErrorManager().onErrorReported(listener);
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockRejectedValue(new Error('bad payload')),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);
      const render = getHtmlVizGeneratorMockGenerate();
      render.mockClear();

      const outcome = await engine.parseAndValidateData(rawPayload, 'flowintent');

      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe(ErrorCategory.Parsing);
      expect(render).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    });

    it('returns validation failures without rendering or reporting errors', async () => {
      const listener = jest.fn();
      const unsubscribe = engine.getErrorManager().onErrorReported(listener);
      const mockPlugin = createMockPlugin('flowintent', 'Flow Intent', [], {
        parseContent: jest.fn().mockResolvedValue({ bad: true }),
        validate: jest.fn().mockReturnValue({ valid: false, errors: ['bad'], warnings: [] }),
      });
      (mockPluginManager.getVisualizerPluginById as jest.Mock).mockReturnValue(mockPlugin);
      const render = getHtmlVizGeneratorMockGenerate();
      render.mockClear();

      const outcome = await engine.parseAndValidateData(rawPayload, 'flowintent');

      expect(outcome.result).toBeNull();
      expect(outcome.error?.category).toBe(ErrorCategory.Validation);
      expect(render).not.toHaveBeenCalled();
      expect(listener).not.toHaveBeenCalled();
      unsubscribe();
    });
  });

  describe('canVisualize', () => {
    it('should delegate to plugin manager', () => {
      mockPluginManager.isSupportedFileForVisualization.mockReturnValue(true);

      const result = engine.canVisualize('/test/file.xml');

      expect(result).toBe(true);
      expect(mockPluginManager.isSupportedFileForVisualization).toHaveBeenCalledWith(
        '/test/file.xml'
      );
    });

    it('should return false when file is not supported', () => {
      mockPluginManager.isSupportedFileForVisualization.mockReturnValue(false);

      const result = engine.canVisualize('/test/file.txt');

      expect(result).toBe(false);
    });
  });

  describe('getSupportedFilePatterns', () => {
    it('should delegate to plugin manager', () => {
      const patterns = ['.object-meta.xml', '.flow-meta.xml'];
      mockPluginManager.getSupportedFilePatterns.mockReturnValue(patterns);

      const result = engine.getSupportedFilePatterns();

      expect(result).toEqual(patterns);
      expect(mockPluginManager.getSupportedFilePatterns).toHaveBeenCalled();
    });
  });

  describe('dispose', () => {
    it('should log disposal', () => {
      engine.dispose();

      expect(mockLogger.info).toHaveBeenCalledWith('VisualizationEngine disposed');
    });
  });

  describe('processReactRendering', () => {
    const testFilePath = '/test/path/object-meta.xml';
    const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
    const mockData = { name: 'TestObject' };
    const mockVersionInfo: VersionInfo = {
      packageVersion: '61.0',
      sourceApiVersion: '61.0',
    };

    beforeEach(() => {
      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        mockVersionInfo
      );
    });

    it('should return null when React build directory does not exist', async () => {
      const reactBuildPath = path.join('/test/react-builds', 'object', 'ui');
      mockFileSystem.exists.mockImplementation((p: string) =>
        Promise.resolve(p !== reactBuildPath)
      );

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Failed to visualize ${testFilePath}:`,
        expect.objectContaining({
          message: expect.stringContaining('React build directory not found'),
        })
      );
    });

    it('should return null when index.html does not exist', async () => {
      const reactBuildPath = path.join('/test/react-builds', 'object', 'ui');
      const indexPath = path.join(reactBuildPath, 'index.html');

      mockFileSystem.exists.mockImplementation((p: string) => Promise.resolve(p !== indexPath));

      const result = await engine.visualize(testFilePath);

      expect(result).toBeNull();
      expect(mockLogger.error).toHaveBeenCalledWith(
        `Failed to visualize ${testFilePath}:`,
        expect.objectContaining({
          message: expect.stringContaining('React build index.html not found'),
        })
      );
    });

    it('should successfully render when build directory and index.html exist', async () => {
      const reactBuildPath = path.join('/test/react-builds', 'object', 'ui');

      const result = await engine.visualize(testFilePath);

      expect(result).not.toBeNull();
      expect(result!.rendered.html).toBe('<html>Test HTML</html>');
      expect(getHtmlVizGeneratorMockGenerate()).toHaveBeenCalledWith({
        buildDir: reactBuildPath,
        pluginId: 'object',
      });
      expect(mockLogger.debug).toHaveBeenCalledWith(`Resolved React build path: ${reactBuildPath}`);
    });

    it('should log debug message for React plugin detection', async () => {
      await engine.visualize(testFilePath);

      expect(mockLogger.debug).toHaveBeenCalledWith('Auto-detecting React plugin: object');
    });
  });

  describe('edge cases', () => {
    it('should handle empty version info', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml']);
      const mockData = { name: 'TestObject' };
      const emptyVersionInfo: VersionInfo = {};

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue(
        emptyVersionInfo
      );

      const result = await engine.visualize('/test/file.xml');

      expect(result).not.toBeNull();
      expect(result).toBeDefined();
      expect(mockPlugin.parser.parse).toHaveBeenCalledWith('/test/file.xml', emptyVersionInfo);
    });

    it('should handle validation with empty errors array but valid false', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        validate: jest.fn().mockReturnValue({
          valid: false,
          errors: [],
          warnings: [],
        }),
      });
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue({});

      // Should not throw because errors array is empty
      const result = await engine.visualize('/test/file.xml');

      expect(result).not.toBeNull();
      expect(result).toBeDefined();
    });

    it('should handle validation with undefined warnings', async () => {
      const mockPlugin = createMockPlugin('object', 'Object Visualizer', ['.object-meta.xml'], {
        validate: jest.fn().mockReturnValue({
          valid: true,
          errors: [],
          warnings: undefined,
        }),
      });
      const mockData = { name: 'TestObject' };

      mockPluginManager.findVisualizerPluginForFile.mockReturnValue(mockPlugin);
      (mockPlugin.parser.parse as jest.Mock).mockResolvedValue(mockData);
      (VersionInfoService.prototype.collectVersionInfo as jest.Mock).mockResolvedValue({});

      const result = await engine.visualize('/test/file.xml');

      expect(result).not.toBeNull();
      expect(result).toBeDefined();
      expect(result!.validation?.warnings).toBeUndefined();
    });
  });
});
