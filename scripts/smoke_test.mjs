import http from 'node:http';
import { auditUrl } from '../actors/site-cro-auditor-mcp/src/auditor.mjs';
import { auditListing } from '../actors/ecom-niche-intel-mcp/src/analyzer.mjs';

const srv = http.createServer((req, res) => {
  if (req.url === '/landing') {
    res.writeHead(200, {
      'Content-Type': 'text/html; charset=utf-8',
      'Content-Security-Policy': "default-src 'self'",
      'X-Frame-Options': 'DENY',
      'Strict-Transport-Security': 'max-age=31536000',
    });
    res.end(`<!doctype html>
<html>
<head>
  <title>Smoke Test SaaS Landing Page — Convert Visitors</title>
  <meta name="description" content="Deterministic CRO and technical SEO audit smoke test fixture for verifying live local JSON output." />
  <link rel="canonical" href="https://example.com/landing" />
  <meta property="og:image" content="https://example.com/og.png" />
</head>
<body>
  <h1>Convert Visitors Faster</h1>
  <a href="/ok" class="cta">Start Free Trial</a>
  <a href="/missing">Broken Link</a>
  <form><button type="submit">Get Started</button></form>
</body>
</html>`);
    return;
  }
  if (req.url === '/ok') {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ok');
    return;
  }
  if (req.url === '/product') {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end(`<!doctype html>
<html>
<head>
  <title>2026 Minimalist Budget Spreadsheet Template for Google Sheets Instant Download</title>
  <meta property="product:price:amount" content="16.00" />
  <meta property="product:price:currency" content="USD" />
  <meta name="keywords" content="budget spreadsheet, google sheets, finance tracker, instant download" />
</head>
<body>
  <h1>Budget Spreadsheet</h1>
  <p>$16.00 - 94 reviews (4.9 stars)</p>
</body>
</html>`);
    return;
  }
  res.writeHead(404, { 'Content-Type': 'text/plain' });
  res.end('Not Found');
});

await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
const { port } = srv.address();

try {
  const cro = await auditUrl(
    { url: `http://127.0.0.1:${port}/landing`, checkLinks: true },
    { allowPrivateHosts: true, forceHttpFallback: true },
  );
  const ecom = await auditListing(
    { listingUrl: `http://127.0.0.1:${port}/product`, targetCostUsd: 2.0, marketplace: 'etsy' },
    { allowPrivateHosts: true },
  );

  console.log('=== SMOKE_CRO ===');
  console.log(JSON.stringify(cro, null, 2));
  console.log('=== SMOKE_ECOM ===');
  console.log(JSON.stringify(ecom, null, 2));

  if (!cro.ok || !ecom.ok) {
    process.exitCode = 1;
  }
} finally {
  await new Promise((resolve) => srv.close(resolve));
}
