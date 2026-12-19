# E-Commerce Niche Intel MCP (`ecom-niche-intel-mcp`)

Structured e-commerce and marketplace listing auditor + niche pricing, net-margin, and keyword-gap intelligence exposed both as a **Pay-Per-Event Apify Actor** and an **MCP Server** (`analyze_niche`, `audit_listing`).

## Features
- **Deterministic Pricing & Margin Engine:** Computes `min`, `p25`, `median`, `p75`, `max`, and `recommendedPriceUsd` plus exact net profit and net margin % using explicit marketplace fee schedules:
  - **Etsy:** `6.5%` transaction + `$0.20` listing + `3% + $0.25` payment processing
  - **Shopify:** `2.9% + $0.30` payment processing
  - **Generic:** `3.0%` fee
- **Keyword Gap Ranking:** Scores under-saturated, high-demand tags and title bigrams (`opportunityScore` 1–100) weighted by review volume and rating.
- **BYO Data + SSRF-Guarded Live Listing Audit:** Supports deterministic offline/BYO `listings[]` arrays (zero scraping blocks) and SSRF-hardened `audit_listing` URL audits.

## Pay-Per-Event Pricing
| Event | Price (USD) | Trigger |
|---|---:|---|
| `niche_report` | `$0.02` | Per `analyze_niche` report |
| `listing_audit` | `$0.01` | Per valid `audit_listing` URL audit |

## MCP Tools
- `analyze_niche`: Multi-listing niche pricing, margin, keyword gap, and title score analysis.
- `audit_listing`: Single public listing URL extraction, fee/margin math, title score, and recommendations.

## Quick MCP Config (Claude / Cursor / Windsurf / Codex)
```json
{
  "mcpServers": {
    "ecom-niche-intel": {
      "url": "https://<your-apify-username>--ecom-niche-intel-mcp.apify.actor/mcp",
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
