/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

import { inspectObjectGraph, type ObjectGraphIssueCode } from '../inspectObjectGraph.js';

const codesOf = (root: unknown, options?: { maxDepth?: number }): ObjectGraphIssueCode[] =>
  inspectObjectGraph(root, options).map((issue) => issue.code);

/** Wrap a leaf in `levels` objects, so the leaf sits `levels` below the root. */
const nest = (levels: number): unknown => {
  let value: unknown = 'leaf';
  for (let i = 0; i < levels; i++) {
    value = { child: value };
  }
  return value;
};

describe('inspectObjectGraph', () => {
  it('accepts a tree of plain data', () => {
    const nullPrototype = Object.assign(Object.create(null) as object, { id: 'a' });
    const root = {
      text: 'x',
      count: 3,
      flag: false,
      nothing: null,
      missing: undefined,
      list: [1, 'two', [3], { four: 4 }],
      nested: { deeper: { nullPrototype } },
    };

    expect(inspectObjectGraph(root)).toEqual([]);
  });

  it('accepts primitives at the root', () => {
    expect(inspectObjectGraph('text')).toEqual([]);
    expect(inspectObjectGraph(null)).toEqual([]);
    expect(inspectObjectGraph(undefined)).toEqual([]);
  });

  it('reports an object reached twice as REPEATED_REFERENCE', () => {
    const shared = { id: 1 };

    expect(inspectObjectGraph({ a: shared, b: shared })).toEqual([
      { path: '$.<property>', code: 'REPEATED_REFERENCE', message: expect.any(String) },
    ]);
  });

  it('reports a cycle as REPEATED_REFERENCE and terminates', () => {
    const items: unknown[] = [];
    items.push(items);

    expect(inspectObjectGraph(items)).toEqual([
      { path: '$[0]', code: 'REPEATED_REFERENCE', message: expect.any(String) },
    ]);
  });

  it.each([
    ['a class instance', new (class Point {})()],
    ['a Date', new Date(0)],
    ['a Map', new Map()],
    ['an array with a swapped prototype', Object.setPrototypeOf([], Object.prototype) as unknown],
    ['a function', () => undefined],
  ])('reports %s as UNEXPECTED_PROTOTYPE', (_label, value) => {
    expect(inspectObjectGraph({ list: [value] })).toEqual([
      { path: '$.<property>[0]', code: 'UNEXPECTED_PROTOTYPE', message: expect.any(String) },
    ]);
  });

  it('reports a symbol key as SYMBOL_KEY', () => {
    expect(codesOf({ [Symbol('tag')]: 1 })).toEqual(['SYMBOL_KEY']);
  });

  it.each(['__proto__', 'constructor', 'prototype'])(
    'reports an own %s key as FORBIDDEN_KEY',
    (key) => {
      const root: unknown = JSON.parse(`{ "safe": 1, "${key}": { "polluted": true } }`);

      expect(inspectObjectGraph(root)).toEqual([
        { path: '$.<property>', code: 'FORBIDDEN_KEY', message: expect.any(String) },
      ]);
    }
  );

  it('reports getters and setters as ACCESSOR_PROPERTY without running them', () => {
    const get = jest.fn(() => ({ hidden: true }));
    const set = jest.fn();
    const root = {};
    Object.defineProperty(root, 'read', { get, enumerable: true });
    Object.defineProperty(root, 'write', { set, enumerable: true });

    expect(codesOf(root)).toEqual(['ACCESSOR_PROPERTY', 'ACCESSOR_PROPERTY']);
    expect(get).not.toHaveBeenCalled();
    expect(set).not.toHaveBeenCalled();
  });

  it('accepts nesting up to the default limit of 64 and reports deeper nesting as TOO_DEEP', () => {
    expect(inspectObjectGraph(nest(64))).toEqual([]);

    const issues = inspectObjectGraph(nest(65));
    expect(issues).toEqual([
      { path: expect.any(String), code: 'TOO_DEEP', message: expect.any(String) },
    ]);
    expect(issues[0].path.split('.<property>')).toHaveLength(66);
  });

  it('honours a custom maxDepth', () => {
    expect(codesOf(nest(2), { maxDepth: 2 })).toEqual([]);
    expect(codesOf(nest(3), { maxDepth: 2 })).toEqual(['TOO_DEEP']);
  });

  it('walks very deep input without overflowing the call stack', () => {
    expect(codesOf(nest(50_000), { maxDepth: 50_000 })).toEqual([]);
  });

  it('reports a Proxy whose trap throws as INSPECTION_FAILED instead of throwing', () => {
    const throwing = new Proxy(
      {},
      {
        ownKeys: () => {
          throw new Error('trap');
        },
      }
    );
    const revoked = Proxy.revocable({}, {});
    revoked.revoke();

    expect(inspectObjectGraph({ throwing, revoked: [revoked.proxy] })).toEqual(
      expect.arrayContaining([
        { path: '$.<property>', code: 'INSPECTION_FAILED', message: expect.any(String) },
        { path: '$.<property>[0]', code: 'INSPECTION_FAILED', message: expect.any(String) },
      ])
    );
  });

  it('keeps member names and values out of paths and messages', () => {
    const secret = 'SECRET_member_name';
    const shared = { [secret]: secret };
    const list: unknown[] = [shared];
    Object.assign(list, { [secret]: new Date(0) });
    const root: Record<string, unknown> = JSON.parse(
      `{ "${secret}": { "__proto__": "${secret}" } }`
    );
    root.list = list;
    root.again = shared;
    Object.defineProperty(root, `${secret}_getter`, { get: () => secret, enumerable: true });

    const issues = inspectObjectGraph(root);

    expect(new Set(issues.map((issue) => issue.code))).toEqual(
      new Set(['FORBIDDEN_KEY', 'REPEATED_REFERENCE', 'UNEXPECTED_PROTOTYPE', 'ACCESSOR_PROPERTY'])
    );
    expect(JSON.stringify(issues)).not.toContain('SECRET');
  });
});
