/**
 * Phase: tools
 *
 * Detects MCP/RPC tool definitions and creates Tool graph nodes.
 *
 * @deps    parse
 * @reads   allToolDefs (from parse), allPaths
 * @writes  graph (Tool nodes, HANDLES_TOOL edges)
 * @output  toolDefs array
 */

import type { PipelinePhase, PipelineContext, PhaseResult } from './types.js';
import { getPhaseOutput } from './types.js';
import type { ParseOutput } from './parse.js';
import { generateId } from '../../../lib/utils.js';
import { readFileContents } from '../filesystem-walker.js';
import { isDev } from '../utils/env.js';

import { logger } from '../../logger.js';
export interface ToolDef {
  name: string;
  filePath: string;
  description: string;
  handlerNodeId?: string;
  handlerName?: string;
  allowFileFallback?: false;
}

export interface ToolsOutput {
  toolDefs: ToolDef[];
}

function buildEnclosingCallableIndex(
  graph: PipelineContext['graph'],
): Map<string, Array<{ id: string; startLine: number; endLine: number }>> {
  const byFile = new Map<string, Array<{ id: string; startLine: number; endLine: number }>>();
  for (const node of graph.iterNodes()) {
    if (node.label !== 'Function' && node.label !== 'Method') continue;
    const filePath = node.properties.filePath;
    const startLine = node.properties.startLine;
    const endLine = node.properties.endLine;
    if (
      typeof filePath !== 'string' ||
      typeof startLine !== 'number' ||
      typeof endLine !== 'number'
    ) {
      continue;
    }
    let list = byFile.get(filePath);
    if (list === undefined) {
      list = [];
      byFile.set(filePath, list);
    }
    list.push({ id: node.id, startLine, endLine });
  }
  return byFile;
}

function findEnclosingCallable(
  byFile: Map<string, Array<{ id: string; startLine: number; endLine: number }>>,
  filePath: string,
  line: number,
): string | undefined {
  const entries = byFile.get(filePath);
  if (entries === undefined) return undefined;
  let bestId: string | undefined;
  let bestSpan = Infinity;
  for (const entry of entries) {
    if (entry.startLine <= line && line <= entry.endLine) {
      const span = entry.endLine - entry.startLine;
      if (span < bestSpan) {
        bestSpan = span;
        bestId = entry.id;
      }
    }
  }
  return bestId;
}

const TOOL_CALL_CHECK_RE = /\b(?:callTool|postTool|invokeTool|runTool)\s*(?:<[^>]*>)?\s*\(/;
const TOOL_CALL_PATTERN =
  /\b(?:callTool|postTool|invokeTool|runTool)\s*(?:<[^>]*>)?\s*\(\s*['"]([a-zA-Z0-9_.:-]+)['"]/g;
const TOOL_CALL_EXT_RE = /\.(?:ts|tsx|js|jsx|mts|mjs)$/;

function countLinesBefore(content: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) {
    if (content.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

function buildCallableByNameIndex(
  graph: PipelineContext['graph'],
): Map<string, Array<{ id: string; filePath: string }>> {
  const byName = new Map<string, Array<{ id: string; filePath: string }>>();
  for (const node of graph.iterNodes()) {
    if (node.label !== 'Function' && node.label !== 'Method') continue;
    const name = node.properties.name;
    const filePath = node.properties.filePath;
    if (typeof name !== 'string' || typeof filePath !== 'string') continue;
    let list = byName.get(name);
    if (list === undefined) {
      list = [];
      byName.set(name, list);
    }
    list.push({ id: node.id, filePath });
  }
  return byName;
}

function resolveHandlerByName(
  byName: Map<string, Array<{ id: string; filePath: string }>>,
  handlerName: string,
  fromFilePath: string,
): string | undefined {
  const candidates = byName.get(handlerName);
  if (candidates === undefined || candidates.length === 0) return undefined;
  const sameFile = candidates.filter((c) => c.filePath === fromFilePath);
  if (sameFile.length === 1) return sameFile[0]!.id;
  const dir = fromFilePath.includes('/')
    ? fromFilePath.slice(0, fromFilePath.lastIndexOf('/') + 1)
    : '';
  if (dir.length > 0) {
    const sameDir = candidates.filter((c) => c.filePath.startsWith(dir));
    if (sameDir.length === 1) return sameDir[0]!.id;
  }
  return candidates.length === 1 ? candidates[0]!.id : undefined;
}

export const toolsPhase: PipelinePhase<ToolsOutput> = {
  name: 'tools',
  deps: ['parse'],

  async execute(
    ctx: PipelineContext,
    deps: ReadonlyMap<string, PhaseResult<unknown>>,
  ): Promise<ToolsOutput> {
    const { allToolDefs, allPaths } = getPhaseOutput<ParseOutput>(deps, 'parse');

    const callablesByName = allToolDefs.some((td) => td.handlerName !== undefined)
      ? buildCallableByNameIndex(ctx.graph)
      : undefined;

    const toolDefs: ToolDef[] = [];
    const seenToolNames = new Set<string>();

    for (const td of allToolDefs) {
      if (seenToolNames.has(td.toolName)) continue;
      seenToolNames.add(td.toolName);
      const namedHandlerId =
        td.handlerName !== undefined && callablesByName !== undefined
          ? resolveHandlerByName(callablesByName, td.handlerName, td.filePath)
          : undefined;
      const fallbackHandlerId =
        td.handlerNodeId && ctx.graph.getNode(td.handlerNodeId) ? td.handlerNodeId : undefined;
      const handlerNodeId = namedHandlerId ?? fallbackHandlerId;
      toolDefs.push({
        name: td.toolName,
        filePath: td.filePath,
        description: td.description,
        ...(handlerNodeId !== undefined ? { handlerNodeId } : {}),
        ...(td.handlerName !== undefined ? { handlerName: td.handlerName } : {}),
        ...(td.allowFileFallback === false ? { allowFileFallback: false as const } : {}),
      });
    }

    // TS tool definition arrays — require inputSchema nearby
    const toolCandidatePaths = allPaths.filter(
      (p) =>
        (p.endsWith('.ts') || p.endsWith('.js')) &&
        p.toLowerCase().includes('tool') &&
        !p.includes('node_modules') &&
        !p.includes('test') &&
        !p.includes('__'),
    );
    if (toolCandidatePaths.length > 0) {
      const toolContents = await readFileContents(ctx.repoPath, toolCandidatePaths);
      for (const [filePath, content] of toolContents) {
        if (!content.includes('inputSchema')) continue;
        const toolPattern =
          /name:\s*['"](\w+)['"]\s*,\s*\n?\s*description:\s*[`'"]([\s\S]*?)[`'"]/g;
        let match;
        while ((match = toolPattern.exec(content)) !== null) {
          const name = match[1];
          if (seenToolNames.has(name)) continue;
          seenToolNames.add(name);
          toolDefs.push({
            name,
            filePath,
            description: match[2].slice(0, 200).replace(/\n/g, ' ').trim(),
          });
        }
      }
    }

    // Create Tool nodes and HANDLES_TOOL edges
    if (toolDefs.length > 0) {
      for (const td of toolDefs) {
        const toolNodeId = generateId('Tool', td.name);
        ctx.graph.addNode({
          id: toolNodeId,
          label: 'Tool',
          properties: { name: td.name, filePath: td.filePath, description: td.description },
        });

        const handlerId = td.handlerNodeId ?? generateId('File', td.filePath);
        ctx.graph.addRelationship({
          id: generateId('HANDLES_TOOL', `${handlerId}->${toolNodeId}`),
          sourceId: handlerId,
          targetId: toolNodeId,
          type: 'HANDLES_TOOL',
          confidence: 1.0,
          reason: 'tool-definition',
        });
      }

      // Emit UI/client -> Tool FETCHES edges for typed tool calls like callTool("person", ...).
      const toolNodeIdByName = new Map(
        toolDefs.map((td) => [td.name, generateId('Tool', td.name)]),
      );
      const callerCandidatePaths = allPaths.filter(
        (p) =>
          TOOL_CALL_EXT_RE.test(p) &&
          !p.includes('node_modules') &&
          !p.includes('/test/') &&
          !p.includes('/tests/') &&
          !p.includes('.test.') &&
          !p.includes('.spec.') &&
          !p.includes('__'),
      );
      if (callerCandidatePaths.length > 0) {
        const enclosingIndex = buildEnclosingCallableIndex(ctx.graph);
        const callerContents = await readFileContents(ctx.repoPath, callerCandidatePaths);
        const seenUiToolEdges = new Set<string>();
        for (const [filePath, content] of callerContents) {
          if (!TOOL_CALL_CHECK_RE.test(content)) continue;
          TOOL_CALL_PATTERN.lastIndex = 0;
          let match: RegExpExecArray | null;
          while ((match = TOOL_CALL_PATTERN.exec(content)) !== null) {
            const toolName = match[1];
            const toolNodeId = toolNodeIdByName.get(toolName);
            if (toolNodeId === undefined) continue;
            const line = countLinesBefore(content, match.index);
            const callerId =
              findEnclosingCallable(enclosingIndex, filePath, line) ?? generateId('File', filePath);
            if (!ctx.graph.getNode(callerId)) continue;
            const edgeKey = `${callerId}->${toolNodeId}`;
            if (seenUiToolEdges.has(edgeKey)) continue;
            seenUiToolEdges.add(edgeKey);
            ctx.graph.addRelationship({
              id: generateId('FETCHES', edgeKey),
              sourceId: callerId,
              targetId: toolNodeId,
              type: 'FETCHES',
              confidence: 0.95,
              reason: 'tool-call',
            });
          }
        }
      }

      if (isDev) {
        logger.info(`🔧 Tool registry: ${toolDefs.length} tools detected`);
      }
    }

    return { toolDefs };
  },
};
