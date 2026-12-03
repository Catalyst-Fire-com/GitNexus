import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createKnowledgeGraph } from '../../src/core/graph/graph.js';
import {
  evaluatePolicyPredicate,
  parsePolicyTableSource,
  policyDispatchPhase,
} from '../../src/core/ingestion/pipeline-phases/policy-dispatch.js';
import type {
  PhaseResult,
  PipelineContext,
} from '../../src/core/ingestion/pipeline-phases/types.js';
import type { GraphNode, NodeLabel } from 'gitnexus-shared';

function addGraphNode(
  graph: ReturnType<typeof createKnowledgeGraph>,
  id: string,
  label: NodeLabel,
  name: string,
  filePath: string,
  startLine = 0,
  endLine = 0,
) {
  graph.addNode({
    id,
    label,
    properties: {
      name,
      filePath,
      startLine,
      endLine,
      isExported: true,
      content: '',
    },
  } satisfies GraphNode);
}

describe('policyDispatchPhase', () => {
  it('parses typed POLICY presets/overrides and evaluates boolean predicates accurately', () => {
    const policySrc = [
      'import type { Vault } from "../vault";',
      'export type VaultMethod = keyof Vault;',
      'const READ = { tree: "none", member: "allow" } as const;',
      'const OWNER = { tree: "load", member: "refused" } as const;',
      'const ADDS = { tree: "load", member: "adds" } as const;',
      'export const POLICY = {',
      '  person: READ,',
      '  kvGet: { ...READ, docReads: false },',
      '  familyIn: OWNER,',
      '  applyEditList: ADDS,',
      '  viaHop: { tree: "none", member: "refused", via: "internal" },',
      '  asChange: { tree: "none", member: "refused", via: "no-change" },',
      '} as const satisfies Record<VaultMethod, Policy>;',
      'export const isVaultMethod = (name: unknown): name is VaultMethod => typeof name === "string" && Object.hasOwn(POLICY, name);',
      'export const policyOf = (name: string) => (isVaultMethod(name) ? POLICY[name] : null);',
    ].join('\n');

    const parsed = parsePolicyTableSource(policySrc);
    expect(parsed).not.toBeNull();
    expect(parsed!.className).toBe('Vault');
    expect(parsed!.tableName).toBe('POLICY');
    expect(parsed!.guardName).toBe('isVaultMethod');
    expect(parsed!.lookupName).toBe('policyOf');
    expect(parsed!.rows.get('kvGet')).toEqual({ tree: 'none', member: 'allow', docReads: false });
    expect(parsed!.rows.get('viaHop')).toEqual({
      tree: 'none',
      member: 'refused',
      via: 'internal',
    });

    expect(evaluatePolicyPredicate('p', 'p.via !== "internal"', parsed!.rows.get('person')!)).toBe(
      true,
    );
    expect(evaluatePolicyPredicate('p', 'p.via !== "internal"', parsed!.rows.get('viaHop')!)).toBe(
      false,
    );
    expect(
      evaluatePolicyPredicate('p', 'p.via !== "internal"', parsed!.rows.get('asChange')!),
    ).toBe(true);
    expect(evaluatePolicyPredicate('p', 'p.via === undefined', parsed!.rows.get('asChange')!)).toBe(
      false,
    );
    expect(evaluatePolicyPredicate('p', 'p.via === undefined', parsed!.rows.get('person')!)).toBe(
      true,
    );
    expect(
      evaluatePolicyPredicate(
        'p',
        'p.member === "adds" || p.member === "allow"',
        parsed!.rows.get('applyEditList')!,
      ),
    ).toBe(true);
    expect(
      evaluatePolicyPredicate(
        'p',
        'p.member === "adds" || p.member === "allow"',
        parsed!.rows.get('familyIn')!,
      ),
    ).toBe(false);
  });

  it('emits policy-filtered CALLS edges from dispatchers and guarded proxies to Vault methods', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gitnexus-policy-dispatch-'));
    try {
      fs.mkdirSync(path.join(repoDir, 'src/vault-methods'), { recursive: true });
      fs.writeFileSync(
        path.join(repoDir, 'src/vault-methods/policy.ts'),
        [
          'import type { Vault } from "../vault";',
          'export type VaultMethod = keyof Vault;',
          'const READ = { tree: "none", member: "allow" } as const;',
          'const OWNER = { tree: "load", member: "refused" } as const;',
          'const ADDS = { tree: "load", member: "adds" } as const;',
          'export const POLICY = {',
          '  person: READ,',
          '  familyIn: OWNER,',
          '  applyEditList: ADDS,',
          '  viaHop: { tree: "none", member: "refused", via: "internal" },',
          '  asChange: { tree: "none", member: "refused", via: "no-change" },',
          '} as const satisfies Record<VaultMethod, Policy>;',
          'export const isVaultMethod = (name: unknown): name is VaultMethod => typeof name === "string" && Object.hasOwn(POLICY, name);',
          'export const policyOf = (name: string) => (isVaultMethod(name) ? POLICY[name] : null);',
        ].join('\n'),
        'utf8',
      );

      fs.writeFileSync(
        path.join(repoDir, 'src/vault-methods/dispatch.ts'),
        [
          'import { policyOf } from "./policy";',
          'function resolveVaultMethod(vault: unknown, method: string, may: (p: any) => boolean) {',
          '  const p = policyOf(method);',
          '  if (!p || !may(p)) return null;',
          '  return Reflect.get(vault as object, method);',
          '}',
          'export function viaHop(vault: unknown, method: string) {',
          '  return resolveVaultMethod(vault, method, (p) => p.via !== "internal");',
          '}',
          'export function asChange(vault: unknown, method: string) {',
          '  return resolveVaultMethod(vault, method, (p) => p.via === undefined);',
          '}',
          'export function asMember(vault: unknown, method: string) {',
          '  return resolveVaultMethod(vault, method, (p) => p.member === "adds" || p.member === "allow");',
          '}',
        ].join('\n'),
        'utf8',
      );

      fs.writeFileSync(
        path.join(repoDir, 'src/member-proxy.ts'),
        [
          'import { isVaultMethod } from "./vault-methods/policy";',
          'export function memberVault(stub: any) {',
          '  return new Proxy(stub, {',
          '    get: (_, k) => (!isVaultMethod(k) ? undefined : (...a: unknown[]) => stub.asMember(k, a)),',
          '  });',
          '}',
        ].join('\n'),
        'utf8',
      );

      const graph = createKnowledgeGraph();
      addGraphNode(graph, 'Class:src/vault.ts:Vault', 'Class', 'Vault', 'src/vault.ts', 0, 20);
      for (const m of ['person', 'familyIn', 'applyEditList', 'viaHop', 'asChange']) {
        const mId = `Method:src/vault.ts:${m}`;
        addGraphNode(graph, mId, 'Method', m, 'src/vault.ts', 1, 2);
        graph.addRelationship({
          id: `HAS_METHOD:${m}`,
          sourceId: 'Class:src/vault.ts:Vault',
          targetId: mId,
          type: 'HAS_METHOD',
          confidence: 1,
          reason: '',
        });
      }

      addGraphNode(
        graph,
        'Function:dispatch.ts:viaHop',
        'Function',
        'viaHop',
        'src/vault-methods/dispatch.ts',
        6,
        8,
      );
      addGraphNode(
        graph,
        'Function:dispatch.ts:fn1',
        'Function',
        'fn',
        'src/vault-methods/dispatch.ts',
        7,
        7,
      );
      addGraphNode(
        graph,
        'Function:dispatch.ts:asChange',
        'Function',
        'asChange',
        'src/vault-methods/dispatch.ts',
        9,
        11,
      );
      addGraphNode(
        graph,
        'Function:dispatch.ts:asMember',
        'Function',
        'asMember',
        'src/vault-methods/dispatch.ts',
        12,
        14,
      );
      addGraphNode(
        graph,
        'Function:member-proxy.ts:memberVault',
        'Function',
        'memberVault',
        'src/member-proxy.ts',
        1,
        5,
      );
      addGraphNode(
        graph,
        'Function:member-proxy.ts:get',
        'Function',
        'get',
        'src/member-proxy.ts',
        3,
        3,
      );

      const ctx: PipelineContext = {
        repoPath: repoDir,
        graph,
        onProgress: () => {},
        pipelineStart: 0,
      };
      const out = await policyDispatchPhase.execute(
        ctx,
        new Map<string, PhaseResult<unknown>>([
          [
            'parse',
            {
              phaseName: 'parse',
              durationMs: 0,
              output: {
                allPaths: [
                  'src/vault-methods/policy.ts',
                  'src/vault-methods/dispatch.ts',
                  'src/member-proxy.ts',
                ],
              },
            },
          ],
        ]),
      );

      expect(out.tablesFound).toBe(1);

      const targetsOf = (sourceId: string, reason: string) =>
        graph.relationships
          .filter((r) => r.sourceId === sourceId && r.reason === reason)
          .map((r) => r.targetId.split(':').pop())
          .sort();

      // viaHop excludes via: "internal" (viaHop)
      expect(targetsOf('Function:dispatch.ts:viaHop', 'policy-table-dispatch')).toEqual([
        'applyEditList',
        'asChange',
        'familyIn',
        'person',
      ]);
      // asChange requires via === undefined (excludes viaHop & asChange)
      expect(targetsOf('Function:dispatch.ts:asChange', 'policy-table-dispatch')).toEqual([
        'applyEditList',
        'familyIn',
        'person',
      ]);
      // asMember requires member allow/adds (excludes familyIn, viaHop, asChange)
      expect(targetsOf('Function:dispatch.ts:asMember', 'policy-table-dispatch')).toEqual([
        'applyEditList',
        'person',
      ]);
      // Proxy get connects to asMember + same allowed methods
      expect(targetsOf('Function:member-proxy.ts:get', 'policy-table-proxy')).toEqual(['asMember']);
      expect(targetsOf('Function:member-proxy.ts:get', 'policy-table-dispatch')).toEqual([
        'applyEditList',
        'person',
      ]);
    } finally {
      fs.rmSync(repoDir, { recursive: true, force: true });
    }
  });
});
