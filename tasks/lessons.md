# Lessons — apify-mcp-actors

## 2026-12-20 — T-0362 (Codex T-0360 P0 #1 & P1 #5: Fail-Closed PPE Billing + Store/MCP Contracts)
- **Never fall back to a no-op Actor stub in production**: `loadApifyActor()` must fail closed when `import('apify')` fails; substitute Actors are allowed only via explicit `options.actor` injection in local tests.
- **Never swallow `Actor.charge()` errors or refusal payloads**: `createSafeCharge(actor)` must reject missing `actor.charge`, propagate thrown errors, reject `{ eventChargeLimitReached: true }` / `{ ok: false }` / `chargedCount < count`, and guard uncertain retries by `idempotencyKey` so blind retries never double-charge.
- **Keep Store `input_schema.json`, MCP schemas, and published examples aligned**: `analyze_niche` requires BYO USD `listings[]` (never describe it as "Optional" or "scraped listings"), must reject non-USD/mixed currencies with `UNSUPPORTED_CURRENCY` and 0 charges, and `diffSnapshots` must reject incompatible tier currencies before charging.
- **MCP notifications must return no JSON-RPC response body**: `notifications/initialized` (and all `notifications/*`) must return `null` from `handleMcpRequest` and HTTP `204` with an empty body from Streamable HTTP servers.
