import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import http from 'node:http';
import { fileURLToPath } from 'node:url';

import { runActor as runPricingActor } from '../actors/pricing-changelog-diff-mcp/src/main.mjs';
import {
  handleMcpRequest as handlePricingMcp,
  createMcpHttpServer as createPricingHttpServer,
} from '../actors/pricing-changelog-diff-mcp/src/mcp_server.mjs';
import { diffSnapshots } from '../actors/pricing-changelog-diff-mcp/src/diff_engine.mjs';

import { runActor as runEcomActor } from '../actors/ecom-niche-intel-mcp/src/main.mjs';
import { analyzeNiche, auditListing } from '../actors/ecom-niche-intel-mcp/src/analyzer.mjs';
import { handleMcpRequest as handleEcomMcp } from '../actors/ecom-niche-intel-mcp/src/mcp_server.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.resolve(__dirname, '..');

function makeMockActor(overrides = {}) {
  const charges = [];
  const pushed = [];
  return {
    charges,
    pushed,
    async init() {},
    async getInput() {
      return {};
    },
    async charge(payload) {
      charges.push(payload);
      return { chargedCount: payload?.count ?? 1, eventChargeLimitReached: false };
    },
    async pushData(item) {
      pushed.push(item);
    },
    async exit() {},
    ...overrides,
  };
}

// ---------- Patch #1: Fail-closed production SDK & PPE billing ----------

test('Patch #1: production SDK import failure terminates startup in both actors', async () => {
  const failingImport = async () => {
    throw new Error('Cannot find package "apify"');
  };

  await assert.rejects(
    () => runPricingActor({ importApify: failingImport }),
    /apify|sdk|billing/i,
    'pricing-changelog-diff-mcp must fail closed when Apify SDK import fails',
  );

  await assert.rejects(
    () => runEcomActor({ importApify: failingImport }),
    /apify|sdk|billing/i,
    'ecom-niche-intel-mcp must fail closed when Apify SDK import fails',
  );
});

test('Patch #1: missing actor.charge method fails startup in both actors', async () => {
  const noChargeActor = {
    async init() {},
    async getInput() {
      return {};
    },
    async pushData() {},
    async exit() {},
  };

  await assert.rejects(
    () => runPricingActor({ actor: noChargeActor }),
    /charge|billing/i,
    'pricing-changelog-diff-mcp must reject Actor without charge()',
  );

  await assert.rejects(
    () => runEcomActor({ actor: noChargeActor }),
    /charge|billing/i,
    'ecom-niche-intel-mcp must reject Actor without charge()',
  );
});

test('Patch #1: rejected charge or charge-limit refusal cannot produce a normal paid-success response', async () => {
  const throwingChargeActor = makeMockActor({
    async getInput() {
      return {
        mode: 'diff_snapshots',
        previousSnapshot: {
          mode: 'pricing',
          content_hash: 'aaa',
          structured_items: [{ name: 'Pro', monthly_price: 29, annual_price: null, currency: '$' }],
        },
        currentUrlOrSnapshot: {
          mode: 'pricing',
          content_hash: 'bbb',
          structured_items: [{ name: 'Pro', monthly_price: 39, annual_price: null, currency: '$' }],
        },
      };
    },
    async charge({ eventName }) {
      if (eventName === 'diff_check') throw new Error('PPE charge rejected: insufficient balance');
      return { chargedCount: 1, eventChargeLimitReached: false };
    },
  });

  await assert.rejects(
    () => runPricingActor({ actor: throwingChargeActor }),
    /charge|billing|insufficient/i,
    'pricing actor must not swallow charge failure into a normal paid-success response',
  );
  assert.equal(throwingChargeActor.pushed.length, 0);

  const limitReachedEcomActor = makeMockActor({
    async getInput() {
      return {
        mode: 'analyze_niche',
        query: 'budget planner',
        listings: [{ title: 'Monthly Budget Planner Template Instant Download', price: 12, currency: 'USD' }],
      };
    },
    async charge() {
      return { chargedCount: 0, eventChargeLimitReached: true };
    },
  });

  await assert.rejects(
    () => runEcomActor({ actor: limitReachedEcomActor }),
    /charge|limit|billing/i,
    'ecom actor must reject eventChargeLimitReached refusal instead of returning paid success',
  );
  assert.equal(limitReachedEcomActor.pushed.length, 0);

  // MCP tools/call must also surface billing refusal as isError: true
  const mcpResp = await handleEcomMcp(
    {
      jsonrpc: '2.0',
      id: 9,
      method: 'tools/call',
      params: {
        name: 'analyze_niche',
        arguments: {
          query: 'budget planner',
          listings: [{ title: 'Monthly Budget Planner Template Instant Download', price: 12, currency: 'USD' }],
        },
      },
    },
    {
      charge: async () => {
        throw new Error('BILLING_LIMIT_REACHED: max charge exceeded');
      },
    },
  );
  assert.equal(mcpResp.result.isError, true);
  assert.equal(mcpResp.result.structuredContent.ok, false);
});

test('Patch #1: uncertain retry does not duplicate-charge and completed operation charges declared event once', async () => {
  let calls = 0;
  const flakyActor = makeMockActor({
    async getInput() {
      return {
        mode: 'analyze_niche',
        query: 'notion template',
        listings: [{ title: 'Notion Finance Dashboard Template Instant Download', price: 19, currency: 'USD' }],
      };
    },
    async charge(payload) {
      calls += 1;
      return { chargedCount: payload.count, eventChargeLimitReached: false };
    },
  });

  const res = await runEcomActor({ actor: flakyActor });
  assert.equal(res.ok, true);
  assert.equal(calls, 1);

  // Verify createSafeCharge / idempotent charge prevents duplicate charge on uncertain retry
  const pricingMod = await import('../actors/pricing-changelog-diff-mcp/src/main.mjs');
  assert.equal(typeof pricingMod.createSafeCharge, 'function');
  let rawChargeCalls = 0;
  const safeCharge = pricingMod.createSafeCharge({
    async charge() {
      rawChargeCalls += 1;
      throw new Error('ETIMEDOUT waiting for billing gateway');
    },
  });

  await assert.rejects(() => safeCharge('snapshot_page', 1, { idempotencyKey: 'op-1' }), /ETIMEDOUT|billing/i);
  await assert.rejects(
    () => safeCharge('snapshot_page', 1, { idempotencyKey: 'op-1' }),
    /uncertain|duplicate|reconcile/i,
    'blind retry with same idempotencyKey after uncertain failure must not re-invoke actor.charge',
  );
  assert.equal(rawChargeCalls, 1);
});

test('Patch #1 & #5: invalid e-commerce input, query-only niche analysis, and empty listings fail without billing', async () => {
  const charges = [];
  const charge = async (eventName, count) => {
    charges.push({ eventName, count });
  };

  // Query-only analyze_niche
  const queryOnly = await analyzeNiche({ query: 'etsy wall art' }, { charge });
  assert.equal(queryOnly.ok, false);
  assert.equal(queryOnly.error.code, 'NO_LISTINGS');
  assert.match(queryOnly.error.message, /listings\[\]/i);
  assert.match(queryOnly.error.message, /audit_listing/i);

  // Empty listings array
  const emptyListings = await analyzeNiche({ query: 'etsy wall art', listings: [] }, { charge });
  assert.equal(emptyListings.ok, false);
  assert.equal(emptyListings.error.code, 'NO_LISTINGS');

  // Invalid marketplace
  const badMarket = await analyzeNiche(
    {
      query: 'etsy wall art',
      marketplace: 'unknown_store',
      listings: [{ title: 'Printable Wall Art Bundle', price: 15, currency: 'USD' }],
    },
    { charge },
  );
  assert.equal(badMarket.ok, false);
  assert.equal(badMarket.error.code, 'INVALID_INPUT');

  assert.equal(charges.length, 0, 'invalid e-commerce inputs must produce zero charges');
});

// ---------- Patch #5: Store & MCP contract alignment ----------

test('Patch #5: valid Store and MCP examples produce equivalent results', async () => {
  const sampleInput = {
    query: 'etsy budget tracker',
    targetCostUsd: 1.5,
    marketplace: 'etsy',
    listings: [
      { title: 'Monthly Budget Tracker Spreadsheet Template Instant Download', price: 12, currency: 'USD', reviews: 140, rating: 4.9, tags: ['budget spreadsheet', 'finance planner'] },
      { title: 'Personal Budget Tracker Google Sheets Printable Bundle', price: 18, currency: 'USD', reviews: 85, rating: 4.8, tags: ['google sheets', 'expense tracker'] },
    ],
  };

  const storeActor = makeMockActor({
    async getInput() {
      return { mode: 'analyze_niche', ...sampleInput };
    },
  });

  const storeRes = await runEcomActor({ actor: storeActor });
  const mcpCharges = [];
  const mcpResp = await handleEcomMcp(
    {
      jsonrpc: '2.0',
      id: 42,
      method: 'tools/call',
      params: { name: 'analyze_niche', arguments: sampleInput },
    },
    {
      charge: async (eventName, count) => {
        mcpCharges.push({ eventName, count });
      },
    },
  );

  assert.equal(storeRes.ok, true);
  assert.equal(mcpResp.result.isError, false);
  assert.deepEqual(mcpResp.result.structuredContent, storeRes);
  assert.equal(storeActor.charges.length, 1);
  assert.equal(mcpCharges.length, 1);
});

test('Patch #5: unsupported or mixed currency combinations fail explicitly without billing', async () => {
  const charges = [];
  const charge = async (eventName, count) => charges.push({ eventName, count });

  const eurOnly = await analyzeNiche(
    {
      query: 'budget planner',
      listings: [{ title: 'Budget Planner Template Instant Download', price: 14, currency: 'EUR' }],
    },
    { charge },
  );
  assert.equal(eurOnly.ok, false);
  assert.equal(eurOnly.error.code, 'UNSUPPORTED_CURRENCY');

  const mixed = await analyzeNiche(
    {
      query: 'budget planner',
      listings: [
        { title: 'Budget Planner Template Instant Download', price: 14, currency: 'USD' },
        { title: 'Expense Tracker Spreadsheet Printable', price: 16, currency: 'GBP' },
      ],
    },
    { charge },
  );
  assert.equal(mixed.ok, false);
  assert.equal(mixed.error.code, 'UNSUPPORTED_CURRENCY');
  assert.equal(charges.length, 0);

  // Non-USD HTML in auditListing fails explicitly without billing
  const srv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html' });
    res.end('<html><head><title>Euro Template</title><meta property="product:price:amount" content="19.00"><meta property="product:price:currency" content="EUR"></head><body><h1>Euro Template</h1></body></html>');
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const { port } = srv.address();
  try {
    const auditRes = await auditListing(
      { listingUrl: `http://127.0.0.1:${port}/item`, marketplace: 'etsy' },
      { allowPrivateHosts: true, charge },
    );
    assert.equal(auditRes.ok, false);
    assert.equal(auditRes.error.code, 'UNSUPPORTED_CURRENCY');
    assert.equal(charges.length, 0);
  } finally {
    await new Promise((r) => srv.close(r));
  }

  // Incompatible currency comparison in pricing-changelog-diff-mcp diffSnapshots fails explicitly
  await assert.rejects(
    () =>
      diffSnapshots(
        {
          mode: 'pricing',
          content_hash: 'h1',
          structured_items: [{ name: 'Pro', monthly_price: 29, annual_price: null, currency: '$' }],
        },
        {
          mode: 'pricing',
          content_hash: 'h2',
          structured_items: [{ name: 'Pro', monthly_price: 29, annual_price: null, currency: '€' }],
        },
        { charge },
      ),
    /currency|incompatible/i,
  );
  assert.equal(charges.length, 0);
});

test('Patch #5: initialization notifications generate no JSON-RPC response body (null / HTTP 204)', async () => {
  const pricingNotif = await handlePricingMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(pricingNotif, null, 'pricing MCP must return null for notifications/initialized');

  const ecomNotif = await handleEcomMcp({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(ecomNotif, null, 'ecom MCP must return null for notifications/initialized');

  const httpSrv = createPricingHttpServer({ port: 0, host: '127.0.0.1' });
  const port = await httpSrv.start();
  try {
    const resp = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }),
    });
    assert.equal(resp.status, 204);
    const body = await resp.text();
    assert.equal(body, '');
  } finally {
    await httpSrv.stop();
  }
});

test('Patch #5: Store input_schema.json and listings/mcp_so_payload.md align on BYO USD listings and endpoints', () => {
  const schema = JSON.parse(
    fs.readFileSync(path.join(ROOT, 'actors/ecom-niche-intel-mcp/.actor/input_schema.json'), 'utf8'),
  );
  assert.doesNotMatch(schema.properties.listings.description, /^Optional\b/i);
  assert.match(schema.properties.listings.description, /required for analyze_niche/i);
  assert.match(schema.properties.listings.description, /USD/i);

  const payload = fs.readFileSync(path.join(ROOT, 'listings/mcp_so_payload.md'), 'utf8');
  assert.doesNotMatch(payload, /<apify-username>/);
  assert.doesNotMatch(payload, /BYO\/scraped listings/i);
  assert.match(payload, /https:\/\/techymaki--ecom-niche-intel-mcp\.apify\.actor\/mcp/);
  assert.match(payload, /https:\/\/techymaki--site-cro-auditor-mcp\.apify\.actor\/mcp/);
});
