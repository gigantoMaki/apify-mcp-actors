import http from 'node:http';
import { auditUrl, auditBatch } from './auditor.mjs';

export const SERVER_INFO = {
  name: 'site-cro-auditor-mcp',
  version: '1.0.0',
};

export const TOOL_DEFINITIONS = [
  {
    name: 'audit_url',
    description:
      'Audit a single webpage for CRO signals, technical SEO metadata, security headers (CSP/HSTS/X-Frame-Options), broken links, console errors, and mobile viewport overflow. Charges 1 audit_page event ($0.015) on valid URLs.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'Public http:// or https:// URL to audit (SSRF-guarded).',
        },
        viewports: {
          type: 'array',
          items: { type: 'string', enum: ['desktop', 'mobile'] },
          default: ['desktop', 'mobile'],
        },
        checkLinks: {
          type: 'boolean',
          default: true,
          description: 'Check up to 25 unique links on the page with 5s timeout.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 45000,
          default: 20000,
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audit_batch',
    description:
      'Audit up to 10 public URLs in one call, returning per-URL CRO scores, blockers, and recommendations. Charges 1 audit_page event ($0.015) per valid URL audited.',
    inputSchema: {
      type: 'object',
      required: ['urls'],
      properties: {
        urls: {
          type: 'array',
          items: { type: 'string' },
          minItems: 1,
          maxItems: 10,
        },
        viewports: {
          type: 'array',
          items: { type: 'string', enum: ['desktop', 'mobile'] },
          default: ['desktop', 'mobile'],
        },
        checkLinks: {
          type: 'boolean',
          default: true,
        },
        timeoutMs: {
          type: 'integer',
          minimum: 5000,
          maximum: 45000,
          default: 20000,
        },
      },
      additionalProperties: false,
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message, data) {
  const err = { code, message };
  if (data !== undefined) err.data = data;
  return { jsonrpc: '2.0', id: id ?? null, error: err };
}

export async function handleMcpRequest(payload, deps = {}) {
  if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0' || typeof payload.method !== 'string') {
    return jsonRpcError(payload?.id ?? null, -32600, 'Invalid JSON-RPC 2.0 request.');
  }

  const { id, method, params = {} } = payload;

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2025-03-26',
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    });
  }

  if (method === 'notifications/initialized') {
    return null;
  }

  if (method === 'ping') {
    return jsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: TOOL_DEFINITIONS });
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    // Never allow caller-supplied arguments to override internal security options (e.g. allowPrivateHosts).
    const safeOptions = {
      allowPrivateHosts: Boolean(deps.allowPrivateHosts),
      forceHttpFallback: Boolean(deps.forceHttpFallback),
      charge: deps.charge || null,
    };

    if (toolName === 'audit_url') {
      const result = await auditUrl(
        {
          url: args.url,
          viewports: args.viewports,
          checkLinks: args.checkLinks,
          timeoutMs: args.timeoutMs,
        },
        safeOptions,
      );
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: !result.ok,
      });
    }

    if (toolName === 'audit_batch') {
      const result = await auditBatch(
        {
          urls: args.urls,
          viewports: args.viewports,
          checkLinks: args.checkLinks,
          timeoutMs: args.timeoutMs,
        },
        safeOptions,
      );
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
        structuredContent: result,
        isError: !result.ok,
      });
    }

    return jsonRpcError(id, -32602, `Unknown tool: ${String(toolName)}`);
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function createMcpHttpServer(deps = {}) {
  return http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, server: SERVER_INFO, tools: TOOL_DEFINITIONS.map((t) => t.name) }));
      return;
    }

    if (req.method === 'POST' && (urlPath === '/mcp' || urlPath === '/')) {
      const chunks = [];
      let total = 0;
      for await (const chunk of req) {
        total += chunk.length;
        if (total > 1024 * 1024) {
          res.writeHead(413, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(jsonRpcError(null, -32600, 'Payload too large.')));
          return;
        }
        chunks.push(chunk);
      }

      let body;
      try {
        body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(jsonRpcError(null, -32700, 'Parse error: invalid JSON.')));
        return;
      }

      const response = await handleMcpRequest(body, deps);
      if (response === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(response));
      return;
    }

    res.writeHead(404, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: false, error: 'Not Found' }));
  });
}
