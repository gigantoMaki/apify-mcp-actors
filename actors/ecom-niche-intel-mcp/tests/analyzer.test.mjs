import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  assertSafeUrl,
  calculateMarginEstimate,
  analyzeNiche,
  auditListing,
} from '../src/analyzer.mjs';
import { handleMcpRequest, createMcpHttpServer, TOOL_DEFINITIONS } from '../src/mcp_server.mjs';
import { runActor } from '../src/main.mjs';

function startListingFixtureServer() {
  const server = http.createServer((req, res) => {
    if (req.url === '/listing/minimalist-budget-planner') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end(`<!doctype html>
<html lang="en">
<head>
  <title>Minimalist Monthly Budget Spreadsheet Template for Google Sheets &amp; Excel</title>
  <meta name="description" content="Track expenses, savings goals, and debt payoff with this instant download minimalist monthly budget planner." />
  <meta property="product:price:amount" content="14.99" />
  <meta property="product:price:currency" content="USD" />
  <meta name="keywords" content="budget spreadsheet, google sheets planner, finance tracker, instant download" />
</head>
<body>
  <h1>Minimalist Monthly Budget Spreadsheet Template for Google Sheets</h1>
  <div class="price">$14.99</div>
  <div class="reviews">128 reviews (4.9 stars)</div>
</body>
</html>`);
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

test('SSRF guard blocks private IPs on listingUrl and does NOT charge listing_audit', async () => {
  const blocked = [
    'http://127.0.0.1/listing',
    'http://169.254.169.254/latest/meta-data/',
    'http://192.168.1.1/admin',
    'http://localhost:8080/item',
    'http://[::1]/item',
  ];

  for (const url of blocked) {
    const check = await assertSafeUrl(url);
    assert.equal(check.ok, false, `Expected ${url} to be blocked`);
    assert.equal(check.error.code, 'INVALID_URL');
  }

  const charges = [];
  const res = await auditListing(
    { mode: 'audit_listing', listingUrl: 'http://192.168.1.1/item', marketplace: 'etsy' },
    { charge: async (eventName, count = 1) => charges.push({ eventName, count }) },
  );
  assert.equal(res.ok, false);
  assert.equal(res.error.code, 'INVALID_URL');
  assert.equal(charges.length, 0);
});

test('Etsy fee & net margin calculation uses exact 6.5% txn + $0.20 listing + 3% + $0.25 payment formula', () => {
  // Gross $20.00: txn=$1.30 + listing=$0.20 + payment=($0.60 + $0.25=$0.85) => total fees = $2.35
  // With targetCostUsd = $5.00 => netProfit = $12.65 => netMarginPct = 63.25%
  const est = calculateMarginEstimate({ grossPriceUsd: 20, targetCostUsd: 5, marketplace: 'etsy' });
  assert.equal(est.grossPriceUsd, 20);
  assert.equal(est.estPlatformFeesUsd, 2.35);
  assert.equal(est.netProfitUsd, 12.65);
  assert.equal(est.netMarginPct, 63.25);

  // Shopify: 2.9% + $0.30 => $20 * 0.029 + 0.30 = $0.88
  const shopify = calculateMarginEstimate({ grossPriceUsd: 20, targetCostUsd: 5, marketplace: 'shopify' });
  assert.equal(shopify.estPlatformFeesUsd, 0.88);
  assert.equal(shopify.netProfitUsd, 14.12);

  // Generic: 3.0% => $0.60
  const generic = calculateMarginEstimate({ grossPriceUsd: 20, targetCostUsd: 5, marketplace: 'generic' });
  assert.equal(generic.estPlatformFeesUsd, 0.6);
  assert.equal(generic.netProfitUsd, 14.4);
});

test('analyzeNiche computes exact priceStats, Etsy marginEstimate, keywordGaps, titleScore, and charges niche_report once', async () => {
  const sampleListings = [
    { title: 'Minimalist Monthly Budget Spreadsheet Google Sheets Finance Tracker', price: 10, currency: 'USD', reviews: 240, rating: 4.9, tags: ['budget spreadsheet', 'google sheets', 'debt snowball'] },
    { title: 'Personal Finance Budget Planner Excel Instant Download Template', price: 14, currency: 'USD', reviews: 110, rating: 4.8, tags: ['budget planner', 'excel template', 'paycheck tracker'] },
    { title: 'Couples Budget Spreadsheet Google Sheets Annual Finance Dashboard', price: 18, currency: 'USD', reviews: 420, rating: 4.95, tags: ['couples budget', 'google sheets', 'savings challenge'] },
    { title: 'Ultimate 2026 Budget Spreadsheet Tracker for Small Business & Personal', price: 24, currency: 'USD', reviews: 85, rating: 4.7, tags: ['budget spreadsheet', 'small business', 'cash flow'] },
    { title: 'Simple Monthly Budget Template Printable PDF Expense Log', price: 8, currency: 'USD', reviews: 60, rating: 4.6, tags: ['printable budget', 'expense log'] },
  ];

  const charges = [];
  const report = await analyzeNiche(
    {
      mode: 'analyze_niche',
      query: 'budget spreadsheet',
      listings: sampleListings,
      targetCostUsd: 1.5,
      marketplace: 'etsy',
    },
    { charge: async (eventName, count = 1) => charges.push({ eventName, count }) },
  );

  assert.equal(report.ok, true);
  assert.equal(report.marketplace, 'etsy');
  assert.equal(report.sampleSize, 5);
  assert.equal(report.priceStats.min, 8);
  assert.equal(report.priceStats.median, 14);
  assert.equal(report.priceStats.max, 24);
  assert.equal(report.priceStats.p25, 10);
  assert.equal(report.priceStats.p75, 18);
  assert.ok(report.priceStats.recommendedPriceUsd >= 14 && report.priceStats.recommendedPriceUsd <= 18);

  assert.equal(report.marginEstimate.grossPriceUsd, report.priceStats.recommendedPriceUsd);
  assert.ok(report.marginEstimate.estPlatformFeesUsd > 0);
  assert.ok(report.marginEstimate.netMarginPct > 50);

  assert.ok(Array.isArray(report.keywordGaps) && report.keywordGaps.length >= 3);
  for (const kw of report.keywordGaps) {
    assert.equal(typeof kw.term, 'string');
    assert.equal(typeof kw.frequency, 'number');
    assert.equal(typeof kw.opportunityScore, 'number');
  }
  // Sorted descending by opportunityScore
  for (let i = 1; i < report.keywordGaps.length; i += 1) {
    assert.ok(report.keywordGaps[i - 1].opportunityScore >= report.keywordGaps[i].opportunityScore);
  }

  assert.ok(report.titleScore >= 0 && report.titleScore <= 100);
  assert.ok(Array.isArray(report.topRecommendations) && report.topRecommendations.length >= 1);
  assert.deepEqual(charges, [{ eventName: 'niche_report', count: 1 }]);
});

test('auditListing fetches local fixture HTML, extracts price/title/tags, and charges listing_audit once', async () => {
  const { server, baseUrl } = await startListingFixtureServer();
  try {
    const charges = [];
    const res = await auditListing(
      {
        mode: 'audit_listing',
        listingUrl: `${baseUrl}/listing/minimalist-budget-planner`,
        targetCostUsd: 2.0,
        marketplace: 'etsy',
      },
      {
        allowPrivateHosts: true,
        charge: async (eventName, count = 1) => charges.push({ eventName, count }),
      },
    );

    assert.equal(res.ok, true);
    assert.equal(res.marketplace, 'etsy');
    assert.equal(res.sampleSize, 1);
    assert.equal(res.priceStats.median, 14.99);
    assert.equal(res.marginEstimate.grossPriceUsd, 14.99);
    assert.ok(res.titleScore >= 60);
    assert.deepEqual(charges, [{ eventName: 'listing_audit', count: 1 }]);
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test('runActor dispatches analyze_niche and charges niche_report via Actor.charge mock', async () => {
  const charges = [];
  const pushed = [];
  const mockActor = {
    init: async () => {},
    getInput: async () => ({
      mode: 'analyze_niche',
      query: 'notion habit tracker',
      marketplace: 'etsy',
      targetCostUsd: 0,
      listings: [
        { title: 'Notion Habit Tracker Template Aesthetic Dashboard', price: 12, currency: 'USD', reviews: 150, rating: 4.9, tags: ['notion template', 'habit tracker'] },
        { title: '2026 Notion Life Planner & Habit Tracker Bundle', price: 19, currency: 'USD', reviews: 310, rating: 4.95, tags: ['notion planner', 'habit tracker', 'productivity'] },
      ],
    }),
    charge: async ({ eventName, count = 1 }) => charges.push({ eventName, count }),
    pushData: async (item) => pushed.push(item),
    exit: async () => {},
  };

  const out = await runActor({ actor: mockActor });
  assert.equal(out.ok, true);
  assert.equal(pushed.length, 1);
  assert.deepEqual(charges, [{ eventName: 'niche_report', count: 1 }]);
});

test('MCP JSON-RPC server exposes analyze_niche and audit_listing and enforces schemas', async () => {
  const initResp = await handleMcpRequest({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initResp.result.serverInfo.name, 'ecom-niche-intel-mcp');

  const listResp = await handleMcpRequest({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const names = listResp.result.tools.map((t) => t.name);
  assert.deepEqual(names, ['analyze_niche', 'audit_listing']);
  assert.equal(TOOL_DEFINITIONS.length, 2);

  const charges = [];
  const callResp = await handleMcpRequest(
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'analyze_niche',
        arguments: {
          query: 'digital planner',
          marketplace: 'etsy',
          targetCostUsd: 1,
          listings: [
            { title: 'GoodNotes Digital Planner 2026 Hyperlinked Daily Weekly', price: 15, currency: 'USD', reviews: 200, rating: 4.9, tags: ['goodnotes planner', 'ipad planner'] },
            { title: 'Minimalist Digital Planner for iPad Tablet PDF', price: 22, currency: 'USD', reviews: 90, rating: 4.8, tags: ['digital planner', 'tablet planner'] },
          ],
        },
      },
    },
    { charge: async (eventName, count = 1) => charges.push({ eventName, count }) },
  );
  assert.equal(callResp.result.isError, false);
  assert.equal(callResp.result.structuredContent.sampleSize, 2);
  assert.deepEqual(charges, [{ eventName: 'niche_report', count: 1 }]);

  // Missing required query returns -32602 or structured error without charging
  const badResp = await handleMcpRequest({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: { name: 'analyze_niche', arguments: {} },
  });
  assert.equal(badResp.result.isError, true);

  // Over-length query (>120 chars) rejected without charging
  const longQueryResp = await analyzeNiche(
    { query: 'a'.repeat(121), listings: [{ title: 'Test', price: 10 }] },
    { charge: async () => { throw new Error('Should not charge on invalid query'); } },
  );
  assert.equal(longQueryResp.ok, false);
  assert.equal(longQueryResp.error.code, 'INVALID_INPUT');
});

test('live HTTP MCP server handles /health, /mcp tools/call, and malformed JSON -32700', async () => {
  const mcpServer = createMcpHttpServer();
  await new Promise((r) => mcpServer.listen(0, '127.0.0.1', r));
  const mcpPort = mcpServer.address().port;

  try {
    const health = await fetch(`http://127.0.0.1:${mcpPort}/health`).then((r) => r.json());
    assert.equal(health.ok, true);
    assert.deepEqual(health.tools, ['analyze_niche', 'audit_listing']);

    const callResp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 10,
        method: 'tools/call',
        params: {
          name: 'analyze_niche',
          arguments: {
            query: 'wedding seating chart',
            marketplace: 'etsy',
            targetCostUsd: 0,
            listings: [
              { title: 'Minimalist Wedding Seating Chart Template Canva Editable', price: 12, reviews: 80, rating: 4.9, tags: ['wedding template', 'canva seating chart'] },
            ],
          },
        },
      }),
    }).then((r) => r.json());
    assert.equal(callResp.result.isError, false);
    assert.equal(callResp.result.structuredContent.priceStats.median, 12);

    const badJsonResp = await fetch(`http://127.0.0.1:${mcpPort}/mcp`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: 'not json',
    });
    assert.equal(badJsonResp.status, 400);
    const badJson = await badJsonResp.json();
    assert.equal(badJson.error.code, -32700);
  } finally {
    await new Promise((r) => mcpServer.close(r));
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
