/**
 * Authoritative Cloudflare Wrangler manifest loader (`wrangler.jsonc` / `wrangler.json`).
 *
 * Extracts `workflows` bindings (`binding -> class_name / script_name`) and
 * Worker script names (`name -> workerDir`) from both top-level configuration
 * and `env.<stage>` blocks so `.create()` / `.createBatch()` calls on `Workflow`
 * bindings resolve directly to their declared `WorkflowEntrypoint` class instead
 * of relying solely on structural TS type-annotation guesses.
 */

import fs from 'fs/promises';
import path from 'path';

import { isHardcodedIgnoredDirectoryAtPath } from '../../../../config/ignore-service.js';
import { parseJsonc } from './tsconfig.js';

export interface WranglerWorkflowBinding {
  readonly binding: string;
  readonly className: string;
  readonly scriptName?: string;
  readonly workerDir: string;
}

export interface WranglerWorkerScope {
  /** Repo-relative directory containing `wrangler.jsonc`/`wrangler.json` (`''` at root). */
  readonly dir: string;
  readonly workflowsByBinding: ReadonlyMap<string, readonly WranglerWorkflowBinding[]>;
}

export interface WranglerBindingsIndex {
  /** Deepest directory first, so the nearest `wrangler.jsonc` owns a file. */
  readonly scopes: readonly WranglerWorkerScope[];
  /** Worker script name (`name` / `env.<stage>.name`) -> repo-relative Worker dir. */
  readonly scriptDirByName: ReadonlyMap<string, string>;
}

const SCAN_MAX_DIRS = 20_000;
const SCAN_MAX_DEPTH = 24;
const nearestScopeByIndex = new WeakMap<WranglerBindingsIndex, Map<string, WranglerWorkerScope>>();

function addWorkflowEntry(
  rawEntry: unknown,
  workerDir: string,
  seenKeys: Set<string>,
  byBinding: Map<string, WranglerWorkflowBinding[]>,
): void {
  if (rawEntry === null || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) return;
  const entry = rawEntry as Record<string, unknown>;
  const binding = typeof entry.binding === 'string' ? entry.binding.trim() : '';
  const className = typeof entry.class_name === 'string' ? entry.class_name.trim() : '';
  if (binding.length === 0 || className.length === 0) return;
  const scriptName =
    typeof entry.script_name === 'string' && entry.script_name.trim().length > 0
      ? entry.script_name.trim()
      : undefined;
  const dedupKey = `${binding}\0${className}\0${scriptName ?? ''}`;
  if (seenKeys.has(dedupKey)) return;
  seenKeys.add(dedupKey);
  const bucket = byBinding.get(binding);
  const record: WranglerWorkflowBinding = {
    binding,
    className,
    ...(scriptName !== undefined ? { scriptName } : {}),
    workerDir,
  };
  if (bucket === undefined) byBinding.set(binding, [record]);
  else bucket.push(record);
}

/** Parse one `wrangler.jsonc` / `wrangler.json` payload for Worker names & workflow bindings. */
export function parseWranglerManifest(
  rawJsonc: string,
  workerDir: string,
): {
  readonly names: readonly string[];
  readonly workflowsByBinding: ReadonlyMap<string, readonly WranglerWorkflowBinding[]>;
} {
  let parsed: Record<string, unknown>;
  try {
    parsed = parseJsonc(rawJsonc);
  } catch {
    return { names: [], workflowsByBinding: new Map() };
  }
  const names = new Set<string>();
  const seenKeys = new Set<string>();
  const byBinding = new Map<string, WranglerWorkflowBinding[]>();

  const collectBlock = (block: unknown): void => {
    if (block === null || typeof block !== 'object' || Array.isArray(block)) return;
    const obj = block as Record<string, unknown>;
    if (typeof obj.name === 'string' && obj.name.trim().length > 0) {
      names.add(obj.name.trim());
    }
    if (Array.isArray(obj.workflows)) {
      for (const wf of obj.workflows) addWorkflowEntry(wf, workerDir, seenKeys, byBinding);
    }
  };

  collectBlock(parsed);
  if (parsed.env !== null && typeof parsed.env === 'object' && !Array.isArray(parsed.env)) {
    for (const envBlock of Object.values(parsed.env as Record<string, unknown>)) {
      collectBlock(envBlock);
    }
  }
  return { names: [...names], workflowsByBinding: byBinding };
}

function repoRelativeDir(repoRoot: string, absDir: string): string {
  const rel = path.relative(repoRoot, absDir).split(path.sep).join('/');
  return rel === '.' || rel === '' ? '' : rel;
}

async function findWranglerManifests(repoRoot: string): Promise<string[]> {
  const found: string[] = [];
  const queue: { dir: string; depth: number }[] = [{ dir: repoRoot, depth: 0 }];
  let head = 0;
  let dirsScanned = 0;
  while (head < queue.length && dirsScanned < SCAN_MAX_DIRS) {
    const { dir, depth } = queue[head++]!;
    dirsScanned++;
    let entries: import('fs').Dirent[];
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    let hasJsonc = false;
    let hasJson = false;
    for (const entry of entries) {
      if (entry.isDirectory()) {
        const childDir = path.join(dir, entry.name);
        if (isHardcodedIgnoredDirectoryAtPath(repoRoot, childDir)) continue;
        if (depth < SCAN_MAX_DEPTH) queue.push({ dir: childDir, depth: depth + 1 });
      } else if (entry.isFile()) {
        if (entry.name === 'wrangler.jsonc') hasJsonc = true;
        else if (entry.name === 'wrangler.json') hasJson = true;
      }
    }
    if (hasJsonc) found.push(path.join(dir, 'wrangler.jsonc'));
    else if (hasJson) found.push(path.join(dir, 'wrangler.json'));
  }
  return found;
}

/** Load every `wrangler.jsonc`/`wrangler.json` workflow binding & script directory in `repoRoot`. */
export async function loadWranglerBindings(
  repoRoot: string,
): Promise<WranglerBindingsIndex | null> {
  const files = await findWranglerManifests(repoRoot);
  if (files.length === 0) return null;

  const scopes: WranglerWorkerScope[] = [];
  const scriptDirByName = new Map<string, string>();
  for (const absPath of files) {
    let raw: string;
    try {
      raw = await fs.readFile(absPath, 'utf-8');
    } catch {
      continue;
    }
    const dir = repoRelativeDir(repoRoot, path.dirname(absPath));
    const manifest = parseWranglerManifest(raw, dir);
    for (const workerName of manifest.names) {
      if (!scriptDirByName.has(workerName)) scriptDirByName.set(workerName, dir);
    }
    if (manifest.workflowsByBinding.size > 0) {
      scopes.push({ dir, workflowsByBinding: manifest.workflowsByBinding });
    }
  }
  if (scopes.length === 0 && scriptDirByName.size === 0) return null;

  scopes.sort((a, b) => {
    const depthDiff =
      (b.dir === '' ? 0 : b.dir.split('/').length) - (a.dir === '' ? 0 : a.dir.split('/').length);
    return depthDiff !== 0 ? depthDiff : a.dir.localeCompare(b.dir);
  });
  return { scopes, scriptDirByName };
}

/** Nearest enclosing `wrangler.jsonc` Worker scope for `filePath`. */
export function wranglerScopeForFile(
  index: WranglerBindingsIndex | null | undefined,
  filePath: string,
): WranglerWorkerScope | null {
  if (index == null || index.scopes.length === 0) return null;
  if (index.scopes.length === 1) {
    const scope = index.scopes[0]!;
    return scope.dir === '' || filePath.startsWith(`${scope.dir}/`) ? scope : null;
  }
  let nearest = nearestScopeByIndex.get(index);
  if (nearest === undefined) {
    nearest = new Map();
    for (const scope of index.scopes) {
      if (!nearest.has(scope.dir)) nearest.set(scope.dir, scope);
    }
    nearestScopeByIndex.set(index, nearest);
  }
  let dir = path.posix.dirname(filePath);
  if (dir === '.') dir = '';
  for (;;) {
    const hit = nearest.get(dir);
    if (hit !== undefined) return hit;
    if (dir === '') return null;
    const slash = dir.lastIndexOf('/');
    dir = slash >= 0 ? dir.slice(0, slash) : '';
  }
}

/** Resolve all candidate workflow entries for `binding` in the Worker owning `filePath`. */
export function wranglerWorkflowsForFile(
  index: WranglerBindingsIndex | null | undefined,
  filePath: string,
  binding: string,
): readonly WranglerWorkflowBinding[] {
  const scope = wranglerScopeForFile(index, filePath);
  return scope?.workflowsByBinding.get(binding) ?? [];
}
