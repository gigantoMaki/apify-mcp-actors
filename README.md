# Apify Pay-Per-Event B2B MCP Actors

Two production-ready, SSRF-hardened **Pay-Per-Event Apify Actors & MCP Servers** designed for AI coding/growth agents (Claude, Cursor, Windsurf, Codex, n8n), SaaS founders, agencies, and Etsy/e-commerce sellers.

## Included Actors
1. **`actors/site-cro-auditor-mcp`** — Live webpage CRO, technical SEO, CSP/HSTS/X-Frame-Options security headers, broken links (up to 25, 5s timeout), console/page errors, and desktop/mobile viewport auditor (`audit_url`, `audit_batch`).
   - Pricing: `actor_start` `$0.002` + `audit_page` `$0.015`.
2. **`actors/ecom-niche-intel-mcp`** — E-commerce listing auditor & niche pricing, exact Etsy/Shopify/generic net-margin calculator, ranked keyword-gap finder, and title scorer (`analyze_niche`, `audit_listing`).
   - Pricing: `niche_report` `$0.02` + `listing_audit` `$0.01`.

## Local Verification (Zero External Network Flake)
```bash
npm --prefix actors/site-cro-auditor-mcp test
npm --prefix actors/ecom-niche-intel-mcp test
```

## Publish to Apify Store (Signed-in Chrome `Default` Profile or CLI)
### Option A — Apify Console (Signed-in Chrome `Default`)
1. Open `https://console.apify.com/actors` in Chrome `Default`.
2. Click **Create new** -> **Link Git repository** (or upload folder zip) for `actors/site-cro-auditor-mcp` and `actors/ecom-niche-intel-mcp`.
3. In each Actor's **Monetization** tab, select **Pay per event** and copy the exact event names & USD prices from `.actor/pay_per_event.json`.
4. Enable **Standby mode** (`usesStandbyMode: true` is already set in `.actor/actor.json`) so `/mcp` serves JSON-RPC 2.0 MCP traffic directly.
5. Publish to Apify Store, then submit both endpoints to `mcp.so` and `PulseMCP` using `listings/mcp_so_payload.md` and `listings/pulsemcp_payload.md`.

### Option B — Apify CLI (once `npm i -g apify-cli` is installed)
```bash
cd actors/site-cro-auditor-mcp && apify push
cd ../ecom-niche-intel-mcp && apify push
```
