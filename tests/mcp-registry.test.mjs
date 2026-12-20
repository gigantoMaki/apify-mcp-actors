import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const EXPECTED_SCHEMA = 'https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json';
const EXPECTED_REPO_URL = 'https://github.com/gigantoMaki/apify-mcp-actors';

const EXPECTED_ACTORS = [
  {
    dir: 'actors/site-cro-auditor-mcp',
    name: 'io.github.gigantoMaki/site-cro-auditor-mcp',
    title: 'Site CRO, SEO & Security Auditor MCP',
    version: '1.0.0',
    websiteUrl: 'https://apify.com/techymaki/site-cro-auditor-mcp',
    remoteUrl: 'https://techymaki--site-cro-auditor-mcp.apify.actor/mcp',
  },
  {
    dir: 'actors/ecom-niche-intel-mcp',
    name: 'io.github.gigantoMaki/ecom-niche-intel-mcp',
    title: 'E-Commerce Niche Margin & Keyword Gap Intel MCP',
    version: '1.0.0',
    websiteUrl: 'https://apify.com/techymaki/ecom-niche-intel-mcp',
    remoteUrl: 'https://techymaki--ecom-niche-intel-mcp.apify.actor/mcp',
  },
  {
    dir: 'actors/pricing-changelog-diff-mcp',
    name: 'io.github.gigantoMaki/pricing-changelog-diff-mcp',
    title: 'Competitor Pricing & Changelog Diff Monitor MCP',
    version: '1.0.0',
    websiteUrl: 'https://apify.com/techymaki/pricing-changelog-diff-mcp',
    remoteUrl: 'https://techymaki--pricing-changelog-diff-mcp.apify.actor/mcp',
  },
];

for (const spec of EXPECTED_ACTORS) {
  test(`${spec.dir}/server.json conforms to Official MCP Registry 2025-12-11 schema`, () => {
    const filePath = path.join(REPO_ROOT, spec.dir, 'server.json');
    assert.ok(fs.existsSync(filePath), `Missing ${filePath}`);

    const data = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.equal(data.$schema, EXPECTED_SCHEMA);
    assert.equal(data.name, spec.name);
    assert.match(data.name, /^io\.github\.gigantoMaki\/[a-zA-Z0-9._-]+$/);
    assert.equal(data.title, spec.title);
    assert.ok(typeof data.title === 'string' && data.title.length >= 1 && data.title.length <= 100);
    assert.ok(
      typeof data.description === 'string' && data.description.length >= 1 && data.description.length <= 100,
      `description must be 1..100 chars, got ${data.description?.length}`
    );
    assert.equal(data.version, spec.version);
    assert.equal(data.websiteUrl, spec.websiteUrl);

    assert.deepEqual(data.repository, {
      url: EXPECTED_REPO_URL,
      source: 'github',
      subfolder: spec.dir,
    });

    assert.ok(Array.isArray(data.remotes) && data.remotes.length >= 1);
    assert.deepEqual(data.remotes[0], {
      type: 'streamable-http',
      url: spec.remoteUrl,
    });
  });
}

test('.github/workflows/publish-mcp-registry.yml wires GitHub Actions OIDC publishing for both actors', () => {
  const wfPath = path.join(REPO_ROOT, '.github/workflows/publish-mcp-registry.yml');
  assert.ok(fs.existsSync(wfPath), `Missing ${wfPath}`);

  const yml = fs.readFileSync(wfPath, 'utf8');
  assert.match(yml, /\bworkflow_dispatch\s*:/);
  assert.match(yml, /\bid-token\s*:\s*write\b/);
  assert.match(yml, /\bcontents\s*:\s*read\b/);
  assert.match(yml, /https:\/\/github\.com\/modelcontextprotocol\/registry\/releases\/latest\/download\/mcp-publisher_linux_amd64\.tar\.gz/);
  assert.match(yml, /mcp-publisher\s+login\s+github-oidc/);
  assert.match(yml, /actors\/site-cro-auditor-mcp/);
  assert.match(yml, /actors\/ecom-niche-intel-mcp/);
  assert.match(yml, /actors\/pricing-changelog-diff-mcp/);
  assert.match(yml, /mcp-publisher\s+publish\s+--skip-existing/);
  const publishMatches = yml.match(/mcp-publisher\s+publish\b[^\n]*/g) || [];
  assert.equal(publishMatches.length, EXPECTED_ACTORS.length);
  for (const line of publishMatches) {
    assert.match(line, /--skip-existing/, `Expected --skip-existing in: ${line}`);
  }
});
