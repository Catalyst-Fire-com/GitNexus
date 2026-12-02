import { describe, it, expect } from 'vitest';
import {
  extractJsonResponseHelpers,
  extractResponseShapes,
} from '../../src/core/ingestion/route-extractors/response-shapes.js';
import { extractConsumerAccessedKeys } from '../../src/core/ingestion/call-processor.js';
import {
  extractDelegatedCalleeNames,
  mergeResponseShapes,
} from '../../src/core/ingestion/pipeline-phases/routes.js';

describe('extractResponseShapes', () => {
  it('extracts unquoted keys from .json() call', () => {
    const content = `return NextResponse.json({ data: [], pagination: {} });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('data');
    expect(result.responseKeys).toContain('pagination');
  });

  it('extracts single-quoted property keys from .json() call', () => {
    const content = `return NextResponse.json({ 'courses': coursesData, 'articles': articlesData });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('courses');
    expect(result.responseKeys).toContain('articles');
    // Must not contain quotes
    for (const key of result.responseKeys!) {
      expect(key).not.toMatch(/['"]/);
    }
  });

  it('extracts double-quoted property keys from .json() call', () => {
    const content = `return NextResponse.json({ "items": data, "count": total });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('items');
    expect(result.responseKeys).toContain('count');
  });

  it('extracts backtick-quoted property keys from .json() call', () => {
    const content = 'return NextResponse.json({ `users`: data, `total`: count });';
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toContain('users');
    expect(result.responseKeys).toContain('total');
  });

  it('classifies error keys by status code', () => {
    const content = `
      return NextResponse.json({ error: 'Not found' }, { status: 404 });
    `;
    const result = extractResponseShapes(content);
    expect(result.errorKeys).toContain('error');
    expect(result.responseKeys).toBeUndefined();
  });

  it('separates success and error keys from same handler', () => {
    const content = `
      if (bad) return NextResponse.json({ error: 'fail', details: 'x' }, { status: 400 });
      return NextResponse.json({ data: items, total: count });
    `;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual(expect.arrayContaining(['data', 'total']));
    expect(result.errorKeys).toEqual(expect.arrayContaining(['error', 'details']));
  });

  it('does not emit value literals, constants, or keywords as shorthand keys', () => {
    const content = `
      return Response.json({
        ok: false,
        active: true,
        version_id: null,
        list: undefined,
        num: NaN,
        inf: Infinity,
        ttl_s: READ_KEY_TTL_S,
        sub: me.subscriberId,
        computed: fn(a, b),
        items: [firstItem, secondItem],
        label: cond ? leftVal : rightVal,
        ...spreadCall(env),
        chat,
      });
    `;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual([
      'ok',
      'active',
      'version_id',
      'list',
      'num',
      'inf',
      'ttl_s',
      'sub',
      'computed',
      'items',
      'label',
      'chat',
    ]);
  });

  it('ignores ResponseInit second-argument object when first arg is not an object literal', () => {
    const content = `return Response.json(payload, { status: 200, headers: { 'Cache-Control': 'no-store' } });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toBeUndefined();
    expect(result.errorKeys).toBeUndefined();
  });

  it('extracts keys from ternary Response.json branches without leaking ResponseInit', () => {
    const content = `return Response.json(me ? { signed_in: true, status: "free" } : { signed_in: false }, { headers: { 'Cache-Control': 'no-store' } });`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual(['signed_in', 'status']);
    expect(result.errorKeys).toBeUndefined();
  });

  it('extracts response and error keys from new Response(JSON.stringify(...))', () => {
    const content = `
      if (!ok) return new Response(JSON.stringify({ ok: false, why: 'bad' }), { status: 400 });
      return new Response(JSON.stringify({ ok: true, id }), { status: 200 });
    `;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual(['ok', 'id']);
    expect(result.errorKeys).toEqual(['ok', 'why']);
  });

  it('extracts shorthand key without trailing whitespace before closing brace', () => {
    const content = `return Response.json({ok});`;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual(['ok']);
  });

  it('extracts keys from conditional object spreads without leaking nested or call-arg keys', () => {
    const content = `
      return Response.json({
        ...cameFor(touch),
        ...fn({ notTopLevel: true }),
        subscriber: !meets,
        paying: row.status === 'paying',
        offer,
        ...(subscription_ask ? { subscription_ask } : {}),
        ...(explored ? { explored } : {}),
        ...(until ? { free_until: new Date(until).toISOString() } : {}),
        ...(asks && approveUrl ? { asks: { ...asks, approve_url: approveUrl } } : {}),
        ...(approvalState ? { approval_state: approvalState } : {}),
        ...(items.some((x) => { return x.ok; }) ? { has_ok: true } : {}),
      });
    `;
    const result = extractResponseShapes(content);
    expect(result.responseKeys).toEqual([
      'subscriber',
      'paying',
      'offer',
      'subscription_ask',
      'explored',
      'free_until',
      'asks',
      'approval_state',
      'has_ok',
    ]);
  });

  it('extracts shapes and status codes from same-file JSON response helpers', () => {
    const fileContent = `
      const jsonNoStore = (body: unknown, status = 200) =>
        Response.json(body, { status, headers: { 'Cache-Control': 'no-store' } });
      if (!ok) {
        return jsonNoStore({ ok: false, unavailable: true, why: 'busy' }, 503);
      }
      return Response.json({ subscriber: true });
    `;
    const helpers = extractJsonResponseHelpers(fileContent);
    const result = extractResponseShapes(fileContent, helpers);
    expect(result.responseKeys).toEqual(['subscriber']);
    expect(result.errorKeys).toEqual(['ok', 'unavailable', 'why']);
  });
});

describe('extractConsumerAccessedKeys', () => {
  it('extracts destructured keys from .json()', () => {
    const content = `const { data, pagination } = await res.json();`;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('data');
    expect(keys).toContain('pagination');
  });

  it('extracts property access on response variables', () => {
    const content = `
      const data = await fetch('/api/test').then(r => r.json());
      console.log(data.items);
      console.log(data.total);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('items');
    expect(keys).toContain('total');
  });

  it('filters out common response methods', () => {
    const content = `
      const items = data.map(x => x.name);
      data.forEach(item => process(item));
      const len = data.length;
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).not.toContain('map');
    expect(keys).not.toContain('forEach');
    expect(keys).not.toContain('length');
  });

  it('filters out DOM manipulation methods', () => {
    const content = `
      const { url } = await response.json();
      const link = document.createElement('a');
      link.href = url;
      document.body.appendChild(link);
      link.click();
      document.body.removeChild(link);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).not.toContain('appendChild');
    expect(keys).not.toContain('removeChild');
    expect(keys).not.toContain('createElement');
    expect(keys).not.toContain('click');
  });

  it('still captures real response keys alongside DOM code', () => {
    const content = `
      const data = await res.json();
      const url = data.downloadUrl;
      const link = document.createElement('a');
      document.body.appendChild(link);
      document.body.removeChild(link);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('downloadUrl');
    expect(keys).not.toContain('appendChild');
    expect(keys).not.toContain('removeChild');
  });

  it('does not blocklist legitimate API field names', () => {
    const content = `
      const data = await res.json();
      console.log(data.type);
      console.log(data.href);
      console.log(data.target);
      console.log(data.style);
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('type');
    expect(keys).toContain('href');
    expect(keys).toContain('target');
    expect(keys).toContain('style');
  });

  it('skips Node http.ServerResponse methods on res', () => {
    const content = `
      const resBody = await fetch('https://worker/ledger/note-ready');
      const data = await resBody.json();
      function reply(res: http.ServerResponse) {
        res.setHeader('x-test', '1');
        res.writeHead(200, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ jobId: data.jobId }));
      }
    `;
    const keys = extractConsumerAccessedKeys(content);
    expect(keys).toContain('jobId');
    expect(keys).not.toContain('writeHead');
    expect(keys).not.toContain('end');
    expect(keys).not.toContain('setHeader');
  });
});

describe('extractDelegatedCalleeNames', () => {
  it('extracts delegated Worker route helpers while skipping built-ins', () => {
    const branch = `
      if (pathname === '/api/me' && request.method === 'GET') {
        if (!ok) return Response.json({ ok: false }, { status: 401 });
        return await handleMe(request, env);
      }
      if (pathname === '/api/kept-audit') return handleKeptAudit(request, env);
    `;
    expect(extractDelegatedCalleeNames(branch)).toEqual(['handleMe', 'handleKeptAudit']);
  });

  it('unions local error keys with delegated handler response keys cleanly', () => {
    const merged = mergeResponseShapes(
      { errorKeys: ['ok', 'why'] },
      { responseKeys: ['ok', 'data'], errorKeys: ['why', 'trace'] },
    );
    expect(merged).toEqual({
      responseKeys: ['ok', 'data'],
      errorKeys: ['ok', 'why', 'trace'],
    });
  });
});
