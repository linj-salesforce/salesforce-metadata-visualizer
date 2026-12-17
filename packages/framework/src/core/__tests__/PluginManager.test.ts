/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import { PluginManager } from '../PluginManager.js';
import type {
  IPlatformContext,
  IVisualizationPlugin,
  IMetadataParser,
  MetadataPluginInfo,
} from '@salesforce/metadata-core-sdk';
import * as pluginsModule from '@salesforce/metadata-plugins';

// Mock the plugins module
jest.mock('@salesforce/metadata-plugins', () => ({
  getAllVisualizers: jest.fn(),
}));

describe('PluginManager', () => {
  let mockContext: jest.Mocked<IPlatformContext>;
  let mockLogger: any;
  let mockFileSystem: any;
  let pluginManager: PluginManager;

  // Helper to create mock plugin
  const createMockPlugin = (
    id: string,
    name: string,
    filePatterns: string[],
    priority: number = 0,
    canHandleResult: boolean = true
  ): IVisualizationPlugin => {
    const metadata: MetadataPluginInfo = {
      id,
      name,
      author: 'Test Author',
      filePatterns,
      priority,
    };

    const mockParser: IMetadataParser<any> = {
      parse: jest.fn().mockResolvedValue({}),
    };

    const plugin = {
      getMetadataPluginInfo: jest.fn().mockReturnValue(metadata),
      parser: mockParser,
      canHandle: jest.fn().mockReturnValue(canHandleResult),
      initialize: jest.fn().mockResolvedValue(undefined),
      dispose: jest.fn(),
      metadata, // Set metadata directly for registerVisualizer compatibility
    } as any;

    return plugin;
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

    // Create mock file system
    mockFileSystem = {
      readFile: jest.fn(),
      writeFile: jest.fn(),
      exists: jest.fn(),
      getMetadata: jest.fn(),
      findFiles: jest.fn(),
      getWorkspaceRoot: jest.fn(),
      normalizePath: jest.fn((p: string) => p),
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

    pluginManager = new PluginManager(mockContext);

    // Clear all mocks
    jest.clearAllMocks();
  });

  describe('constructor', () => {
    it('should initialize with platform context', () => {
      // Create a new manager to test constructor
      const newManager = new PluginManager(mockContext);
      expect(newManager).toBeInstanceOf(PluginManager);
      expect(mockLogger.info).toHaveBeenCalledWith('PluginManager initialized');
    });
  });

  describe('plugin settings catalog', () => {
    it('derives the Enabled Plugins map from metadata and excludes payload-only plugins', () => {
      const filePlugin = createMockPlugin('flow', 'Flow', ['.xml']);
      const payloadPlugin = createMockPlugin('payload-two', 'Payload Two', []);
      payloadPlugin.getMetadataPluginInfo().payloadOnly = true;
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([filePlugin, payloadPlugin]);

      expect(PluginManager.getPluginDisplayNameToIdMap()).toEqual(new Map([['Flow', 'flow']]));
    });
  });

  describe('loadPlugins', () => {
    it('validates and clones file trusted sources during registration', async () => {
      const plugin = createMockPlugin('flow', 'Flow', ['.xml']);
      const metadata = plugin.getMetadataPluginInfo();
      metadata.trustedSources = { scripts: ['https://cdn.example.com'] };
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      expect(await pluginManager.loadPlugins()).toBe(1);
      metadata.trustedSources.scripts![0] = 'https://mutated.example.com';
      expect(
        pluginManager.getPluginStatus('flow')?.plugin?.metadata.trustedSources?.scripts
      ).toEqual(['https://cdn.example.com']);
    });

    it('marks malformed file trusted sources unavailable before initialization', async () => {
      const plugin = createMockPlugin('flow', 'Flow', ['.xml']);
      plugin.getMetadataPluginInfo().trustedSources = {
        scripts: ['http://insecure.example.com'],
      };
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      expect(await pluginManager.loadPlugins()).toBe(0);
      expect(plugin.initialize).not.toHaveBeenCalled();
      expect(pluginManager.getPluginStatus('flow')).toMatchObject({
        availability: 'unavailable',
        origin: 'bundled',
      });
    });

    it('should load plugins successfully', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin1, plugin2]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(2);
      expect(plugin1.initialize).toHaveBeenCalledWith(mockContext);
      expect(plugin2.initialize).toHaveBeenCalledWith(mockContext);
      expect(mockLogger.success).toHaveBeenCalledWith(
        expect.stringContaining('Successfully loaded 2 visualizer plugin(s)')
      );
    });

    it('should return 0 when no plugins provided', async () => {
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.warn).toHaveBeenCalledWith('No plugins provided by platform');
    });

    it('should skip invalid plugins and continue loading others', async () => {
      const validPlugin = createMockPlugin('valid', 'Valid Plugin', ['.xml']);
      const invalidPlugin = {
        // Missing required properties
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: '',
          name: '',
          author: '',
          filePatterns: [],
        }),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([validPlugin, invalidPlugin]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(1);
      expect(validPlugin.initialize).toHaveBeenCalled();
      // Invalid plugin should cause error to be logged
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should skip plugins without parser', async () => {
      const pluginWithoutParser = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'noparser',
          name: 'No Parser',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        canHandle: jest.fn(),
        // Missing parser
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithoutParser]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalid visualizer plugin structure')
      );
    });

    it('should skip plugins that are null', async () => {
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([null]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      // Null plugin causes error in getMetadataPluginInfo, not validation warning
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should skip plugins that are undefined', async () => {
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([undefined]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      // Undefined plugin causes error in getMetadataPluginInfo, not validation warning
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should skip plugins without canHandle function', async () => {
      const pluginWithoutCanHandle = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        // Missing canHandle
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithoutCanHandle]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalid visualizer plugin structure')
      );
    });

    it('should skip plugins with canHandle that is not a function', async () => {
      const pluginWithInvalidCanHandle = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: 'not-a-function', // Invalid: not a function
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidCanHandle]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('Invalid visualizer plugin structure')
      );
    });

    it('should skip duplicate plugins', async () => {
      const plugin1 = createMockPlugin('duplicate', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('duplicate', 'Plugin 2', ['.json']);

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin1, plugin2]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(1);
      expect(plugin1.initialize).toHaveBeenCalled();
      expect(plugin2.initialize).not.toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('is already registered, skipping')
      );
    });

    it('should handle plugin initialization errors gracefully', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      // Make plugin2 initialization fail
      (plugin2.initialize as jest.Mock).mockRejectedValue(new Error('Init failed'));

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin1, plugin2]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(1);
      expect(plugin1.initialize).toHaveBeenCalled();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin plugin2')
      );
    });

    it('discovers the full plugin catalog before applying pluginSettings', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      // Set pluginSettings on context
      (mockContext as any).pluginSettings = { plugin1: false };

      const newManager = new PluginManager(mockContext);
      await newManager.loadPlugins();

      expect(pluginsModule.getAllVisualizers).toHaveBeenCalledWith();
      expect(newManager.getPluginStatus('plugin1')).toMatchObject({
        availability: 'disabled',
        origin: 'bundled',
      });
    });

    it('discovers the full plugin catalog when no pluginSettings are present', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      // Ensure no pluginSettings on context
      (mockContext as any).pluginSettings = undefined;

      const newManager = new PluginManager(mockContext);
      await newManager.loadPlugins();

      expect(pluginsModule.getAllVisualizers).toHaveBeenCalledWith();
    });

    it('should handle fatal errors during loading', async () => {
      (pluginsModule.getAllVisualizers as jest.Mock).mockImplementation(() => {
        throw new Error('Fatal error');
      });

      // Error from getAllVisualizers() propagates directly
      await expect(pluginManager.loadPlugins()).rejects.toThrow('Fatal error');
    });

    it('should validate plugin metadata - invalid id (empty string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: '', // Invalid: empty string
          name: 'Test',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid id (non-string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 123, // Invalid: non-string
          name: 'Test',
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid name (empty string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: '', // Invalid: empty string
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid name (non-string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 123, // Invalid: non-string
          author: 'Test',
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid author (empty string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: '', // Invalid: empty string
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid author (non-string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 123, // Invalid: non-string
          filePatterns: ['.xml'],
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid filePatterns (not array)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: 'not-an-array', // Invalid: not an array
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid filePatterns (empty array)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: [], // Invalid: empty array
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid pattern (empty string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: [''], // Invalid: empty string pattern
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid pattern (non-string)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: [123], // Invalid: non-string pattern
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should validate plugin metadata - invalid pattern (whitespace only)', async () => {
      const pluginWithInvalidMetadata = {
        getMetadataPluginInfo: jest.fn().mockReturnValue({
          id: 'test',
          name: 'Test',
          author: 'Test',
          filePatterns: ['   '], // Invalid: whitespace only
        }),
        parser: { parse: jest.fn() },
        canHandle: jest.fn(),
      } as any;

      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([pluginWithInvalidMetadata]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });
  });

  describe('payloadOnly plugins', () => {
    // A payload-only plugin is reached only by id (via visualizeData), never by
    // file path. It ships honest `filePatterns: []` + `payloadOnly: true` and a
    // `parseContent` hook, and its `canHandle` always returns false.
    const createPayloadOnlyPlugin = (
      id: string,
      filePatterns: unknown,
      canHandleResult: boolean = false
    ): IVisualizationPlugin => {
      const metadata = {
        id,
        name: `${id} plugin`,
        author: 'Test Author',
        filePatterns,
        payloadOnly: true,
      } as unknown as MetadataPluginInfo;

      const parser: IMetadataParser<any> = {
        parse: jest.fn().mockResolvedValue({}),
        parseContent: jest.fn().mockResolvedValue({}),
      };

      return {
        getMetadataPluginInfo: jest.fn().mockReturnValue(metadata),
        parser,
        canHandle: jest.fn().mockReturnValue(canHandleResult),
        initialize: jest.fn().mockResolvedValue(undefined),
        dispose: jest.fn(),
        metadata,
      } as any;
    };

    it('should load a payloadOnly plugin that ships empty filePatterns and make it retrievable by id', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', []);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);
      (mockContext as any).pluginSettings = { payloadPlugins: ['flowintent'] };
      pluginManager = new PluginManager(mockContext);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(1);
      expect(pluginManager.getVisualizerPluginById('flowintent')).toBeDefined();
      // It must not leak into the file-pattern surface (honest empty patterns).
      expect(pluginManager.getSupportedFilePatterns()).toEqual([]);
      expect(pluginManager.findVisualizerPluginForFile('anything.json')).toBeUndefined();
    });

    it('records a known payload plugin as disabled without initializing it when absent from the allowlist', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', []);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      expect(await pluginManager.loadPlugins()).toBe(0);
      expect(plugin.initialize).not.toHaveBeenCalled();
      expect(pluginManager.getPluginStatus('flowintent')).toMatchObject({
        availability: 'disabled',
        payloadCapable: true,
        origin: 'bundled',
      });
    });

    it('applies the same payload allowlist before dynamically initializing a plugin', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', []);

      await pluginManager.registerVisualizer(plugin);

      expect(plugin.initialize).not.toHaveBeenCalled();
      expect(pluginManager.getPluginStatus('flowintent')).toMatchObject({
        availability: 'disabled',
        origin: 'dynamic',
      });
    });

    it('validates and caches payload-specific trusted sources independently', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', []);
      const metadata = plugin.getMetadataPluginInfo();
      metadata.payloadTrustedSources = { scripts: ['https://cdn.example.com'] };
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);
      (mockContext as any).pluginSettings = { payloadPlugins: ['flowintent'] };
      pluginManager = new PluginManager(mockContext);

      expect(await pluginManager.loadPlugins()).toBe(1);
      metadata.payloadTrustedSources.scripts![0] = 'https://mutated.example.com';
      expect(
        pluginManager.getPluginStatus('flowintent')?.plugin?.metadata.payloadTrustedSources?.scripts
      ).toEqual(['https://cdn.example.com']);
    });

    it('marks malformed payload trusted-source metadata unavailable before initialization', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', []);
      plugin.getMetadataPluginInfo().payloadTrustedSources = {
        scripts: ['http://insecure.example.com'],
      };
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);
      (mockContext as any).pluginSettings = { payloadPlugins: ['flowintent'] };
      pluginManager = new PluginManager(mockContext);

      expect(await pluginManager.loadPlugins()).toBe(0);
      expect(plugin.initialize).not.toHaveBeenCalled();
      expect(pluginManager.getPluginStatus('flowintent')).toMatchObject({
        availability: 'unavailable',
        origin: 'bundled',
      });
    });

    it('should still reject a payloadOnly plugin whose filePatterns is not an array', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', 'not-an-array');
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('should still reject a payloadOnly plugin with a non-string pattern element', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', [123]);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      const result = await pluginManager.loadPlugins();

      expect(result).toBe(0);
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to load visualizer plugin')
      );
    });

    it('rejects payloadOnly plugins with file patterns or without parseContent before initialize', async () => {
      const withPattern = createPayloadOnlyPlugin('with-pattern', ['.json']);
      const withoutParser = createPayloadOnlyPlugin('without-parser', []);
      withoutParser.parser.parseContent = undefined;
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([withPattern, withoutParser]);

      expect(await pluginManager.loadPlugins()).toBe(0);
      expect(withPattern.initialize).not.toHaveBeenCalled();
      expect(withoutParser.initialize).not.toHaveBeenCalled();
    });

    it('never calls canHandle for a payloadOnly plugin, even when it would return true', async () => {
      const plugin = createPayloadOnlyPlugin('flowintent', [], true);
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);
      await pluginManager.loadPlugins();

      expect(pluginManager.findVisualizerPluginForFile('anything.json')).toBeUndefined();
      expect(plugin.canHandle).not.toHaveBeenCalled();
    });

    it('keeps a file plugin with parseContentWithFile a file plugin that is not payload capable', async () => {
      const plugin = createMockPlugin('flow', 'Flow', ['.flow-meta.xml']);
      plugin.parser.parseContentWithFile = jest.fn();
      (pluginsModule.getAllVisualizers as jest.Mock).mockReturnValue([plugin]);

      expect(await pluginManager.loadPlugins()).toBe(1);
      expect(pluginManager.findVisualizerPluginForFile('Route.flow-meta.xml')).toBeDefined();
      expect(pluginManager.getPluginStatus('flow')).toMatchObject({ payloadCapable: false });
    });
  });

  describe('registerVisualizer', () => {
    it('should register a valid plugin', async () => {
      const plugin = createMockPlugin('test', 'Test Plugin', ['.xml']);

      await pluginManager.registerVisualizer(plugin);

      expect(plugin.initialize).toHaveBeenCalledWith(mockContext);
      expect(mockLogger.success).toHaveBeenCalledWith(
        expect.stringContaining('Registered visualizer plugin: Test Plugin')
      );
      expect(pluginManager.getAllVisualizerPlugins()).toContain(plugin);
    });

    it('enforces payloadOnly invariants before direct-registration initialization', async () => {
      const plugin = createMockPlugin('payload', 'Payload', []);
      (plugin.getMetadataPluginInfo as jest.Mock).mockReturnValue({
        id: 'payload',
        name: 'Payload',
        author: 'Test Author',
        filePatterns: [],
        payloadOnly: true,
      });

      await expect(pluginManager.registerVisualizer(plugin)).rejects.toThrow(
        'Invalid visualizer plugin structure'
      );
      expect(plugin.initialize).not.toHaveBeenCalled();
    });

    it('should overwrite existing plugin with same ID', async () => {
      const plugin1 = createMockPlugin('test', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('test', 'Plugin 2', ['.json']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      expect(plugin1.dispose).toHaveBeenCalled();
      expect(plugin2.initialize).toHaveBeenCalled();
      expect(mockLogger.warn).toHaveBeenCalledWith(
        expect.stringContaining('is already registered. Overwriting')
      );
      expect(pluginManager.getAllVisualizerPlugins()).toHaveLength(1);
      expect(pluginManager.getAllVisualizerPlugins()[0]).toBe(plugin2);
    });

    it('keeps the initialized replacement when the old plugin dispose throws', async () => {
      const plugin1 = createMockPlugin('test', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('test', 'Plugin 2', ['.json']);
      (plugin1.dispose as jest.Mock).mockImplementation(() => {
        throw new Error('Dispose failed');
      });

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      expect(pluginManager.getAllVisualizerPlugins()).toEqual([plugin2]);
      expect(pluginManager.getPluginStatus('test')).toMatchObject({
        availability: 'ready',
        plugin: plugin2,
      });
      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to replace visualizer plugin test:',
        expect.any(Error)
      );
    });

    it('treats re-registration of the same live instance as idempotent', async () => {
      const plugin = createMockPlugin('test', 'Plugin', ['.xml']);

      await pluginManager.registerVisualizer(plugin);
      await pluginManager.registerVisualizer(plugin);

      expect(plugin.initialize).toHaveBeenCalledTimes(1);
      expect(plugin.dispose).not.toHaveBeenCalled();
      expect(pluginManager.getAllVisualizerPlugins()).toEqual([plugin]);
      expect(pluginManager.getPluginStatus('test')).toMatchObject({
        availability: 'ready',
        plugin,
      });
    });

    it('should handle initialization errors during registration', async () => {
      const plugin = createMockPlugin('test', 'Test Plugin', ['.xml']);
      (plugin.initialize as jest.Mock).mockRejectedValue(new Error('Init failed'));

      await expect(pluginManager.registerVisualizer(plugin)).rejects.toThrow('Init failed');
      // Error is logged with error object as second parameter
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to register visualizer plugin test:'),
        expect.any(Error)
      );
    });

    it('should handle plugins without dispose method', async () => {
      const plugin1 = createMockPlugin('test', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('test', 'Plugin 2', ['.json']);
      delete (plugin2 as any).dispose;

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      // Should not throw even though plugin1.dispose exists
      expect(pluginManager.getAllVisualizerPlugins()).toHaveLength(1);
    });
  });

  describe('unregisterVisualizer', () => {
    it('should unregister a plugin', async () => {
      const plugin = createMockPlugin('test', 'Test Plugin', ['.xml']);

      await pluginManager.registerVisualizer(plugin);
      pluginManager.unregisterVisualizer('test');

      expect(plugin.dispose).toHaveBeenCalled();
      expect(pluginManager.getAllVisualizerPlugins()).toHaveLength(0);
      expect(mockLogger.info).toHaveBeenCalledWith('Unregistered visualizer plugin: test');
    });

    it('should handle non-existent plugin gracefully', () => {
      pluginManager.unregisterVisualizer('nonexistent');

      expect(pluginManager.getAllVisualizerPlugins()).toHaveLength(0);
      // Should not throw or log error
    });

    it('should handle dispose errors gracefully', async () => {
      const plugin = createMockPlugin('test', 'Test Plugin', ['.xml']);
      const listener = jest.fn();
      pluginManager.onDidChangePluginRegistry(listener);
      (plugin.dispose as jest.Mock).mockImplementation(() => {
        throw new Error('Dispose failed');
      });

      await pluginManager.registerVisualizer(plugin);
      pluginManager.unregisterVisualizer('test');

      expect(mockLogger.error).toHaveBeenCalledWith(
        'Failed to unregister visualizer plugin test:',
        expect.any(Error)
      );
      expect(pluginManager.getAllVisualizerPlugins()).toHaveLength(0);
      expect(pluginManager.getPluginStatus('test')).toBeUndefined();
      expect(listener).toHaveBeenLastCalledWith({ type: 'unregistered', pluginId: 'test' });
    });
  });

  describe('findVisualizerPluginForFile', () => {
    it('should find plugin that can handle file', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 0, true);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json'], 0, false);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const result = pluginManager.findVisualizerPluginForFile('test.xml');

      expect(result).toBe(plugin1);
      expect(plugin1.canHandle).toHaveBeenCalledWith('test.xml');
      expect(plugin2.canHandle).toHaveBeenCalledWith('test.xml');
    });

    it('should return undefined when no plugins registered', () => {
      const result = pluginManager.findVisualizerPluginForFile('test.xml');
      expect(result).toBeUndefined();
    });

    it('should return undefined when no plugin can handle file', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 0, false);

      await pluginManager.registerVisualizer(plugin);

      const result = pluginManager.findVisualizerPluginForFile('test.json');

      expect(result).toBeUndefined();
    });

    it('should select plugin with higher priority', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 10, true);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.xml'], 20, true);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const result = pluginManager.findVisualizerPluginForFile('test.xml');

      expect(result).toBe(plugin2); // Higher priority
    });

    it('should select first plugin when priorities are equal', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 10, true);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.xml'], 10, true);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const result = pluginManager.findVisualizerPluginForFile('test.xml');

      // Should return first registered plugin when priorities are equal
      expect(result).toBe(plugin1);
    });

    it('should handle canHandle errors gracefully', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 0, true);
      (plugin.canHandle as jest.Mock).mockImplementation(() => {
        throw new Error('canHandle error');
      });

      await pluginManager.registerVisualizer(plugin);

      const result = pluginManager.findVisualizerPluginForFile('test.xml');

      expect(result).toBeUndefined();
      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Error checking if visualizer plugin'),
        expect.any(Error)
      );
    });

    it('should log when multiple plugins match', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 10, true);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.xml'], 20, true);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      pluginManager.findVisualizerPluginForFile('test.xml');

      expect(mockLogger.info).toHaveBeenCalledWith(
        expect.stringContaining('Multiple visualizer plugins can handle')
      );
    });
  });

  describe('getVisualizerPluginById', () => {
    it('should return the plugin registered under the given id', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      expect(pluginManager.getVisualizerPluginById('plugin1')).toBe(plugin1);
      expect(pluginManager.getVisualizerPluginById('plugin2')).toBe(plugin2);
    });

    it('should return undefined when no plugin has the given id', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      await pluginManager.registerVisualizer(plugin);

      expect(pluginManager.getVisualizerPluginById('nonexistent')).toBeUndefined();
    });

    it('should return undefined when no plugins are registered', () => {
      expect(pluginManager.getVisualizerPluginById('plugin1')).toBeUndefined();
    });

    it('should resolve each id to its own plugin regardless of registration order', async () => {
      // By-id lookup is order-agnostic and independent of file patterns / canHandle:
      // two plugins can share the same filePatterns yet each id resolves to its own plugin,
      // even when registered in reverse.
      const alpha = createMockPlugin('alpha', 'Alpha', ['.xml']);
      const beta = createMockPlugin('beta', 'Beta', ['.xml']);

      await pluginManager.registerVisualizer(beta);
      await pluginManager.registerVisualizer(alpha);

      expect(pluginManager.getVisualizerPluginById('alpha')).toBe(alpha);
      expect(pluginManager.getVisualizerPluginById('beta')).toBe(beta);
    });
  });

  describe('getAllVisualizerPlugins', () => {
    it('should return all registered plugins', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const plugins = pluginManager.getAllVisualizerPlugins();

      expect(plugins).toHaveLength(2);
      expect(plugins).toContain(plugin1);
      expect(plugins).toContain(plugin2);
    });

    it('should return empty array when no plugins registered', () => {
      const plugins = pluginManager.getAllVisualizerPlugins();

      expect(plugins).toHaveLength(0);
    });
  });

  describe('isSupportedFileForVisualization', () => {
    it('should return true when plugin can handle file', async () => {
      const plugin = createMockPlugin('plugin1', 'Plugin 1', ['.xml'], 0, true);

      await pluginManager.registerVisualizer(plugin);

      const result = pluginManager.isSupportedFileForVisualization('test.xml');

      expect(result).toBe(true);
    });

    it('should return false when no plugin can handle file', () => {
      const result = pluginManager.isSupportedFileForVisualization('test.xml');

      expect(result).toBe(false);
    });
  });

  describe('getSupportedFilePatterns', () => {
    it('should return all file patterns from registered plugins', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml', '.object-meta.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json', '.flow-meta.xml']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const patterns = pluginManager.getSupportedFilePatterns();

      expect(patterns).toHaveLength(4);
      expect(patterns).toContain('.xml');
      expect(patterns).toContain('.object-meta.xml');
      expect(patterns).toContain('.json');
      expect(patterns).toContain('.flow-meta.xml');
    });

    it('should deduplicate file patterns', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.xml']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      const patterns = pluginManager.getSupportedFilePatterns();

      expect(patterns).toHaveLength(1);
      expect(patterns).toContain('.xml');
    });

    it('should return empty array when no plugins registered', () => {
      const patterns = pluginManager.getSupportedFilePatterns();

      expect(patterns).toHaveLength(0);
    });
  });

  describe('reloadAll', () => {
    it('should reload all plugins', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      // Track initial call counts
      const initialCallCount1 = (plugin1.initialize as jest.Mock).mock.calls.length;
      const initialCallCount2 = (plugin2.initialize as jest.Mock).mock.calls.length;

      await pluginManager.reloadAll();

      expect(plugin1.dispose).toHaveBeenCalled();
      expect(plugin2.dispose).toHaveBeenCalled();
      // Initialize should be called once more during reload
      expect(plugin1.initialize).toHaveBeenCalledTimes(initialCallCount1 + 1);
      expect(plugin2.initialize).toHaveBeenCalledTimes(initialCallCount2 + 1);
      expect(mockLogger.success).toHaveBeenCalledWith(
        expect.stringContaining('Reloaded 2 visualizer plugin(s)')
      );
    });

    it('should handle reload errors gracefully', async () => {
      const plugin1 = createMockPlugin('plugin1', 'Plugin 1', ['.xml']);
      const plugin2 = createMockPlugin('plugin2', 'Plugin 2', ['.json']);

      // Make plugin2 initialization fail during reload
      (plugin2.initialize as jest.Mock)
        .mockResolvedValueOnce(undefined) // First call (register) succeeds
        .mockRejectedValueOnce(new Error('Reload failed')); // Second call (reload) fails

      await pluginManager.registerVisualizer(plugin1);
      await pluginManager.registerVisualizer(plugin2);

      jest.clearAllMocks();

      await pluginManager.reloadAll();

      expect(mockLogger.error).toHaveBeenCalledWith(
        expect.stringContaining('Failed to reload visualizer plugin plugin2'),
        expect.any(Error)
      );
      // Plugin1 should still be reloaded successfully
      expect(plugin1.initialize).toHaveBeenCalled();
    });
  });
});
