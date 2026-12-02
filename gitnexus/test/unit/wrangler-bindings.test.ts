import { describe, it, expect, afterEach } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  loadWranglerBindings,
  parseWranglerManifest,
  wranglerWorkflowsForFile,
} from '../../src/core/ingestion/languages/typescript/wrangler-bindings.js';

describe('wrangler-bindings', () => {
  const tempDirs: string[] = [];

  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3, retryDelay: 20 });
    }
  });

  it('parses JSONC comments, trailing commas, top-level workflows, and env blocks', () => {
    const parsed = parseWranglerManifest(
      `{
        // worker name comment
        "name": "af-next",
        "workflows": [
          { "name": "fs-sync-local", "binding": "FS_SYNC", "class_name": "FamilySearchSyncWorkflow" },
        ],
        "env": {
          "staging": {
            "name": "af-vault-staging",
            "workflows": [
              { "name": "import-staging", "binding": "IMPORT_FLOW", "class_name": "ImportWorkflow", "script_name": "af-derive-staging" },
            ],
          },
          "production": {
            "name": "af-vault",
            "workflows": [
              { "name": "import-prod", "binding": "IMPORT_FLOW", "class_name": "ImportWorkflow", "script_name": "af-derive" },
            ],
          },
        },
      }`,
      'af/vault',
    );
    expect(parsed.names).toEqual(['af-next', 'af-vault-staging', 'af-vault']);
    expect(parsed.workflowsByBinding.get('FS_SYNC')).toEqual([
      {
        binding: 'FS_SYNC',
        className: 'FamilySearchSyncWorkflow',
        workerDir: 'af/vault',
      },
    ]);
    expect(parsed.workflowsByBinding.get('IMPORT_FLOW')).toEqual([
      {
        binding: 'IMPORT_FLOW',
        className: 'ImportWorkflow',
        scriptName: 'af-derive-staging',
        workerDir: 'af/vault',
      },
      {
        binding: 'IMPORT_FLOW',
        className: 'ImportWorkflow',
        scriptName: 'af-derive',
        workerDir: 'af/vault',
      },
    ]);
  });

  it('loads manifests across worker directories and resolves nearest enclosing Worker scope', async () => {
    const repoDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gn-wrangler-'));
    tempDirs.push(repoDir);
    fs.mkdirSync(path.join(repoDir, 'af/vault'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'af/derive'), { recursive: true });
    fs.writeFileSync(
      path.join(repoDir, 'af/wrangler.jsonc'),
      JSON.stringify({
        name: 'af-front',
        workflows: [{ binding: 'FS_SYNC', class_name: 'FrontWorkflow' }],
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, 'af/vault/wrangler.jsonc'),
      JSON.stringify({
        env: {
          production: {
            name: 'af-vault',
            workflows: [
              { binding: 'FS_SYNC', class_name: 'VaultWorkflow', script_name: 'af-workflows' },
              { binding: 'IMPORT_FLOW', class_name: 'ImportWorkflow', script_name: 'af-derive' },
            ],
          },
        },
      }),
    );
    fs.writeFileSync(
      path.join(repoDir, 'af/derive/wrangler.jsonc'),
      JSON.stringify({ env: { production: { name: 'af-derive' } } }),
    );

    const index = await loadWranglerBindings(repoDir);
    expect(index).not.toBeNull();
    expect(index!.scriptDirByName.get('af-derive')).toBe('af/derive');
    expect(index!.scriptDirByName.get('af-front')).toBe('af');
    expect(wranglerWorkflowsForFile(index, 'af/src/worker.ts', 'FS_SYNC')[0]?.className).toBe(
      'FrontWorkflow',
    );
    expect(wranglerWorkflowsForFile(index, 'af/vault/entry.ts', 'FS_SYNC')[0]?.className).toBe(
      'VaultWorkflow',
    );
    expect(wranglerWorkflowsForFile(index, 'af/vault/entry.ts', 'IMPORT_FLOW')[0]?.scriptName).toBe(
      'af-derive',
    );
  });
});
