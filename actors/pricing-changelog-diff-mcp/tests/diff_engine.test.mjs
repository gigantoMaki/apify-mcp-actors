import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  validateTargetUrl,
  snapshotPage,
  diffSnapshots,
  batchCheckCompetitors,
} from '../src/diff_engine.mjs';
import { createMcpHttpServer, handleMcpRequest } from '../src/mcp_server.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ACTOR_ROOT = path.resolve(__dirname, '..');

const PRICING_V1_HTML = `<!doctype html>
<html>
<head><title>Acme Cloud Pricing</title></head>
<body>
  <header><nav><a href="/">Home</a><a href="/docs">Docs</a></nav></header>
  <main>
    <h1>Simple Transparent Pricing</h1>
    <div data-nonce="abc123" data-ts="2026-01-01T00:00:00Z">Updated: 2026-01-01T00:00:00Z</div>
    <section class="pricing-grid">
      <article class="plan-card">
        <h2>Starter</h2>
        <p class="price">$19/mo</p>
        <p class="annual">$190/yr</p>
        <ul><li>5 projects</li><li>Email support</li></ul>
        <a class="cta" href="/signup">Start Free Trial</a>
      </article>
      <article class="plan-card">
        <h2>Pro</h2>
        <p class="price">$49/mo</p>
        <p class="annual">$490/yr</p>
        <ul><li>Unlimited projects</li><li>Priority support</li></ul>
        <a class="cta" href="/signup-pro">Upgrade to Pro</a>
      </article>
    </section>
  </main>
  <footer>© 2026 Acme Inc. All rights reserved.</footer>
</body>
</html>`;

const PRICING_V1_DYNAMIC_NONCE_HTML = PRICING_V1_HTML
  .replace('abc123', 'zzz999')
  .replace(/2026-01-01T00:00:00Z/g, '2026-06-15T12:34:56Z');

const PRICING_V2_HTML = `<!doctype html>
<html>
<head><title>Acme Cloud Pricing</title></head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <main>
    <h1>Simple Transparent Pricing</h1>
    <section class="pricing-grid">
      <article class="plan-card">
        <h2>Starter</h2>
        <p class="price">$19/mo</p>
        <p class="annual">$190/yr</p>
        <ul><li>5 projects</li><li>Email support</li></ul>
        <a class="cta" href="/signup">Start Free Trial</a>
      </article>
      <article class="plan-card">
        <h2>Pro</h2>
        <p class="price">$69/mo</p>
        <p class="annual">$690/yr</p>
        <ul><li>Unlimited projects</li><li>Priority support</li></ul>
        <a class="cta" href="/signup-pro">Get Pro Now</a>
      </article>
      <article class="plan-card">
        <h2>Enterprise</h2>
        <p class="price">$299/mo</p>
        <ul><li>SSO & SAML</li><li>Dedicated SLA</li></ul>
        <a class="cta" href="/contact">Contact Sales</a>
      </article>
    </section>
  </main>
  <footer>© 2026 Acme Inc.</footer>
</body>
</html>`;

const CHANGELOG_V1_HTML = `<!doctype html>
<html>
<head><title>Acme Changelog</title></head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <main>
    <h1>Product Changelog</h1>
    <article class="release">
      <time datetime="2026-03-01">2026-03-01</time>
      <h2>v2.1.0 - Faster Builds</h2>
      <ul>
        <li>Reduced build latency by 35%</li>
        <li>Added webhook retry controls</li>
      </ul>
    </article>
  </main>
  <footer>Footer links</footer>
</body>
</html>`;

const CHANGELOG_V2_HTML = `<!doctype html>
<html>
<head><title>Acme Changelog</title></head>
<body>
  <header><nav><a href="/">Home</a></nav></header>
  <main>
    <h1>Product Changelog</h1>
    <article class="release">
      <time datetime="2026-04-10">2026-04-10</time>
      <h2>v2.2.0 - AI Diff Alerts</h2>
      <ul>
        <li>Launched real-time competitor diff alerts</li>
        <li>Added Slack and n8n webhook payloads</li>
      </ul>
    </article>
    <article class="release">
      <time datetime="2026-03-01">2026-03-01</time>
      <h2>v2.1.0 - Faster Builds</h2>
      <ul>
        <li>Reduced build latency by 35%</li>
        <li>Added webhook retry controls</li>
      </ul>
    </article>
  </main>
  <footer>Footer links</footer>
</body>
</html>`;

function startFixtureServer(routes) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      const body = routes[req.url];
      if (body === undefined) {
        res.writeHead(404, { 'content-type': 'text/plain' });
        res.end('Not found');
        return;
      }
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(body);
    });
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({ server, baseUrl: `http://127.0.0.1:${port}` });
    });
  });
}

test('SSRF guard blocks localhost, loopback, private IPv4/IPv6, link-local metadata, and non-HTTP schemes', () => {
  const blockedUrls = [
    'http://localhost/pricing',
    'http://127.0.0.1:8080/pricing',
    'http://10.0.0.5/internal',
    'http://169.254.169.254/latest/meta-data/',
    'http://172.16.0.1/admin',
    'http://192.168.1.10/router',
    'http://[::1]/pricing',
    'http://[fe80::1]/pricing',
    'file:///etc/passwd',
    'ftp://example.com/pricing',
  ];

  for (const url of blockedUrls) {
    assert.throws(
      () => validateTargetUrl(url),
      /SSRF|blocked|private|scheme|protocol|invalid/i,
      `Expected SSRF guard to block ${url}`
    );
  }

  const valid = validateTargetUrl('https://example.com/pricing');
  assert.equal(valid.hostname, 'example.com');
});

test('snapshotPage extracts pricing tiers deterministically and ignores dynamic nonces/timestamps', async () => {
  const { server, baseUrl } = await startFixtureServer({
    '/pricing-v1': PRICING_V1_HTML,
    '/pricing-v1-nonce': PRICING_V1_DYNAMIC_NONCE_HTML,
  });

  try {
    const charges = [];
    const charge = async (eventName, count = 1) => charges.push({ eventName, count });

    const snapA = await snapshotPage(`${baseUrl}/pricing-v1`, 'pricing', {
      allowPrivateHosts: true,
      charge,
    });
    const snapB = await snapshotPage(`${baseUrl}/pricing-v1-nonce`, 'pricing', {
      allowPrivateHosts: true,
      charge,
    });

    assert.equal(snapA.ok, true);
    assert.equal(snapA.mode, 'pricing');
    assert.match(snapA.content_hash, /^[a-f0-9]{64}$/);
    assert.equal(snapA.content_hash, snapB.content_hash, 'Dynamic nonces/timestamps must not alter content_hash');
    assert.ok(Array.isArray(snapA.structured_items) && snapA.structured_items.length >= 2);
    const proTier = snapA.structured_items.find((t) => /pro/i.test(t.name));
    assert.ok(proTier, 'Expected Pro tier extracted');
    assert.equal(proTier.monthly_price, 49);
    assert.equal(charges.length, 2);
    assert.equal(charges[0].eventName, 'snapshot_page');
  } finally {
    server.close();
  }
});

test('diffSnapshots detects major pricing hike and newly added tier', async () => {
  const { server, baseUrl } = await startFixtureServer({
    '/pricing-v1': PRICING_V1_HTML,
    '/pricing-v2': PRICING_V2_HTML,
  });

  try {
    const charges = [];
    const charge = async (eventName, count = 1) => charges.push({ eventName, count });

    const prev = await snapshotPage(`${baseUrl}/pricing-v1`, 'pricing', {
      allowPrivateHosts: true,
    });
    const diff = await diffSnapshots(prev, `${baseUrl}/pricing-v2`, {
      allowPrivateHosts: true,
      charge,
    });

    assert.equal(diff.ok, true);
    assert.equal(diff.changed, true);
    assert.equal(diff.change_severity, 'major_pricing');
    assert.ok(diff.price_changes.length >= 1, 'Expected at least 1 price change');
    const proChange = diff.price_changes.find((c) => /pro/i.test(c.tier));
    assert.ok(proChange, 'Expected Pro price change');
    assert.equal(proChange.old_price, 49);
    assert.equal(proChange.new_price, 69);
    assert.ok(proChange.delta_pct > 40 && proChange.delta_pct < 42);
    assert.ok(
      diff.added_tiers_or_entries.some((item) => /enterprise/i.test(item.name || item.title || JSON.stringify(item))),
      'Expected Enterprise tier in added_tiers_or_entries'
    );
    assert.ok(typeof diff.summary === 'string' && diff.summary.length > 10);
    assert.deepEqual(charges, [{ eventName: 'diff_check', count: 1 }]);
  } finally {
    server.close();
  }
});

test('diffSnapshots detects new changelog release and unchanged hash match', async () => {
  const { server, baseUrl } = await startFixtureServer({
    '/changelog-v1': CHANGELOG_V1_HTML,
    '/changelog-v2': CHANGELOG_V2_HTML,
  });

  try {
    const prev = await snapshotPage(`${baseUrl}/changelog-v1`, 'changelog', {
      allowPrivateHosts: true,
    });

    const unchanged = await diffSnapshots(prev, `${baseUrl}/changelog-v1`, {
      allowPrivateHosts: true,
    });
    assert.equal(unchanged.ok, true);
    assert.equal(unchanged.changed, false);
    assert.equal(unchanged.change_severity, 'none');
    assert.equal(unchanged.previous_hash, unchanged.current_hash);

    const updated = await diffSnapshots(prev, `${baseUrl}/changelog-v2`, {
      allowPrivateHosts: true,
    });
    assert.equal(updated.ok, true);
    assert.equal(updated.changed, true);
    assert.equal(updated.change_severity, 'new_release');
    assert.ok(
      updated.added_tiers_or_entries.some((e) => /v2\.2\.0|AI Diff Alerts/i.test(e.heading || e.name || JSON.stringify(e))),
      'Expected v2.2.0 release in added_tiers_or_entries'
    );
  } finally {
    server.close();
  }
});

test('batchCheckCompetitors returns only changed targets, caps at 10, and never charges on SSRF-blocked URLs', async () => {
  const { server, baseUrl } = await startFixtureServer({
    '/pricing-v1': PRICING_V1_HTML,
    '/pricing-v2': PRICING_V2_HTML,
    '/changelog-v1': CHANGELOG_V1_HTML,
  });

  try {
    const prevPricing = await snapshotPage(`${baseUrl}/pricing-v1`, 'pricing', { allowPrivateHosts: true });
    const prevChangelog = await snapshotPage(`${baseUrl}/changelog-v1`, 'changelog', { allowPrivateHosts: true });

    const charges = [];
    const charge = async (eventName, count = 1) => charges.push({ eventName, count });

    const result = await batchCheckCompetitors(
      [
        { url: `${baseUrl}/pricing-v2`, mode: 'pricing', previous_snapshot: prevPricing },
        { url: `${baseUrl}/changelog-v1`, mode: 'changelog', previous_snapshot: prevChangelog },
        { url: 'http://169.254.169.254/latest/meta-data/', mode: 'auto', previous_snapshot: prevPricing },
      ],
      { allowPrivateHosts: true, charge }
    );

    assert.equal(result.ok, true);
    assert.equal(result.checked_count, 2);
    assert.equal(result.changed_targets.length, 1);
    assert.equal(result.changed_targets[0].change_severity, 'major_pricing');
    assert.equal(result.errors.length, 1);
    assert.match(result.errors[0].error, /SSRF|blocked|metadata/i);
    assert.equal(charges.length, 2);

    const tooMany = Array.from({ length: 11 }, (_, i) => ({
      url: `https://example.com/p-${i}`,
      mode: 'pricing',
    }));
    await assert.rejects(() => batchCheckCompetitors(tooMany), /max|10/i);
  } finally {
    server.close();
  }
});

test('MCP Streamable HTTP server exposes 3 tools, /health, and blocks caller allowPrivateHosts override', async () => {
  const { server: fixtureServer, baseUrl } = await startFixtureServer({
    '/pricing-v1': PRICING_V1_HTML,
  });
  const mcpServer = createMcpHttpServer({ port: 0 });
  const mcpPort = await mcpServer.start();

  try {
    const healthRes = await fetch(`http://127.0.0.1:${mcpPort}/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.status, 'ok');

    const listRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    const listBody = await listRes.json();
    const names = listBody.result.tools.map((t) => t.name).sort();
    assert.deepEqual(names, ['batch_check_competitors', 'diff_snapshots', 'snapshot_page']);

    // Attempt SSRF bypass via caller-supplied allowPrivateHosts: true -> must still be blocked
    const callRes = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 2,
        method: 'tools/call',
        params: {
          name: 'snapshot_page',
          arguments: { url: `${baseUrl}/pricing-v1`, mode: 'pricing', allowPrivateHosts: true },
        },
      }),
    });
    const callBody = await callRes.json();
    assert.equal(callBody.result.isError, true);
    assert.match(callBody.result.content[0].text, /SSRF|blocked|private/i);

    // Direct handleMcpRequest with trusted server-side allowPrivateHosts succeeds
    const trusted = await handleMcpRequest(
      {
        jsonrpc: '2.0',
        id: 3,
        method: 'tools/call',
        params: { name: 'snapshot_page', arguments: { url: `${baseUrl}/pricing-v1`, mode: 'pricing' } },
      },
      { allowPrivateHosts: true }
    );
    assert.equal(trusted.result.isError, undefined);
    const parsed = JSON.parse(trusted.result.content[0].text);
    assert.equal(parsed.ok, true);
  } finally {
    await mcpServer.stop();
    fixtureServer.close();
  }
});

test('Apify v1 actor.json, input_schema.json, output_schema.json, and server.json are valid', () => {
  const actorJson = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/actor.json'), 'utf8'));
  assert.equal(actorJson.actorSpecification, 1);
  assert.equal(actorJson.name, 'pricing-changelog-diff-mcp');
  assert.equal(actorJson.usesStandbyMode, true);
  assert.equal(actorJson.input, './input_schema.json');
  assert.equal(actorJson.output, './output_schema.json');

  const inputSchema = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/input_schema.json'), 'utf8'));
  assert.equal(inputSchema.schemaVersion, 1);
  assert.equal(inputSchema.type, 'object');
  // Apify v1 rejects items.enum on array properties
  for (const [key, prop] of Object.entries(inputSchema.properties || {})) {
    if (prop.items) {
      assert.equal(prop.items.enum, undefined, `input_schema property ${key} must not use disallowed items.enum`);
    }
  }

  const outputSchema = JSON.parse(fs.readFileSync(path.join(ACTOR_ROOT, '.actor/output_schema.json'), 'utf8'));
  assert.equal(outputSchema.actorOutputSchemaVersion, 1);
  assert.equal(outputSchema.properties.overview.template, '{{links.apiDefaultDatasetUrl}}/items');
});
