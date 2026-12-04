/**
 * TypeScript/JavaScript: value-position function references (#2437).
 *
 * Registration (`{ emitScopeCaptures: emitHook }`, shorthand `{ emitHook }`)
 * emits a reference-class USES edge — a registration is not an invocation.
 * Invocation is recovered by the field-based property-dispatch pass:
 * member-call sites `x.emitScopeCaptures()` gain synthesized CALLS edges
 * (reason `property-dispatch`, discounted confidence) to every function
 * registered under that property name. Non-callable values emit nothing
 * (resolution is MethodRegistry-gated), and promiscuous keys past the
 * fan-out cap are dropped entirely.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import path from 'path';
import fs from 'node:fs';
import os from 'node:os';
import {
  getRelationships,
  runPipelineFromRepo,
  writeFixtureRepo,
  type PipelineResult,
  type RelEdge,
} from './helpers.js';
import {
  MAX_PROPERTY_DISPATCH_FANOUT,
  PROPERTY_DISPATCH_CONFIDENCE,
} from '../../../src/core/ingestion/scope-resolution/passes/property-dispatch.js';
import { _captureLogger, type PinoLogRecord } from '../../../src/core/logger.js';

function edgesFrom(edges: RelEdge[], sourceFile: string): RelEdge[] {
  return edges.filter((c) => c.sourceFilePath === sourceFile);
}

const VALUE_REF_REASON = 'scope-resolution: value-ref';
const DISPATCH_REASON = 'property-dispatch';

describe('value-position function references (#2437)', () => {
  let repoDir: string;
  let result: PipelineResult;
  let calls: RelEdge[];
  let uses: RelEdge[];
  let logRecords: PinoLogRecord[];

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-value-refs-'));
    const cappedFunctions = Array.from(
      { length: MAX_PROPERTY_DISPATCH_FANOUT + 1 },
      (_, i) =>
        `export function capped${i}(): void {}\nexport const holder${i} = { common: capped${i} };`,
    ).join('\n');
    writeFixtureRepo(repoDir, {
      // Same-file provider object: hook value, plain value, factory call.
      'src/provider.ts': `
export function emitHook(): void {}
export const DEFAULT_PORT = 8080;
export function createVisitor(): () => void {
  return () => {};
}
export function targetCallback(): void {}
export function invokeCallback(callback: () => void): void { callback(); }
export const provider = {
  emitScopeCaptures: emitHook,
  runWithCallback: invokeCallback,
  port: DEFAULT_PORT,
  cfgVisitor: createVisitor(),
};
`,
      // Dispatch through the property — the scope-extractor-bridge shape.
      'src/bridge.ts': `
import { provider, targetCallback } from './provider';
export function runBridge(): void {
  provider.emitScopeCaptures();
  provider.runWithCallback(targetCallback);
  provider.toString();
}
`,
      // Cross-file registration: the c-cpp.ts shape.
      'src/impl.ts': `
export function emitCrossHook(): void {}
`,
      'src/registry.ts': `
import { emitCrossHook } from './impl';
export const registry = { emitScopeCaptures: emitCrossHook };
`,
      // Aliased import as pair value.
      'src/alias-registry.ts': `
import { emitCrossHook as hookImpl } from './impl';
export const aliasRegistry = { emitScopeCaptures: hookImpl };
`,
      // Shorthand registration + dispatch through it.
      'src/shorthand.ts': `
import { emitCrossHook } from './impl';
export const shorthandRegistry = { emitCrossHook };
`,
      'src/dispatch-shorthand.ts': `
import { shorthandRegistry } from './shorthand';
export function runShorthand(): void {
  shorthandRegistry.emitCrossHook();
}
`,
      // Destructuring shorthand must NOT produce a value-ref.
      'src/destructure.ts': `
export function pickHook(): void {}
const holder = { pickHook };
const { pickHook: picked } = holder;
export const keep = picked;
`,
      // Fan-out cap: one key registered by MAX+1 distinct functions.
      'src/capped.ts': `
${cappedFunctions}
`,
      'src/dispatch-capped.ts': `
import { holder0 } from './capped';
export function runCap(): void {
  holder0.common();
}
`,
      // JavaScript twins (separate query file, same patterns).
      'src/js/provider.js': `
export function emitJsHook() {}
export const DEFAULT_LIMIT = 5;
export const jsProvider = { emitScopeCaptures: emitJsHook, limit: DEFAULT_LIMIT };
`,
      'src/js/shorthand.js': `
import { emitJsHook } from './provider';
export const jsShorthand = { emitJsHook };
`,
      'src/js/bridge.js': `
import { jsProvider } from './provider';
export function runJsBridge() {
  jsProvider.emitScopeCaptures();
}
`,
    });
    const loggerCapture = _captureLogger();
    try {
      result = await runPipelineFromRepo(repoDir, () => {}, {});
      logRecords = loggerCapture.records();
    } finally {
      loggerCapture.restore();
    }
    calls = getRelationships(result, 'CALLS');
    uses = getRelationships(result, 'USES');
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  // ── Registration → USES ──────────────────────────────────────────────────

  it('emits USES from the provider file to a same-file longhand hook value', () => {
    const edge = edgesFrom(uses, 'src/provider.ts').find((c) => c.target === 'emitHook');
    expect(edge).toBeDefined();
    expect(edge!.sourceLabel).toBe('File');
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });

  it('does not emit CALLS at the registration site', () => {
    expect(
      edgesFrom(calls, 'src/provider.ts').find(
        (c) => c.target === 'emitHook' && c.rel.reason === VALUE_REF_REASON,
      ),
    ).toBe(undefined);
  });

  it('emits nothing for a non-callable pair value', () => {
    expect(edgesFrom(calls, 'src/provider.ts').find((c) => c.target === 'DEFAULT_PORT')).toBe(
      undefined,
    );
    expect(
      edgesFrom(uses, 'src/provider.ts').find(
        (c) => c.target === 'DEFAULT_PORT' && c.rel.reason === VALUE_REF_REASON,
      ),
    ).toBe(undefined);
  });

  it('keeps a factory-call pair value as a single call-site CALLS edge', () => {
    const factory = edgesFrom(calls, 'src/provider.ts').filter((c) => c.target === 'createVisitor');
    expect(factory).toHaveLength(1);
    expect(factory[0]!.rel.reason).not.toBe(DISPATCH_REASON);
  });

  it('emits USES across files for an imported hook (the c-cpp.ts shape)', () => {
    const edge = edgesFrom(uses, 'src/registry.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });

  it('resolves an aliased import pair value to the original definition', () => {
    const edge = edgesFrom(uses, 'src/alias-registry.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
  });

  it('emits USES for a shorthand property referencing an imported hook', () => {
    const edge = edgesFrom(uses, 'src/shorthand.ts').find((c) => c.target === 'emitCrossHook');
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/impl.ts');
  });

  it('emits exactly one value-ref USES per site (object shorthand), none for destructuring', () => {
    const destructure = edgesFrom(uses, 'src/destructure.ts').filter(
      (c) => c.target === 'pickHook' && c.rel.reason === VALUE_REF_REASON,
    );
    expect(destructure).toHaveLength(1);
  });

  // ── Dispatch → synthesized CALLS ─────────────────────────────────────────

  it('synthesizes CALLS from the dispatch site to the registered hook', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runBridge' && c.target === 'emitHook' && c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
    expect(edge!.targetFilePath).toBe('src/provider.ts');
    expect(edge!.rel.confidence).toBe(PROPERTY_DISPATCH_CONFIDENCE);
  });

  it('propagates a callback through a property-dispatched wrapper before indirect resolution', () => {
    const edge = calls.find(
      (candidate) =>
        candidate.source === 'invokeCallback' &&
        candidate.target === 'targetCallback' &&
        candidate.rel.reason === 'callable-value-flow',
    );
    expect(edge).toBeDefined();
    expect(edge!.sourceFilePath).toBe('src/provider.ts');
    expect(edge!.targetFilePath).toBe('src/provider.ts');
  });

  it('dispatch fans out to every same-language registration of the property name', () => {
    // `emitScopeCaptures` is registered in TypeScript by emitHook
    // (provider.ts) and emitCrossHook (registry.ts + alias-registry.ts,
    // deduped by def) — a TS call through the key reaches both. emitJsHook
    // is NOT reached: scope resolution runs per language provider, so JS
    // registrations are visible only to JS dispatch sites (see runJsBridge).
    const targets = calls
      .filter((c) => c.source === 'runBridge' && c.rel.reason === DISPATCH_REASON)
      .map((c) => c.target)
      .sort();
    expect(targets).toEqual(['emitCrossHook', 'emitHook', 'invokeCallback']);
  });

  it('dispatches through a shorthand-registered key', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runShorthand' &&
        c.target === 'emitCrossHook' &&
        c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
  });

  it('does not synthesize CALLS for unregistered member calls', () => {
    expect(calls.find((c) => c.target === 'toString' && c.rel.reason === DISPATCH_REASON)).toBe(
      undefined,
    );
  });

  it('drops keys past the fan-out cap entirely', () => {
    const cappedDispatch = calls.filter(
      (c) => c.rel.reason === DISPATCH_REASON && c.target.startsWith('capped'),
    );
    expect(cappedDispatch).toEqual([]);

    const capWarnings = logRecords.filter(
      (record) =>
        record.msg ===
        'property-dispatch: keys over the fan-out cap were dropped (no CALLS synthesized for them)',
    );
    expect(capWarnings).toHaveLength(1);
    expect(capWarnings[0]).toMatchObject({
      level: 40,
      lang: 'typescript',
      skippedKeys: 1,
      fanoutCap: MAX_PROPERTY_DISPATCH_FANOUT,
    });
  });

  it('every property-dispatch edge targets a registered hook', () => {
    const dispatchTargets = new Set(
      calls.filter((c) => c.rel.reason === DISPATCH_REASON).map((c) => c.target),
    );
    expect([...dispatchTargets].sort()).toEqual([
      'emitCrossHook',
      'emitHook',
      'emitJsHook',
      'invokeCallback',
    ]);
  });

  // ── JavaScript twins ─────────────────────────────────────────────────────

  it('emits USES for JavaScript longhand and shorthand hook values', () => {
    const longhand = edgesFrom(uses, 'src/js/provider.js').find((c) => c.target === 'emitJsHook');
    expect(longhand).toBeDefined();
    expect(longhand!.rel.reason).toBe(VALUE_REF_REASON);
    const shorthand = edgesFrom(uses, 'src/js/shorthand.js').find((c) => c.target === 'emitJsHook');
    expect(shorthand).toBeDefined();
  });

  it('synthesizes CALLS from a JavaScript dispatch site', () => {
    const edge = calls.find(
      (c) =>
        c.source === 'runJsBridge' && c.target === 'emitJsHook' && c.rel.reason === DISPATCH_REASON,
    );
    expect(edge).toBeDefined();
  });

  it('emits nothing for a non-callable JavaScript pair value', () => {
    expect(edgesFrom(calls, 'src/js/provider.js').find((c) => c.target === 'DEFAULT_LIMIT')).toBe(
      undefined,
    );
  });
});

// ---------------------------------------------------------------------------
// Declarator-named arrows: `const handler = () => {}` referenced as a pair
// value. Pins whether the arrow def is callable-labeled (USES emitted) —
// kept as its own suite so the pinned behavior is visible in isolation.
// ---------------------------------------------------------------------------

describe('value-position reference to a const-arrow handler (#2437)', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-value-refs-arrow-'));
    writeFixtureRepo(repoDir, {
      'src/arrow.ts': `
const handler = (): void => {};
export const arrowRegistry = { onEvent: handler };
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits USES to the arrow function definition', () => {
    const edge = getRelationships(result, 'USES').find(
      (c) => c.sourceFilePath === 'src/arrow.ts' && c.target === 'handler',
    );
    expect(edge).toBeDefined();
    expect(edge!.rel.reason).toBe(VALUE_REF_REASON);
  });
});

describe('unshadowed built-in/global receivers skip property-dispatch', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-global-dispatch-'));
    writeFixtureRepo(repoDir, {
      'src/site.ts': `
export function allUsers(): void {}
export function keysHelper(): void {}
export function reflectHelper(): void {}
export const siteRegistry = {
  all: allUsers,
  keys: keysHelper,
  get: reflectHelper,
};
`,
      'src/worker.ts': `
export async function runWorker(): Promise<void> {
  await Promise.all([]);
  Object.keys({});
  Reflect.get({}, 'x');
}
export function runShadowed(): void {
  const Promise = { all: () => {} };
  Promise.all([]);
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('does not synthesize property-dispatch CALLS on unshadowed Promise, Object, or Reflect', () => {
    const workerCalls = edgesFrom(getRelationships(result, 'CALLS'), 'src/worker.ts').filter(
      (c) => c.source === 'runWorker' && c.rel.reason === DISPATCH_REASON,
    );
    expect(workerCalls).toEqual([]);
  });

  it('keeps shadowed local receivers eligible for property-dispatch on domain keys', () => {
    const shadowedCalls = edgesFrom(getRelationships(result, 'CALLS'), 'src/worker.ts').filter(
      (c) => c.source === 'runShadowed' && c.rel.reason === DISPATCH_REASON,
    );
    expect(shadowedCalls.map((c) => c.target)).toEqual(['allUsers']);
  });

  it('skips property-dispatch CALLS on built-in prototype method names such as push, call, get, and then', async () => {
    const protoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-proto-dispatch-'));
    try {
      writeFixtureRepo(protoDir, {
        'src/registry.ts': `
export function registeredPush(): void {}
export function registeredCall(): void {}
export function registeredGet(): void {}
export function registeredThen(): void {}
export function registeredDomainHook(): void {}
export const hookTable = {
  push: registeredPush,
  call: registeredCall,
  get: registeredGet,
  then: registeredThen,
  domainHook: registeredDomainHook,
};
`,
        'src/caller.ts': `
export function invokeThings(arr: unknown[], fn: () => void, bag: Record<string, () => void>): void {
  arr.push(1);
  fn.call(null);
  bag.get();
  Promise.resolve().then(() => {});
  bag.domainHook();
}
`,
      });
      const protoResult = await runPipelineFromRepo(protoDir, () => {}, {});
      const dispatchTargets = edgesFrom(getRelationships(protoResult, 'CALLS'), 'src/caller.ts')
        .filter((c) => c.source === 'invokeThings' && c.rel.reason === DISPATCH_REASON)
        .map((c) => c.target);
      expect(dispatchTargets).toEqual(['registeredDomainHook']);
    } finally {
      fs.rmSync(protoDir, { recursive: true, force: true });
    }
  }, 120000);
});

describe('callable functions referenced as values emit USES edges', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-callable-uses-'));
    writeFixtureRepo(repoDir, {
      'src/handlers.ts': `
export function importedArgFn(): void {}
export function importedArrFn(): void {}
export function importedRetFn(): void {}
export function importedVarFn(): void {}
`,
      'src/consumer.ts': `
import { importedArgFn, importedArrFn, importedRetFn, importedVarFn } from './handlers.js';

function localArgFn(): void {}
function localArrFn(): void {}
function localRetFn(): void {}
function localVarFn(): void {}
function register(_fn: () => void): void {}

export function wireCallbacks() {
  register(localArgFn);
  register(importedArgFn);
  const arr = [localArrFn, importedArrFn];
  const alias = localVarFn;
  const impAlias = importedVarFn;
  return { arr, alias, impAlias };
}

export function returnLocalFn() {
  return localRetFn;
}

export function returnImportedFn() {
  return importedRetFn;
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits USES or ACCESSES edges for argument, array, declarator, and return positions (cross-file and same-file)', () => {
    const usesEdges = edgesFrom(getRelationships(result, 'USES'), 'src/consumer.ts').filter(
      (e) => e.rel.reason === 'callable-value-reference',
    );
    const accessesEdges = edgesFrom(getRelationships(result, 'ACCESSES'), 'src/consumer.ts');
    const allValueEdges = [...usesEdges, ...accessesEdges];

    const wireAllTargets = new Set(
      allValueEdges.filter((e) => e.source === 'wireCallbacks').map((e) => e.target),
    );
    expect(wireAllTargets.has('localArgFn')).toBe(true);
    expect(wireAllTargets.has('importedArgFn')).toBe(true);
    expect(wireAllTargets.has('localArrFn')).toBe(true);
    expect(wireAllTargets.has('importedArrFn')).toBe(true);
    expect(wireAllTargets.has('localVarFn')).toBe(true);
    expect(wireAllTargets.has('importedVarFn')).toBe(true);

    const retLocal = allValueEdges.filter((e) => e.source === 'returnLocalFn').map((e) => e.target);
    expect(retLocal).toContain('localRetFn');

    const retImported = allValueEdges
      .filter((e) => e.source === 'returnImportedFn')
      .map((e) => e.target);
    expect(retImported).toContain('importedRetFn');

    const propDispatchCalls = edgesFrom(
      getRelationships(result, 'CALLS'),
      'src/consumer.ts',
    ).filter((c) => c.rel.reason === DISPATCH_REASON);
    expect(propDispatchCalls).toEqual([]);
  });
});

describe('inline object-literal callables emit object-literal-callable USES edges', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-obj-callable-uses-'));
    writeFixtureRepo(repoDir, {
      'src/context.ts': `
export function buildCtx() {
  const cx = {
    getManifest: () => 1,
    runStep: (x: number) => x + 1,
  };
  return cx;
}

export class DocumentView {
  private readonly treeGraph = {
    kindOf: (x: string) => x.length,
  };
}

export const PLACES = [
  {
    key: 'places',
    sub: [
      {
        key: 'where',
        to: () => '/moves',
        at: () => false,
      },
    ],
  },
];
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('emits USES (object-literal-callable) from function, class, and nested module-level object literals', () => {
    const usesEdges = edgesFrom(getRelationships(result, 'USES'), 'src/context.ts').filter(
      (e) => e.rel.reason === 'object-literal-callable',
    );
    const buildTargets = usesEdges.filter((e) => e.source === 'buildCtx').map((e) => e.target);
    expect(buildTargets).toContain('getManifest');
    expect(buildTargets).toContain('runStep');

    const classTargets = usesEdges.filter((e) => e.source === 'DocumentView').map((e) => e.target);
    expect(classTargets).toContain('kindOf');

    const fileTargets = usesEdges.filter((e) => e.source === 'context.ts').map((e) => e.target);
    expect(fileTargets).toContain('to');
    expect(fileTargets).toContain('at');

    const propDispatchCalls = edgesFrom(getRelationships(result, 'CALLS'), 'src/context.ts').filter(
      (c) => c.rel.reason === DISPATCH_REASON,
    );
    expect(propDispatchCalls).toEqual([]);
  });
});

describe('TSX JSX expression bare identifiers emit ACCESSES or USES edges', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-tsx-jsx-expr-uses-'));
    writeFixtureRepo(repoDir, {
      'src/handlers.ts': `
export function importedOnLoad(): void {}
`,
      'src/RoomPage.tsx': `
import { importedOnLoad } from './handlers.js';

function startCall(): void {}
const onPointerDown = (): void => {};

export function RoomPage() {
  return <button onClick={startCall} onPointerDown={onPointerDown} onLoad={importedOnLoad} />;
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links RoomPage to startCall, onPointerDown, and importedOnLoad via ACCESSES or USES without property-dispatch', () => {
    const jsxTargets = new Set([
      ...edgesFrom(getRelationships(result, 'ACCESSES'), 'src/RoomPage.tsx')
        .filter((e) => e.source === 'RoomPage')
        .map((e) => e.target),
      ...edgesFrom(getRelationships(result, 'USES'), 'src/RoomPage.tsx')
        .filter((e) => e.source === 'RoomPage')
        .map((e) => e.target),
    ]);
    expect(jsxTargets.has('startCall')).toBe(true);
    expect(jsxTargets.has('onPointerDown')).toBe(true);
    expect(jsxTargets.has('importedOnLoad')).toBe(true);

    const propDispatchCalls = edgesFrom(
      getRelationships(result, 'CALLS'),
      'src/RoomPage.tsx',
    ).filter((c) => c.rel.reason === DISPATCH_REASON);
    expect(propDispatchCalls).toEqual([]);
  });
});

describe('React.lazy dynamic import().then((m) => ({ default: m.Component })) resolution', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-tsx-react-lazy-'));
    writeFixtureRepo(repoDir, {
      'src/Workspace.tsx': `
export function Workspace() {
  return <div />;
}
`,
      'src/App.tsx': `
import { lazy } from 'react';
const Workspace = lazy(() => import('./Workspace').then((m) => ({ default: m.Workspace })));
export function App() {
  return <Workspace />;
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links App.tsx to Workspace.tsx via IMPORTS and to Workspace component via ACCESSES', () => {
    const imports = getRelationships(result, 'IMPORTS').filter(
      (e) => e.sourceFilePath === 'src/App.tsx' && e.targetFilePath === 'src/Workspace.tsx',
    );
    expect(imports.length).toBeGreaterThan(0);

    const accesses = edgesFrom(getRelationships(result, 'ACCESSES'), 'src/App.tsx').filter(
      (e) => e.target === 'Workspace' && e.rel.targetId.includes('src/Workspace.tsx'),
    );
    expect(accesses.length).toBeGreaterThan(0);
  });
});

describe('Component-local closures, ternary fn refs, and lazy helper dynamic imports emit ACCESSES edges', () => {
  let repoDir: string;
  let result: PipelineResult;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-tsx-local-closures-'));
    writeFixtureRepo(repoDir, {
      'src/ActivityPage.tsx': `
export function ActivityBody() {
  return <div />;
}
`,
      'src/loaders.ts': `
const later = (load: () => Promise<Record<string, unknown>>, name: string) => ({ load, name });
export const ActivityBody = later(() => import('./ActivityPage'), 'ActivityBody');
`,
      'src/CardPage.tsx': `
function Child({ close, press }: { close: () => void; press: () => void; label: string }) {
  return <button onClick={close} onPointerDown={press} />;
}
export function CardPage() {
  const label = 'plain-local';
  const close = () => {};
  const press = () => {};
  return <Child close={close} press={press as never} label={label} />;
}
export function useDismiss(): [boolean, () => void] {
  const dismiss = () => {};
  return [false, dismiss];
}
function fnA() {}
function fnB() {}
export function pickHandler(flag: boolean) {
  return flag ? fnA : fnB;
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {}, {});
  }, 120000);

  afterAll(() => {
    if (repoDir !== undefined) fs.rmSync(repoDir, { recursive: true, force: true });
  });

  it('links component-local closures (close, press, dismiss) via ACCESSES while ignoring plain local consts', () => {
    const accesses = edgesFrom(getRelationships(result, 'ACCESSES'), 'src/CardPage.tsx');
    expect(accesses.some((e) => e.source === 'CardPage' && e.target === 'close')).toBe(true);
    expect(accesses.some((e) => e.source === 'CardPage' && e.target === 'press')).toBe(true);
    expect(accesses.some((e) => e.source === 'useDismiss' && e.target === 'dismiss')).toBe(true);
    expect(accesses.some((e) => e.target === 'label')).toBe(false);
  });

  it('links ternary function branches (fnA, fnB) via ACCESSES', () => {
    const accesses = edgesFrom(getRelationships(result, 'ACCESSES'), 'src/CardPage.tsx');
    expect(accesses.some((e) => e.source === 'pickHandler' && e.target === 'fnA')).toBe(true);
    expect(accesses.some((e) => e.source === 'pickHandler' && e.target === 'fnB')).toBe(true);
  });

  it('links lazy(() => import(...), "ExportName") helper calls to target module and exported component', () => {
    const imports = getRelationships(result, 'IMPORTS').filter(
      (e) => e.sourceFilePath === 'src/loaders.ts' && e.targetFilePath === 'src/ActivityPage.tsx',
    );
    expect(imports.length).toBeGreaterThan(0);

    const accesses = edgesFrom(getRelationships(result, 'ACCESSES'), 'src/loaders.ts').filter(
      (e) => e.target === 'ActivityBody' && e.rel.targetId.includes('src/ActivityPage.tsx'),
    );
    expect(accesses.length).toBeGreaterThan(0);
  });
});
