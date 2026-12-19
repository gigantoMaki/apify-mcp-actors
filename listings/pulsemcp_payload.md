# PulseMCP Submission Payloads

Submit both servers to [PulseMCP](https://www.pulsemcp.com) (and Glama / Official MCP Registry) once published on Apify Store.

## Entry 1: `site-cro-auditor-mcp`
- **Server Name:** Site CRO Auditor MCP
- **Package / Hosting:** Hosted Standby MCP Server on Apify Store (`site-cro-auditor-mcp`)
- **Short Description:** Audit any public landing page for conversion rate optimization (CRO), technical SEO, security headers (CSP/HSTS/X-Frame-Options), broken links, console errors, and mobile overflow—with a deterministic 0–100 score and P0 blockers.
- **Key Differentiators:**
  - Strict SSRF protection (blocks private IPv4/IPv6, cloud metadata `169.254.169.254`, DNS rebinding, and private redirect hops) without charging on rejected URLs.
  - Playwright Chromium desktop (`1440x900`) + mobile (`390x844`) inspection with automatic `http_fallback`.
  - Pay-per-event pricing (`$0.015/page`)—zero monthly commitment for Cursor, Claude, Windsurf, Codex, and n8n agents.
- **Primary Tools:** `audit_url`, `audit_batch`

## Entry 2: `ecom-niche-intel-mcp`
- **Server Name:** E-Commerce Niche Intel MCP
- **Package / Hosting:** Hosted Standby MCP Server on Apify Store (`ecom-niche-intel-mcp`)
- **Short Description:** Compute exact Etsy/Shopify net margins, P25–P75 price bands, under-saturated keyword gaps, and 0–100 listing title scores for e-commerce sellers and growth agents.
- **Key Differentiators:**
  - Explicit Etsy fee engine (`6.5%` txn + `$0.20` listing + `3% + $0.25` payment), plus Shopify (`2.9% + $0.30`) and generic (`3%`) rails.
  - Supports deterministic BYO `listings[]` input (immune to marketplace scraping blocks) as well as SSRF-guarded live `audit_listing` URL audits.
  - Pay-per-event pricing (`$0.02/niche_report`, `$0.01/listing_audit`).
- **Primary Tools:** `analyze_niche`, `audit_listing`
