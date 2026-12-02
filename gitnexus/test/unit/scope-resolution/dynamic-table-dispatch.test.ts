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
