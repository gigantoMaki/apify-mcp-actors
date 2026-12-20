# mcp.so Submission Payloads

Submit both servers to [mcp.so](https://mcp.so) once published on Apify Store.

## 1. Site CRO Auditor MCP (`site-cro-auditor-mcp`)
- **Name:** `Site CRO, SEO & Security Auditor MCP`
- **Slug:** `site-cro-auditor-mcp`
- **Category:** `Developer Tools`, `SEO & Marketing`, `Web Automation`
- **Tagline:** Deterministic live webpage CRO, technical SEO, CSP/HSTS security header, broken-link, and mobile-viewport auditor for AI coding & growth agents.
- **Pricing:** Pay-Per-Event via Apify Store (`$0.015` / audited page, `$0.002` / run start; no monthly subscription).
- **MCP Endpoint:** `https://techymaki--site-cro-auditor-mcp.apify.actor/mcp`
- **Tools Exposed:**
  - `audit_url` — Full CRO, meta/OG, security headers, CTA/form, mobile overflow, and up to 25 broken-link checks on a single public URL (SSRF-guarded).
  - `audit_batch` — Batch audit up to 10 public URLs with per-URL 0–100 scores, P0 blockers, and prioritized recommendations.
- **Quick Config:**
```json
{
  "mcpServers": {
    "site-cro-auditor": {
      "url": "https://techymaki--site-cro-auditor-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer ${APIFY_TOKEN}" }
    }
  }
}
```

## 2. E-Commerce Niche Intel MCP (`ecom-niche-intel-mcp`)
- **Name:** `E-Commerce Niche Margin & Keyword Gap Intel MCP`
- **Slug:** `ecom-niche-intel-mcp`
- **Category:** `E-Commerce`, `Analytics`, `Marketing`
- **Tagline:** Deterministic Etsy/Shopify price-band, net-margin (exact 6.5% + $0.20 + 3% + $0.25 Etsy fees), keyword-gap, and listing title-score intelligence for AI agents.
- **Pricing:** Pay-Per-Event via Apify Store (`$0.02` / niche report, `$0.01` / listing audit; no monthly subscription).
- **MCP Endpoint:** `https://techymaki--ecom-niche-intel-mcp.apify.actor/mcp`
- **Tools Exposed:**
  - `analyze_niche` — Computes P25/median/P75/recommended price, exact net margin after platform fees, ranked keyword gaps, and title score from BYO/structured USD `listings[]` (requires both `query` and non-empty `listings[]`).
  - `audit_listing` — Fetches and audits any public USD listing URL (SSRF-guarded) for pricing, net margin, title score, and optimization recommendations.
- **Quick Config:**
```json
{
  "mcpServers": {
    "ecom-niche-intel": {
      "url": "https://techymaki--ecom-niche-intel-mcp.apify.actor/mcp",
      "headers": { "Authorization": "Bearer ${APIFY_TOKEN}" }
    }
  }
}
```
