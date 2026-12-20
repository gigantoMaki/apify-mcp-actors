# Competitor Pricing & Changelog Diff Monitor MCP

Deterministic, lightweight HTTP monitoring for SaaS pricing pages and product changelogs — exposed as both a **Pay-Per-Event Apify Actor** and a **Streamable HTTP Model Context Protocol (MCP) server** (`https://techymaki--pricing-changelog-diff-mcp.apify.actor/mcp`).

Zero headless browser overhead, built-in SSRF protection, and clean JSON diffs ready for Claude Desktop, Cursor, n8n, Slack, and automated RevOps/PMM pipelines.

## MCP Tools

1. **`snapshot_page(url, mode)`** — Fetches a public pricing or changelog URL (`pricing | changelog | auto`), strips dynamic nonces, timestamps, and boilerplate nav/footer, and returns a deterministic SHA-256 `content_hash`, `structured_items` (pricing tiers or release entries), and `normalized_text`.
2. **`diff_snapshots(previous_snapshot, current_url_or_snapshot)`** — Compares a baseline snapshot against a live URL or newer snapshot and returns `price_changes` (`tier`, `old_price`, `new_price`, `delta_pct`), `added_tiers_or_entries`, `removed_tiers_or_entries`, `change_severity` (`none | minor | major_pricing | new_release`), and an executive `summary`.
3. **`batch_check_competitors(targets)`** — Checks up to 10 competitor URLs with bounded concurrency and SSRF guards, returning only changed targets ranked by severity score.

## Pay-Per-Event Pricing

- `actor_start`: **$0.002**
- `snapshot_page`: **$0.015**
- `diff_check`: **$0.025**

SSRF-blocked or invalid URLs are rejected immediately with **$0 charged**.

## Connect via MCP (Streamable HTTP)

```json
{
  "mcpServers": {
    "pricing-changelog-diff": {
      "type": "streamable-http",
      "url": "https://techymaki--pricing-changelog-diff-mcp.apify.actor/mcp"
    }
  }
}
```

## Custom Competitor Watchdogs & n8n/Slack Webhooks

Need a bespoke multi-competitor pricing radar with scheduled alerts routed directly into Slack, HubSpot, or n8n? Reach out via our Apify profile for custom webhook retainers and managed competitive intelligence pipelines.
