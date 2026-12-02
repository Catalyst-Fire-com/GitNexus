/**
 * Integration tests for TypeScript Durable Object RPC (`stub.*`),
 * `.call(this, ...)` / `.apply(this, ...)` shims, and barrel namespace calls.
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
} from './helpers.js';

describe('TypeScript DO stub RPC, .call(this) shims, and barrel namespaces', () => {
  let result: PipelineResult;
  let repoDir: string | undefined;

  beforeAll(async () => {
    repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-ts-do-call-'));
    writeFixtureRepo(repoDir, {
      'package.json': '{ "name": "do-rpc-test", "private": true }\n',
      'wrangler.jsonc': `{
        // Root worker workflow bindings (config-authoritative)
        "name": "do-rpc-front",
        "workflows": [
          { "name": "fs-sync", "binding": "FS_SYNC", "class_name": "FamilySearchSyncWorkflow" }
        ]
      }\n`,
      'vault/wrangler.jsonc': `{
        "env": {
          "production": {
            "name": "do-rpc-vault",
            "workflows": [
              { "name": "import-flow", "binding": "IMPORT_FLOW", "class_name": "ImportWorkflow", "script_name": "do-rpc-derive" }
            ]
          }
        }
      }\n`,
      'derive/wrangler.jsonc': `{ "env": { "production": { "name": "do-rpc-derive" } } }\n`,
      'derive/import-flow.ts': `class WorkflowEntrypoint<E = unknown, P = unknown> {}
export class OtherImportHelper {
  async run(x: unknown) { return x; }
}
export class ImportWorkflow extends WorkflowEntrypoint {
  async run(event: unknown) { return event; }
}
`,
      'vault/runner.ts': `import type { Env } from "../src/env";
export function vaultRun(env: Env) {
  return env.IMPORT_FLOW.create({ id: "imp-1", params: {} });
}
`,
      'tsconfig.json':
        '{ "compilerOptions": { "target": "ES2022", "module": "ESNext", "moduleResolution": "Bundler" } }\n',
      'src/env.ts': `import type { Vault } from "./vault";
export interface Env {
  VAULT: DurableObjectNamespace<Vault>;
  CHAT: DurableObjectNamespace<import("./chat").ChatAgent>;
  LEDGER: DurableObjectNamespace<import("./ledger").SyncLedger>;
  FS_SYNC: Workflow<import("./fs-sync").SyncParams>;
  OPT_FLOW?: Workflow<import("./fs-sync").SyncParams | { extra: true }>;
  IMPORT_FLOW: Workflow<unknown>;
}
`,
      'src/fs-sync.ts': `class WorkflowEntrypoint<E = unknown, P = unknown> {}
export type SyncParams = { id: string };
export class DecoyRunner {
  async run(event: unknown) {
    return event;
  }
}
export class FamilySearchSyncWorkflow extends WorkflowEntrypoint {
  async run(event: unknown, step: unknown) {
    return event;
  }
}
`,
      'src/chat.ts': `export class ChatAgent {
  roomPost(msg: string) { return msg; }
}
`,
      'src/ledger.ts': `export class SyncLedger {
  forget(keys: string[]) { return keys.length; }
}
`,
      'src/ledger-binding.ts': `import type { Env } from "./env";
export type LedgerStub = ReturnType<Env["LEDGER"]["get"]>;
export function ledgerOf(env: { LEDGER?: Env["LEDGER"] }, id: string): LedgerStub | null {
  const ns = env.LEDGER;
  return ns ? ns.get(id) : null;
}
`,
      'src/vault-methods.ts': `import type { Vault } from "./vault";
export function stopPull(this: Vault, why: string) { return why; }
export async function asyncSync(this: Vault, count: number): Promise<number> { return count; }
`,
      'src/tree-impl.ts': `import type { Vault } from "./vault";
export type TreeHost = { home(): string };
export type IntersectHost = Pick<Vault, "emailFacts"> & { extra?: number };
export function runIntersectHost(this: IntersectHost) { return this.emailFacts(); }
export function runInlineThisPick(this: Pick<Vault, "returnFacts">) { return this.returnFacts(); }
export function checkLine(this: TreeHost, line: string) { return this.home() + line; }
export async function checkLineAsync(this: TreeHost, line: string): Promise<string> { return line; }
`,
      'src/tree-named.ts': `import type { TreeHost } from "./tree-impl";
export function namedCheck(this: TreeHost) { return this.home(); }
`,
      'src/tree-answers.ts': `export * from "./tree-impl";
export { namedCheck } from "./tree-named";
`,
      'src/vault.ts': `import * as vm from "./vault-methods";
import * as ta from "./tree-answers";
import type { TreeHost } from "./tree-impl";
import type { Env } from "./env";

function localHelper(this: Vault, flag: boolean) { return flag; }
function appliedHelper(this: Vault, a: number, b: number) { return a + b; }

export class Vault {
  env!: Env;
  get asTreeHost() { return this as unknown as TreeHost; }
  home() { return "home"; }
  datesAfterChecks() { return { ok: true }; }
  returnFacts() { return { ok: true }; }
  emailFacts() { return { ok: true }; }
  findingSetAside(arg: string) { return arg; }
  explore() { return "explored"; }
  noteSubscriber(id: number) { return id; }
  stopPull(why: string) { return vm.stopPull.call(this, why); }
  async runShim() {
    localHelper.call(this, true);
    appliedHelper.apply(this, [1, 2]);
    await vm.asyncSync.call<Vault, [number], Promise<number>>(this, 3);
    ta.checkLine.call(this.asTreeHost, "L1");
    await ta.checkLineAsync.call<TreeHost, [string], Promise<string>>(this.asTreeHost, "L2");
    ta.namedCheck.call(this.asTreeHost);
  }
}
`,
      'src/family-view.ts': `import type { Env } from "./env";
export function vaultOf<T = ReturnType<Env["VAULT"]["get"]>>(env: Pick<Env, "VAULT">, id: string): T {
  return env.VAULT.get(id) as T;
}
export const ownerVault = (env: Env, id: string) => env.VAULT.get(id);
`,
      'src/context.ts': `import type { Vault } from "./vault";
export interface ToolContext {
  stub: DurableObjectStub<Vault>;
}
export function exploreTool(stub: Pick<DurableObjectStub<Vault>, "explore">) {
  return stub.explore();
}
export function lookupTool(stub: ToolContext["stub"]) {
  return stub.datesAfterChecks();
}
export interface ToolWrapper {
  stub: ToolContext["stub"];
}
export function lookupFieldHop(cx: ToolWrapper) {
  return cx.stub.datesAfterChecks();
}
export type TypeAliasToolContext = {
  stub: DurableObjectStub<Vault>;
};
export type TreeToolsCtx = {
  stub: TypeAliasToolContext["stub"];
};
export function editPersonHandler(cx: TreeToolsCtx) {
  return cx.stub.datesAfterChecks();
}
export function inlineObjectDestructure(a: { vault: DurableObjectStub<Vault> | null }) {
  const { vault } = a;
  return vault?.returnFacts();
}
export function inlineParamDestructure({ vault }: { vault: DurableObjectStub<Vault> }) {
  return vault.emailFacts();
}
export function castReceiver(raw: unknown) {
  return (raw as unknown as Vault).explore();
}
export function castStubReceiver(raw: unknown) {
  return (raw as DurableObjectStub<Vault>).findingSetAside("cast");
}
`,
      'src/mcp.ts': `import type { Env } from "./env";
export function createMcp(env: Env, id: string) {
  const fresh = () => env.VAULT.get(id) as ReturnType<typeof env.VAULT.get>;
  let live = fresh();
  const stub = new Proxy({} as typeof live, {});
  return stub.noteSubscriber(42);
}
`,
      'src/mcp-download.ts': `export async function handleDownload(token: string) {
  return token;
}
`,
      'src/mcp-barrel.ts': `export { handleDownload } from "./mcp-download";
`,
      'src/mcp-lazy.ts': `let loaded: Promise<typeof import("./mcp-barrel")> | undefined;
export const mcp = (): Promise<typeof import("./mcp-barrel")> => (loaded ??= import("./mcp-barrel"));
`,
      'src/gen-dyn.ts': `export function clearUserTree() {
  return 1;
}
export async function publishUserTree(this: unknown, x: number) {
  return x;
}
`,
      'src/tools/explore-person.ts': `export const handleExplorePerson = async (x: number) => x;
`,
      'src/tools/explore.ts': `import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { handleExplorePerson } from "./explore-person";
import { connectTool } from "./connect-tool";
export function registerTools(raw: Map<string, unknown>, server: McpServer) {
  raw.set("person", { schema: {}, run: (a: number) => handleExplorePerson(a) });
  server.registerTool("connect", { description: "Connect" }, connectTool);
}
`,
      'src/tools/connect-tool.ts': `export async function connectTool() {
  return { ok: true };
}
`,
      'src/worker.ts': `import type { Env } from "./env";
import { vaultOf, ownerVault } from "./family-view";
import { ledgerOf } from "./ledger-binding";
import { mcp } from "./mcp-lazy";

const userVault = (env: Env, id: string) => env.VAULT.get(id);

export class Workflow {
  env!: Env;
  async step(doId: string) {
    await this.env.VAULT.get(doId).datesAfterChecks();
    await this.env.CHAT.get(doId).roomPost("hi");
    const l = ledgerOf(this.env, doId);
    await l?.forget(["k"]);
    await this.env.OPT_FLOW?.create({ id: "2", params: { id: "2" } });
  }
  async sweepLocal() {
    const sweep = this.env.OPT_FLOW;
    await sweep!.create({ id: "3", params: { id: "3" } });
  }
}

export function handleWorker(env: Env, id: string) {
  const direct = env.VAULT.get(id);
  direct.stopPull("done");
  userVault(env, id).returnFacts();
  const ov = ownerVault(env, id);
  ov.emailFacts();
  vaultOf(env, id).findingSetAside("rule1");
  return env.FS_SYNC.create({ id: "1", params: { id: "1" } });
}

export function workflowHost(env: Pick<Env, "VAULT"> & { OTHER?: string }, id: string) {
  return env.VAULT.get(id).explore();
}

export async function routeDynamic() {
  await (await mcp()).handleDownload("tok");
  await (await import("./gen-dyn")).clearUserTree();
  const g = await import("./gen-dyn");
  g.clearUserTree();
  await g.publishUserTree.call(null, 1);
}
`,
      'app/api/room/seen/route.ts': `export async function POST() { return new Response("ok"); }\n`,
      'app/api/site/fail/route.ts': `export async function POST() { return new Response("ok"); }\n`,
      'app/api/page/live/route.ts': `export async function GET() { return new Response("ok"); }\n`,
      'src/site-client.ts': `declare const ORIGIN: string;
declare const location: { protocol: string; host: string };
export function sendTelemetry(room: string, body: string) {
  navigator.sendBeacon("/api/room/seen", JSON.stringify({ room }));
  navigator.sendBeacon?.(\`\${ORIGIN}/api/site/fail\`, body);
  return new WebSocket(\`\${location.protocol === "https:" ? "wss" : "ws"}://\${location.host}/api/page/live\`);
}
`,
    });
    result = await runPipelineFromRepo(repoDir, () => {});
  }, 120_000);

  afterAll(() => {
    if (repoDir !== undefined) {
      fs.rmSync(repoDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    }
  });

  const hasCall = (source: string, target: string, targetFileSubstr?: string) =>
    getRelationships(result, 'CALLS').some(
      (e) =>
        e.source === source &&
        e.target === target &&
        (targetFileSubstr === undefined || e.targetFilePath.includes(targetFileSubstr)),
    );

  const hasFetch = (sourceFileSubstr: string, routeTarget: string) =>
    getRelationships(result, 'FETCHES').some(
      (e) => e.sourceFilePath.includes(sourceFileSubstr) && e.target === routeTarget,
    );

  it('resolves .call(this), .apply(this), await .call<...>(this), and barrel namespace .call(this.asTreeHost)', () => {
    expect(hasCall('stopPull', 'stopPull', 'vault-methods.ts')).toBe(true);
    expect(hasCall('runShim', 'localHelper', 'vault.ts')).toBe(true);
    expect(hasCall('runShim', 'appliedHelper', 'vault.ts')).toBe(true);
    expect(hasCall('runShim', 'asyncSync', 'vault-methods.ts')).toBe(true);
    expect(hasCall('runShim', 'checkLine', 'tree-impl.ts')).toBe(true);
    expect(hasCall('runShim', 'checkLineAsync', 'tree-impl.ts')).toBe(true);
    expect(hasCall('runShim', 'namedCheck', 'tree-named.ts')).toBe(true);
  });

  it('resolves direct DO stub RPC calls (env.VAULT.get, this.env.VAULT.get, inline import() ChatAgent, LedgerStub)', () => {
    expect(hasCall('handleWorker', 'stopPull', 'vault.ts')).toBe(true);
    expect(hasCall('step', 'datesAfterChecks', 'vault.ts')).toBe(true);
    expect(hasCall('step', 'roomPost', 'chat.ts')).toBe(true);
    expect(hasCall('step', 'forget', 'ledger.ts')).toBe(true);
  });

  it('resolves helper-returned DO stubs (userVault, cross-file ownerVault, generic-default vaultOf)', () => {
    expect(hasCall('handleWorker', 'returnFacts', 'vault.ts')).toBe(true);
    expect(hasCall('handleWorker', 'emailFacts', 'vault.ts')).toBe(true);
    expect(hasCall('handleWorker', 'findingSetAside', 'vault.ts')).toBe(true);
  });

  it('resolves DurableObjectStub<T>, Pick<DurableObjectStub<T>, ...>, ToolContext["stub"], and new Proxy({} as typeof live)', () => {
    expect(hasCall('exploreTool', 'explore', 'vault.ts')).toBe(true);
    expect(hasCall('lookupTool', 'datesAfterChecks', 'vault.ts')).toBe(true);
    expect(hasCall('lookupFieldHop', 'datesAfterChecks', 'vault.ts')).toBe(true);
    expect(hasCall('editPersonHandler', 'datesAfterChecks', 'vault.ts')).toBe(true);
    expect(hasCall('inlineObjectDestructure', 'returnFacts', 'vault.ts')).toBe(true);
    expect(hasCall('inlineParamDestructure', 'emailFacts', 'vault.ts')).toBe(true);
    expect(hasCall('castReceiver', 'explore', 'vault.ts')).toBe(true);
    expect(hasCall('castStubReceiver', 'findingSetAside', 'vault.ts')).toBe(true);
    expect(hasCall('createMcp', 'noteSubscriber', 'vault.ts')).toBe(true);
  });

  it('resolves intersection host types, inline this: Pick<T, ...>, and intersection parameter annotations', () => {
    expect(hasCall('runIntersectHost', 'emailFacts', 'vault.ts')).toBe(true);
    expect(hasCall('runInlineThisPick', 'returnFacts', 'vault.ts')).toBe(true);
    expect(hasCall('workflowHost', 'explore', 'vault.ts')).toBe(true);
  });

  it('resolves Cloudflare Workflow .create() -> WorkflowEntrypoint.run() from wrangler.jsonc (config) and type-inference fallback', () => {
    expect(hasCall('handleWorker', 'run', 'fs-sync.ts')).toBe(true);
    expect(hasCall('vaultRun', 'run', 'import-flow.ts')).toBe(true);
    expect(hasCall('step', 'run', 'fs-sync.ts')).toBe(true);
    expect(hasCall('sweepLocal', 'run', 'fs-sync.ts')).toBe(true);

    const calls = getRelationships(result, 'CALLS');
    const configEdge = calls.find(
      (c) =>
        c.source === 'handleWorker' &&
        c.target === 'run' &&
        c.targetFilePath.includes('fs-sync.ts'),
    );
    expect(configEdge?.rel.reason).toBe('workflow-dispatch');
    expect(configEdge?.rel.confidence).toBe(0.95);

    const scriptConfigEdge = calls.find(
      (c) =>
        c.source === 'vaultRun' &&
        c.target === 'run' &&
        c.targetFilePath.includes('import-flow.ts'),
    );
    expect(scriptConfigEdge?.rel.reason).toBe('workflow-dispatch');
    expect(scriptConfigEdge?.rel.confidence).toBe(0.95);

    const inferredEdge = calls.find((c) => c.source === 'sweepLocal' && c.target === 'run');
    expect(inferredEdge?.rel.reason).toBe('workflow-dispatch-type-inferred');
    expect(inferredEdge?.rel.confidence).toBe(0.85);
  });

  it('resolves dynamic import() namespaces, lazy Promise<typeof import()> loaders, and .call() on dynamic imports', () => {
    expect(hasCall('routeDynamic', 'handleDownload', 'mcp-download.ts')).toBe(true);
    expect(hasCall('routeDynamic', 'clearUserTree', 'gen-dyn.ts')).toBe(true);
    expect(hasCall('routeDynamic', 'publishUserTree', 'gen-dyn.ts')).toBe(true);
  });

  it('links raw.set("<tool>", { schema, run }) and registerTool(..., importedHandler) to handlers via HANDLES_TOOL', () => {
    const handlesTool = getRelationships(result, 'HANDLES_TOOL');
    expect(
      handlesTool.some(
        (e) =>
          e.source === 'handleExplorePerson' &&
          e.sourceFilePath.includes('explore-person.ts') &&
          e.target === 'person',
      ),
    ).toBe(true);
    expect(
      handlesTool.some(
        (e) =>
          e.source === 'connectTool' &&
          e.sourceFilePath.includes('connect-tool.ts') &&
          e.target === 'connect',
      ),
    ).toBe(true);
  });

  it('extracts navigator.sendBeacon (including optional chaining) and WebSocket route fetches', () => {
    expect(hasFetch('site-client.ts', '/api/room/seen')).toBe(true);
    expect(hasFetch('site-client.ts', '/api/site/fail')).toBe(true);
    expect(hasFetch('site-client.ts', '/api/page/live')).toBe(true);
  });
});
