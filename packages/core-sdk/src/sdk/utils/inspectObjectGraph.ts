/**
 * Copyright (c) 2026, Salesforce, Inc.
 * All rights reserved.
 * Licensed under the BSD 3-Clause license.
 * For full license text, see LICENSE.txt file in the repo root or https://opensource.org/licenses/BSD-3-Clause
 **/

export type ObjectGraphIssueCode =
  | 'REPEATED_REFERENCE'
  | 'UNEXPECTED_PROTOTYPE'
  | 'SYMBOL_KEY'
  | 'FORBIDDEN_KEY'
  | 'ACCESSOR_PROPERTY'
  | 'TOO_DEEP'
  | 'INSPECTION_FAILED';

/**
 * One problem found by {@link inspectObjectGraph}. `path` and `message` are
 * content-free: `path` is built from `$` (the root), array indexes such as
 * `[2]` and `.<property>` for every object member, so it never holds a member
 * name or a value.
 */
export interface ObjectGraphIssue {
  path: string;
  code: ObjectGraphIssueCode;
  message: string;
}

const DEFAULT_MAX_DEPTH = 64;
const FORBIDDEN_KEYS: ReadonlySet<string> = new Set(['__proto__', 'constructor', 'prototype']);
const ARRAY_INDEX = /^(0|[1-9]\d*)$/;

const MESSAGES: Readonly<Record<ObjectGraphIssueCode, string>> = {
  REPEATED_REFERENCE: 'repeated object references are not allowed.',
  UNEXPECTED_PROTOTYPE: 'only plain objects, null-prototype objects and arrays are allowed.',
  SYMBOL_KEY: 'symbol keys are not allowed.',
  FORBIDDEN_KEY: 'forbidden own key.',
  ACCESSOR_PROPERTY: 'accessor properties are not allowed.',
  TOO_DEEP: 'nesting is too deep.',
  INSPECTION_FAILED: 'the object could not be inspected.',
};

interface PendingValue {
  value: unknown;
  path: string;
  depth: number;
}

type Report = (path: string, code: ObjectGraphIssueCode) => void;

/**
 * Check that a value is a tree of plain data before trusting it: plain or
 * null-prototype objects, arrays and primitives, each object reached once.
 * Returns every issue found, so an empty array means the value is safe.
 *
 * - Walks with an explicit stack, so deep input cannot overflow the call stack.
 * - Reads members through property descriptors and never runs a getter.
 * - Never throws. Proxy traps can still run, and a trap that throws becomes an
 *   `INSPECTION_FAILED` issue at that object's path.
 * - A value nested more than `maxDepth` levels below the root (default 64) is
 *   `TOO_DEEP`, and its contents are not inspected.
 * - Functions are `UNEXPECTED_PROTOTYPE`. Other primitives are not checked.
 *
 * Size limits are the host's job, not this function's.
 */
export function inspectObjectGraph(
  root: unknown,
  options: { maxDepth?: number } = {}
): ObjectGraphIssue[] {
  const maxDepth = options.maxDepth ?? DEFAULT_MAX_DEPTH;
  const issues: ObjectGraphIssue[] = [];
  const report: Report = (path, code) => issues.push({ path, code, message: MESSAGES[code] });
  const seen = new WeakSet<object>();
  const stack: PendingValue[] = [{ value: root, path: '$', depth: 0 }];

  for (let entry = stack.pop(); entry !== undefined; entry = stack.pop()) {
    const { value, path, depth } = entry;
    if (depth > maxDepth) {
      report(path, 'TOO_DEEP');
      continue;
    }
    if (typeof value === 'function') {
      report(path, 'UNEXPECTED_PROTOTYPE');
      continue;
    }
    if (typeof value !== 'object' || value === null) {
      continue;
    }
    if (seen.has(value)) {
      report(path, 'REPEATED_REFERENCE');
      continue;
    }
    seen.add(value);
    try {
      inspectMembers(value, entry, stack, report);
    } catch {
      report(path, 'INSPECTION_FAILED');
    }
  }
  return issues;
}

function inspectMembers(
  value: object,
  { path, depth }: PendingValue,
  stack: PendingValue[],
  report: Report
): void {
  const isArray = Array.isArray(value);
  const prototype = Reflect.getPrototypeOf(value);
  const plain = isArray
    ? prototype === Array.prototype
    : prototype === Object.prototype || prototype === null;
  if (!plain) {
    report(path, 'UNEXPECTED_PROTOTYPE');
    return;
  }

  for (const key of Reflect.ownKeys(value)) {
    if (typeof key !== 'string') {
      report(path, 'SYMBOL_KEY');
      continue;
    }
    if (isArray && key === 'length') {
      continue;
    }
    // Array indexes are structural. Every other member name is caller content.
    const childPath = isArray && ARRAY_INDEX.test(key) ? `${path}[${key}]` : `${path}.<property>`;
    if (FORBIDDEN_KEYS.has(key)) {
      report(childPath, 'FORBIDDEN_KEY');
      continue;
    }
    const descriptor = Reflect.getOwnPropertyDescriptor(value, key);
    if (!descriptor || !('value' in descriptor)) {
      report(childPath, 'ACCESSOR_PROPERTY');
      continue;
    }
    stack.push({ value: descriptor.value, path: childPath, depth: depth + 1 });
  }
}
