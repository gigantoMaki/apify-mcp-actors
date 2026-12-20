import http from 'node:http';
import {
  snapshotPage,
  diffSnapshots,
  batchCheckCompetitors,
} from './diff_engine.mjs';

const SERVER_INFO = {
  name: 'pricing-changelog-diff-mcp',
  version: '1.0.0',
};

const TOOLS = [
  {
    name: 'snapshot_page',
    description:
      'Fetch a public SaaS pricing page or changelog URL, strip dynamic nonces/timestamps/boilerplate, and return a deterministic SHA-256 content_hash plus structured tiers or release entries.',
    inputSchema: {
      type: 'object',
      required: ['url'],
      properties: {
        url: {
          type: 'string',
          description: 'Public HTTP/HTTPS URL of a pricing page or changelog.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'pricing', 'changelog'],
          default: 'auto',
          description: 'Structured parser mode: pricing, changelog, or auto.',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 10000,
          default: 10000,
        },
      },
    },
  },
  {
    name: 'diff_snapshots',
    description:
      'Compare a previous snapshot object against a live URL or newer snapshot, returning price_changes (with delta_pct), added/removed tiers or releases, change_severity, and an executive summary.',
    inputSchema: {
      type: 'object',
      required: ['previous_snapshot', 'current_url_or_snapshot'],
      properties: {
        previous_snapshot: {
          type: 'object',
          description: 'Baseline snapshot object returned by snapshot_page.',
        },
        current_url_or_snapshot: {
          description: 'Live HTTP/HTTPS URL string or a newer snapshot object to compare against.',
        },
        mode: {
          type: 'string',
          enum: ['auto', 'pricing', 'changelog'],
          default: 'auto',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 10000,
          default: 10000,
        },
      },
    },
  },
  {
    name: 'batch_check_competitors',
    description:
      'Check up to 10 competitor pricing or changelog URLs with bounded concurrency and SSRF protection, returning only changed targets ranked by severity.',
    inputSchema: {
      type: 'object',
      required: ['targets'],
      properties: {
        targets: {
          type: 'array',
          maxItems: 10,
          items: {
            type: 'object',
            required: ['url'],
            properties: {
              url: { type: 'string' },
              mode: { type: 'string', enum: ['auto', 'pricing', 'changelog'] },
              previous_snapshot: { type: 'object' },
            },
          },
          description: 'Up to 10 competitor target objects ({ url, mode, previous_snapshot }).',
        },
        timeout_ms: {
          type: 'integer',
          minimum: 1000,
          maximum: 10000,
          default: 10000,
        },
      },
    },
  },
];

function jsonRpcResult(id, result) {
  return { jsonrpc: '2.0', id: id ?? null, result };
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: '2.0', id: id ?? null, error: { code, message } };
}

export async function handleMcpRequest(payload, deps = {}) {
  if (!payload || typeof payload !== 'object' || payload.jsonrpc !== '2.0' || !payload.method) {
    return jsonRpcError(payload?.id, -32600, 'Invalid Request: expected JSON-RPC 2.0 object with method');
  }

  const { id, method, params = {} } = payload;

  if (method === 'initialize') {
    return jsonRpcResult(id, {
      protocolVersion: '2025-03-26',
      serverInfo: SERVER_INFO,
      capabilities: { tools: {} },
    });
  }

  if (method === 'notifications/initialized' || method.startsWith('notifications/')) {
    return null;
  }

  if (method === 'ping') {
    return jsonRpcResult(id, {});
  }

  if (method === 'tools/list') {
    return jsonRpcResult(id, { tools: TOOLS });
  }

  if (method === 'tools/call') {
    const toolName = params?.name;
    const args = params?.arguments && typeof params.arguments === 'object' ? params.arguments : {};

    // Never allow caller arguments to override server-side SSRF or billing controls
    const trustedOptions = {
      allowPrivateHosts: Boolean(deps.allowPrivateHosts),
      charge: typeof deps.charge === 'function' ? deps.charge : null,
      timeoutMs: args.timeout_ms,
    };

    try {
      let data;
      if (toolName === 'snapshot_page') {
        data = await snapshotPage(args.url, args.mode || 'auto', trustedOptions);
      } else if (toolName === 'diff_snapshots') {
        data = await diffSnapshots(args.previous_snapshot, args.current_url_or_snapshot, {
          ...trustedOptions,
          mode: args.mode || 'auto',
        });
      } else if (toolName === 'batch_check_competitors') {
        data = await batchCheckCompetitors(args.targets, trustedOptions);
      } else {
        return jsonRpcError(id, -32602, `Unknown tool: ${toolName}`);
      }

      return jsonRpcResult(id, {
        content: [{ type: 'text', text: JSON.stringify(data, null, 2) }],
        structuredContent: data,
      });
    } catch (err) {
      return jsonRpcResult(id, {
        isError: true,
        content: [{ type: 'text', text: err instanceof Error ? err.message : String(err) }],
      });
    }
  }

  return jsonRpcError(id, -32601, `Method not found: ${method}`);
}

export function createMcpHttpServer(deps = {}) {
  const port = deps.port ?? Number(process.env.ACTOR_WEB_SERVER_PORT || process.env.MCP_HTTP_PORT || 3000);
  const host = deps.host || '0.0.0.0';

  const server = http.createServer(async (req, res) => {
    const urlPath = (req.url || '/').split('?')[0];

    if (req.method === 'GET' && (urlPath === '/health' || urlPath === '/')) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ status: 'ok', server: SERVER_INFO }));
      return;
    }

    if (req.method === 'POST' && (urlPath === '/mcp' || urlPath === '/')) {
      const chunks = [];
      let totalBytes = 0;
      for await (const chunk of req) {
        totalBytes += chunk.length;
        if (totalBytes > 1024 * 1024) {
          res.writeHead(413, { 'content-type': 'application/json' });
          res.end(JSON.stringify(jsonRpcError(null, -32600, 'Payload too large')));
          return;
        }
        chunks.push(chunk);
      }

      let payload;
      try {
        payload = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      } catch {
        res.writeHead(400, { 'content-type': 'application/json' });
        res.end(JSON.stringify(jsonRpcError(null, -32700, 'Parse error: invalid JSON')));
        return;
      }

      const response = await handleMcpRequest(payload, deps);
      if (response === null) {
        res.writeHead(204);
        res.end();
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify(response));
      return;
    }

    res.writeHead(404, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: 'Not Found' }));
  });

  return {
    server,
    start() {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => {
          const addr = server.address();
          resolve(typeof addr === 'object' && addr ? addr.port : port);
        });
      });
    },
    stop() {
      return new Promise((resolve) => server.close(() => resolve()));
    },
  };
}
