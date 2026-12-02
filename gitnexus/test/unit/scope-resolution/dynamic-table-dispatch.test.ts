/**
 * Unit/pipeline tests for two-step dynamic lookup-table dispatch (`const h = T[k]; h(...)`).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  getRelationships,
  writeFixtureRepo,
  type RelEdge,
} from '../../helpers/resolution-graph.js';
import { runPipelineFromRepo } from '../../../src/core/ingestion/pipeline.js';
import type { PipelineResult } from '../../../src/types/pipeline.js';
import { PROPERTY_DISPATCH_CONFIDENCE } from '../../../src/core/ingestion/scope-resolution/passes/property-dispatch.js';

describe('two-step dynamic lookup-table dispatch', () => {
  let repoDir: string;
  let result: PipelineResult;
  let calls: RelEdge[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-dynamic-table-dispatch-'));
    writeFixtureRepo(repoDir, {
      'src/handlers.ts': `
export function handleAlpha(x: string): string {
  return x;
}
export function handleBeta(x: string): string {
  return x;
}
export function fallbackHandler(x: string): string {
  return x;
}

export const HANDLERS: Record<'a' | 'b', (x: string) => string> = {
  a: handleAlpha,
  b: handleBeta,
};
`,
      'src/dispatch.ts': `
import { HANDLERS, fallbackHandler } from './handlers.js';

export function dispatchDirectVar(k: 'a' | 'b', x: string): string {
  const h = HANDLERS[k];
  return h(x);
}

export function dispatchTernaryVar(flag: boolean, k: 'a' | 'b', x: string): string {
  const h = flag ? HANDLERS[k] : fallbackHandler;
  return h(x);
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
    calls = getRelationships(result, 'CALLS');
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits dynamic-table-dispatch edges for `const h = HANDLERS[k]; h(x)`', () => {
    const edges = calls.filter(
      (c) => c.source === 'dispatchDirectVar' && c.rel.reason === 'dynamic-table-dispatch',
    );
    expect(edges.map((e) => e.target).sort()).toEqual(['handleAlpha', 'handleBeta']);
    for (const edge of edges) {
      expect(edge.rel.confidence).toBe(PROPERTY_DISPATCH_CONFIDENCE);
    }
  });

  it('emits dynamic-table-dispatch edges for `const h = flag ? HANDLERS[k] : fallback; h(x)`', () => {
    const tableEdges = calls.filter(
      (c) => c.source === 'dispatchTernaryVar' && c.rel.reason === 'dynamic-table-dispatch',
    );
    expect(tableEdges.map((e) => e.target).sort()).toEqual(['handleAlpha', 'handleBeta']);
    const fallbackEdge = calls.find(
      (c) => c.source === 'dispatchTernaryVar' && c.target === 'fallbackHandler',
    );
    expect(fallbackEdge).toBeDefined();
  });
});

describe('property-dispatch skips receiver-resolved calls, builtins, and external package chains', () => {
  let repoDir: string;
  let result: PipelineResult;
  let calls: RelEdge[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-prop-dispatch-filter-'));
    writeFixtureRepo(repoDir, {
      'src/table.ts': `
export function shapeFindTreeCard(): void {}
export function localOptional(): void {}
export function localAt(): void {}
export function localJson(): void {}

export const FIND_SHAPERS = {
  tree: shapeFindTreeCard,
  optional: localOptional,
  at: localAt,
  json: localJson,
};
`,
      'src/vault.ts': `
export class Vault {
  tree(): string {
    return 'ok';
  }
}
`,
      'src/caller.ts': `
import { z } from 'zod';
import { Vault } from './vault.js';

export function useVault(vault: Vault): string {
  return vault.tree();
}

export function useTypedCast(stub: unknown): string {
  return (stub as Pick<Vault, 'tree'>).tree();
}

export function useBuiltinsAndExternal(arr: string[], res: Response): unknown {
  const s = z.string().optional();
  const a = arr.at(0);
  const j = res.json();
  return { s, a, j };
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
    calls = getRelationships(result, 'CALLS');
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('does not emit false property-dispatch edges on resolved Vault.tree or Pick<Vault> cast calls', () => {
    const vaultEdges = calls.filter((c) => c.source === 'useVault');
    expect(vaultEdges.some((e) => e.target === 'tree' && e.rel.confidence === 0.85)).toBe(true);
    expect(vaultEdges.some((e) => e.rel.reason === 'property-dispatch')).toBe(false);

    const castEdges = calls.filter((c) => c.source === 'useTypedCast');
    expect(castEdges.some((e) => e.target === 'tree')).toBe(true);
    expect(castEdges.some((e) => e.rel.reason === 'property-dispatch')).toBe(false);
  });

  it('does not emit false property-dispatch edges on external package or builtin method calls', () => {
    const propEdges = calls.filter(
      (c) => c.source === 'useBuiltinsAndExternal' && c.rel.reason === 'property-dispatch',
    );
    expect(propEdges).toEqual([]);
  });
});
