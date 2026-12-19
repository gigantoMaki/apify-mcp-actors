# Site CRO Auditor MCP (`site-cro-auditor-mcp`)

Deterministic live webpage CRO, technical SEO, security header (CSP/HSTS/X-Frame-Options), broken-link, console-error, and mobile/desktop viewport auditor exposed both as a **Pay-Per-Event Apify Actor** and an **MCP Server** (`audit_url`, `audit_batch`).

## Features
- **SSRF-Hardened by Default:** Blocks `localhost`, `127.0.0.0/8`, `10.0.0.0/8`, `169.254.169.254`, `172.16.0.0/12`, `192.168.0.0/16`, `::1`, IPv4-mapped IPv6, DNS-rebinding to private IPs, and private redirect hops—returning structured `INVALID_URL` without charging `audit_page`.
- **Dual Engine:** Full headless Chromium Playwright audit (`1440x900` desktop + `390x844` mobile overflow + console/page errors) with automatic `http_fallback` mode in constrained environments.
- **0–100 Deterministic CRO Rubric:** Scores HTTP health, `<title>`/meta description length, H1 uniqueness, canonical/OG image, HTTPS/CSP/X-Frame-Options/HSTS, above-the-fold CTA presence, mobile overflow, broken links (up to 25 unique links, 5s timeout), and runtime errors.

## Pay-Per-Event Pricing
| Event | Price (USD) | Trigger |
|---|---:|---|
| `actor_start` | `$0.002` | Once per Actor run / Standby MCP start |
| `audit_page` | `$0.015` | Per valid URL audited (never charged on `INVALID_URL`) |

## MCP Tools
- `audit_url`: Audit a single public URL (`url`, `viewports`, `checkLinks`, `timeoutMs`).
- `audit_batch`: Audit up to 10 public URLs in one call (`urls`, `viewports`, `checkLinks`, `timeoutMs`).

## Quick MCP Config (Claude / Cursor / Windsurf / Codex)
```json
{
  "mcpServers": {
    "site-cro-auditor": {
      "url": "https://<your-apify-username>--site-cro-auditor-mcp.apify.actor/mcp",
      "headers": {
        "Authorization": "Bearer ${APIFY_TOKEN}"
      }
    }
  }
}
```

## Local Testing
```bash
npm test
```
