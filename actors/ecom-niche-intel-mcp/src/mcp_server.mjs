import http from 'node:http';
import { analyzeNiche, auditListing } from './analyzer.mjs';

export const SERVER_INFO = {
  name: 'ecom-niche-intel-mcp',
  version: '1.0.0',
};

export const TOOL_DEFINITIONS = [
  {
    name: 'analyze_niche',
    description:
      'Analyze an e-commerce niche from BYO/structured listings to compute price bands (min/p25/median/p75/max/recommended), net margin after exact Etsy/Shopify/generic fees, ranked keyword gaps, title score, and recommendations. Charges 1 niche_report event ($0.02).',
    inputSchema: {
      type: 'object',
      required: ['query', 'listings'],
      properties: {
        query: { type: 'string', maxLength: 120 },
        listings: {
          type: 'array',
          minItems: 1,
          items: {
            type: 'object',
            required: ['title', 'price'],
            properties: {
              title: { type: 'string' },
              price: { type: 'number' },
              currency: { type: 'string', default: 'USD' },
              reviews: { type: 'integer', default: 0 },
              rating: { type: 'number', default: 0 },
              tags: { type: 'array', items: { type: 'string' } },
            },
          },
        },
        targetCostUsd: { type: 'number', default: 0, minimum: 0 },
        marketplace: { type: 'string', enum: ['etsy', 'shopify', 'generic'], default: 'etsy' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'audit_listing',
    description:
      'Fetch and audit a public e-commerce listing URL (SSRF-guarded) to extract title, price, tags, net margin after marketplace fees, keyword gaps, title score (0-100), and optimization recommendations. Charges 1 listing_audit event ($0.01).',
    inputSchema: {
      type: 'object',
      required: ['listingUrl'],
      properties: {
        listingUrl: { type: 'string', description: 'Public http:// or https:// listing URL (SSRF-guarded).' },
        targetCostUsd: { type: 'number', default: 0, minimum: 0 },
        marketplace: { type: 'string', enum: ['etsy', 'shopify', 'generic'], default: 'etsy' },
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

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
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

    // Never allow caller arguments to override internal SSRF/charging options.
    const safeOptions = {
      allowPrivateHosts: Boolean(deps.allowPrivateHosts),
      charge: deps.charge || null,
    };

    try {
      if (toolName === 'analyze_niche') {
        const result = await analyzeNiche(
          {
            query: args.query,
            listings: args.listings,
            targetCostUsd: args.targetCostUsd,
            marketplace: args.marketplace,
          },
          safeOptions,
        );
        return jsonRpcResult(id, {
          content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
          structuredContent: result,
          isError: !result.ok,
        });
      }

      if (toolName === 'audit_listing') {
        const result = await auditListing(
          {
            listingUrl: args.listingUrl,
            targetCostUsd: args.targetCostUsd,
            marketplace: args.marketplace,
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
    } catch (err) {
      const errResult = {
        ok: false,
        error: {
          code: err?.code || 'TOOL_EXECUTION_ERROR',
          message: err instanceof Error ? err.message : String(err),
        },
      };
      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(errResult, null, 2) }],
        structuredContent: errResult,
        isError: true,
      });
    }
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
