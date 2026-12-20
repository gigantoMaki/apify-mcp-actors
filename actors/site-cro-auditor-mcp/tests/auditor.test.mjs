import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertSafeUrl, auditUrl, auditBatch } from '../src/auditor.mjs';
import { handleMcpRequest, createMcpHttpServer, TOOL_DEFINITIONS } from '../src/mcp_server.mjs';
import { runActor } from '../src/main.mjs';

function startFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/good') {
      res.writeHead(200, {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': "default-src 'self'",
        'X-Frame-Options': 'DENY',
        'Strict-Transport-Security': 'max-age=31536000; includeSubDomains',
      });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <title>Acme SaaS Analytics — Convert 2x More Visitors</title>
  <meta name="description" content="Actionable conversion rate optimization and live funnel analytics built for SaaS growth teams." />
  <link rel="canonical" href="https://example.com/good" />
  <meta property="og:image" content="https://example.com/og.png" />
</head>
<body>
  <h1>Double Your Trial-to-Paid Conversion Rate</h1>
  <a href="/pricing" class="cta">Start Free Trial</a>
  <a href="/broken-link">Broken Docs</a>
  <a href="/ok-link">Features</a>
  <form action="/signup"><input type="email" name="email" /><button type="submit">Get Started</button></form>
</body>
</html>`);
      return;
    }
    if (req.url === '/pricing' || req.url === '/ok-link') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><body><h1>OK</h1></body></html>');
      return;
    }
    if (req.url === '/broken-link') {
      res.writeHead(404, { 'Content-Type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    if (req.url === '/poor') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end('<html><head><title>Hi</title></head><body><p>No H1, no CTA, no meta description, no security headers.</p></body></html>');
      return;
    }
    res.writeHead(404);
    res.end('Not Found');
  });

  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('SSRF guard blocks private IPs, localhost, IPv6 loopback, mapped IPv4, and non-http schemes', async () => {
  const blockedUrls = [
    'http://127.0.0.1/admin',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/router',
    'http://10.0.0.5/internal',
    'http://172.16.0.1/private',
    'http://localhost:3000/',
    'http://[::1]/secret',
    'http://[::ffff:127.0.0.1]/secret',
    'file:///etc/passwd',
    'javascript:alert(1)',
    'not-a-url',
  ];

  for (const bad of blockedUrls) {
    const check = await assertSafeUrl(bad);
    assert.equal(check.ok, false, `Expected ${bad} to be blocked`);
    assert.equal(check.error.code, 'INVALID_URL');
  }
});

test('auditUrl rejects SSRF target with INVALID_URL and does NOT charge audit_page', async () => {
  const charges = [];
  const res = await auditUrl(
    { url: 'http://169.254.169.254/latest/meta-data/' },
    { charge: async (eventName, count = 1) => charges.push({ eventName, count }) },
  );

  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'INVALID_URL');
  assert.equal(charges.length, 0);
});

test('auditUrl audits local fixture deterministically, detects broken links, computes score, and charges audit_page once', async () => {
  const { server, baseUrl } = await startFixtureServer();
  try {
    const charges = [];
    const result = await auditUrl(
      { url: `${baseUrl}/good`, checkLinks: true, timeoutMs: 10000 },
      {
        allowPrivateHosts: true,
        forceHttpFallback: true,
        charge: async (eventName, count = 1) => charges.push({ eventName, count }),
      },
    );

    assert.equal(result.ok, true);
    assert.equal(result.mode, 'http_fallback');
    assert.equal(result.httpStatus, 200);
    assert.equal(result.meta.title, 'Acme SaaS Analytics — Convert 2x More Visitors');
    assert.equal(result.meta.h1Count, 1);
    assert.equal(result.meta.h1Text, 'Double Your Trial-to-Paid Conversion Rate');
    assert.equal(result.meta.ogImage, 'https://example.com/og.png');
    assert.equal(result.meta.canonical, 'https://example.com/good');
    assert.equal(result.security.cspPresent, true);
    assert.equal(result.security.xFrameOptions, true);
    assert.equal(result.security.hsts, true);
    assert.ok(result.cro.aboveFoldCtaCount >= 1);
    assert.equal(result.cro.formsCount, 1);
    assert.equal(result.links.checked, 3);
    assert.equal(result.links.broken.length, 1);
    assert.ok(result.links.broken[0].href.endsWith('/broken-link'));
    assert.equal(result.links.broken[0].status, 404);
    assert.ok(result.score >= 50 && result.score <= 100);
    assert.ok(Array.isArray(result.p0Blockers));
    assert.ok(Array.isArray(result.recommendations));
    assert.deepEqual(charges, [{ eventName: 'audit_page', count: 1 }]);

    // Compare poor page score vs good page score
    const poor = await auditUrl(
      { url: `${baseUrl}/poor`, checkLinks: false },
      { allowPrivateHosts: true, forceHttpFallback: true },
    );
    assert.equal(poor.ok, true);
    assert.ok(poor.score < result.score, `Expected poor score (${poor.score}) < good score (${result.score})`);
    assert.ok(poor.p0Blockers.length >= 1);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('runActor charges actor_start and audit_page via Actor.charge mock', async () => {
  const { server, baseUrl } = await startFixtureServer();
  try {
    const charges = [];
    const pushed = [];
    const mockActor = {
      init: async () => {},
      getInput: async () => ({ url: `${baseUrl}/good`, checkLinks: true }),
      charge: async ({ eventName, count = 1 }) => charges.push({ eventName, count }),
      pushData: async (item) => pushed.push(item),
      exit: async () => {},
    };

    const output = await runActor({
      actor: mockActor,
      auditOptions: { allowPrivateHosts: true, forceHttpFallback: true },
    });

    assert.equal(output.ok, true);
    assert.equal(pushed.length, 1);
    assert.deepEqual(charges, [
      { eventName: 'actor_start', count: 1 },
      { eventName: 'audit_page', count: 1 },
    ]);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('MCP JSON-RPC server supports initialize, tools/list, tools/call (audit_url & audit_batch), and SSRF rejection', async () => {
  const { server, baseUrl } = await startFixtureServer();
  try {
    const initResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
    assert.equal(initResp.jsonrpc, '2.0');
    assert.equal(initResp.id, 1);
    assert.equal(initResp.result.serverInfo.name, 'site-cro-auditor-mcp');

    const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
    const names = listResp.result.tools.map((t) => t.name);
    assert.deepEqual(names, ['audit_url', 'audit_batch']);
    assert.equal(TOOL_DEFINITIONS.length, 2);

    // SSRF rejection over MCP must NOT allow bypass even if caller tries passing allowPrivateHosts
    const charges = [];
    const ssrfResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: {
          name: 'audit_url',
          arguments: { url: 'http://127.0.0.1/secret', allowPrivateHosts: true },
        },
      },
      { charge: async (eventName, count = 1) => charges.push({ eventName, count }) },
    );
    assert.equal(ssrfResp.result.isError, true);
    assert.equal(ssrfResp.result.structuredContent.error.code, 'INVALID_URL');
    assert.equal(charges.length, 0);

    // Valid MCP audit_batch with internal test option
    const batchResp = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 4,
        method: 'tools/call',
        params: {
          name: 'audit_batch',
          arguments: { urls: [`${baseUrl}/good`, `${baseUrl}/poor`], checkLinks: false },
        },
      },
      {
        allowPrivateHosts: true,
        forceHttpFallback: true,
        charge: async (eventName, count = 1) => charges.push({ eventName, count }),
      },
    );
    assert.equal(batchResp.result.isError, false);
    assert.equal(batchResp.result.structuredContent.results.length, 2);
    assert.equal(charges.filter((c) => c.eventName === 'audit_page').length, 2);

    // Unknown method returns -32601
    const unknown = await handleMcpRequest({ jsonrpc: '2.0', id: 5, method: 'unknown/method' });
    assert.equal(unknown.error.code, -32601);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('auditUrl caps link checks at 25 unique links and live HTTP MCP server handles /health, /mcp, and parse errors', async () => {
  const manyLinksHtml = `<html><head><title>Many Links Page For Cap Verification Test</title></head><body><h1>Links</h1>${Array.from({ length: 35 }, (_, i) => `<a href="/p-${i}">Link ${i}</a>`).join('')}</body></html>`;
  const fixture = http.createServer((req, res) => {
    if (req.url === '/many') {
      res.writeHead(200, { 'Content-Type': 'text/html' });
      res.end(manyLinksHtml);
      return;
    }
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
  });
  await new Promise((r) => fixture.listen(0, '127.0.0.1', r));
  const fixturePort = fixture.address().port;

  const mcpServer = createMcpHttpServer({ allowPrivateHosts: true, forceHttpFallback: true });
  await new Promise((r) => mcpServer.listen(0, '127.0.0.1', r));
  const mcpPort = mcpServer.address().port;

  try {
    const res = await auditUrl(
      { url: `http://127.0.0.1:${fixturePort}/many`, checkLinks: true },
      { allowPrivateHosts: true, forceHttpFallback: true },
    );
    assert.equal(res.ok, true);
    assert.equal(res.links.checked, 25);

    const health = await fetch(`http://127.0.0.1:${mcpPort}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.deepEqual(health.tools, ['audit_url', 'audit_batch']);

    const badJsonResp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{invalid-json',
    });
    assert.equal(badJsonResp.status, 400);
    const badJson = await badJsonResp.json();
    assert.equal(badJson.error.code, -32700);
  } finally {
    await new Promise((r) => mcpServer.close(r));
    await new Promise((r) => fixture.close(r));
  }
});

test('input_schema.json uses valid Apify v1 schema with no disallowed items.enum', () => {
  const schemaPath = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.actor/input_schema.json');
  const schema = JSON.parse(fs.readFileSync(schemaPath, 'utf8'));

  assert.equal(schema.schemaVersion, 1);
  assert.equal(schema.type, 'object');
  assert.ok(schema.properties && typeof schema.properties === 'object');

  for (const [propName, propSchema] of Object.entries(schema.properties)) {
    assert.equal(
      propSchema?.items?.enum,
      undefined,
      `Property schema.properties.${propName}.items.enum is not allowed in Apify input_schema v1`,
    );
  }
});

test('output_schema.json exists with valid Apify v1 schema and is referenced in actor.json', () => {
  const actorDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../.actor');
  const actorJson = JSON.parse(fs.readFileSync(path.join(actorDir, 'actor.json'), 'utf8'));
  const outputSchemaPath = path.join(actorDir, 'output_schema.json');

  assert.equal(actorJson.output, './output_schema.json');
  assert.equal(fs.existsSync(outputSchemaPath), true);

  const outputSchema = JSON.parse(fs.readFileSync(outputSchemaPath, 'utf8'));
  assert.equal(outputSchema.actorOutputSchemaVersion, 1);
  assert.equal(outputSchema.type, 'object');
  assert.ok(outputSchema.properties?.overview);
  assert.equal(outputSchema.properties.overview.template, '{{links.apiDefaultDatasetUrl}}/items');
});
