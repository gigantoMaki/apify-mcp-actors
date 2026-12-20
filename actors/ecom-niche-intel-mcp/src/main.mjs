import { pathToFileURL } from 'node:url';
import { analyzeNiche, auditListing } from './analyzer.mjs';
import { createMcpHttpServer } from './mcp_server.mjs';

async function loadApifyActor(importApify = () => import('apify')) {
  let mod;
  try {
    mod = await importApify();
  } catch (err) {
    throw new Error(
      `Apify SDK import failed; refusing to start without production Actor/billing: ${err instanceof Error ? err.message : String(err)}`
    );
  }
  if (!mod || !mod.Actor) {
    throw new Error('Apify SDK did not export Actor; refusing to start without production billing.');
  }
  return mod.Actor;
}

export function createSafeCharge(actor) {
  if (!actor || typeof actor.charge !== 'function') {
    throw new Error('Billing unavailable: Actor.charge is required in production.');
  }
  const settledKeys = new Set();
  const uncertainKeys = new Set();

  return async (eventName, count = 1, opts = {}) => {
    const key = opts && opts.idempotencyKey ? String(opts.idempotencyKey) : null;
    if (key && settledKeys.has(key)) {
      return { chargedCount: 0, deduplicated: true };
    }
    if (key && uncertainKeys.has(key)) {
      const err = new Error(
        `BILLING_RETRY_UNCERTAIN: previous charge for "${eventName}" (${key}) had an uncertain outcome; reconcile billing before retrying to avoid duplicate charges.`
      );
      err.code = 'BILLING_RETRY_UNCERTAIN';
      err.isBillingError = true;
      throw err;
    }

    let res;
    try {
      res = await actor.charge({ eventName, count });
    } catch (cause) {
      if (key) uncertainKeys.add(key);
      const err = new Error(
        `BILLING_CHARGE_FAILED: charge for "${eventName}" failed: ${cause instanceof Error ? cause.message : String(cause)}`
      );
      err.code = 'BILLING_CHARGE_FAILED';
      err.isBillingError = true;
      err.cause = cause;
      throw err;
    }

    if (
      res &&
      (res.eventChargeLimitReached === true ||
        res.ok === false ||
        (count > 0 && typeof res.chargedCount === 'number' && res.chargedCount < count))
    ) {
      const err = new Error(
        `BILLING_LIMIT_REACHED: charge for "${eventName}" was refused (chargedCount=${res.chargedCount ?? 0}, limitReached=${Boolean(res.eventChargeLimitReached)}).`
      );
      err.code = 'BILLING_LIMIT_REACHED';
      err.isBillingError = true;
      throw err;
    }

    if (key) settledKeys.add(key);
    return res;
  };
}

export async function runActor(options = {}) {
  const actor = options.actor || (await loadApifyActor(options.importApify));
  const analyzerOptions = options.analyzerOptions || {};
  const charge = createSafeCharge(actor);

  await actor.init();

  if (process.env.ACTOR_META_ORIGIN === 'STANDBY' || process.env.MCP_HTTP_PORT) {
    const port = Number(process.env.ACTOR_STANDBY_PORT || process.env.MCP_HTTP_PORT || 8080);
    const server = createMcpHttpServer({ ...analyzerOptions, charge });
    await new Promise((resolve) => server.listen(port, '0.0.0.0', resolve));
    return { ok: true, mode: 'standby_mcp', port, server };
  }

  const input = (await actor.getInput()) || {};
  const mode = input.mode;

  let result;
  if (mode === 'analyze_niche') {
    result = await analyzeNiche(input, { ...analyzerOptions, charge });
  } else if (mode === 'audit_listing') {
    result = await auditListing(input, { ...analyzerOptions, charge });
  } else {
    result = {
      ok: false,
      error: { code: 'INVALID_INPUT', message: 'mode must be "analyze_niche" or "audit_listing".' },
    };
  }

  await actor.pushData(result);
  await actor.exit();
  return result;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runActor()
    .then((res) => {
      if (res && res.mode !== 'standby_mcp') {
        console.log(JSON.stringify(res, null, 2));
      }
    })
    .catch((err) => {
      console.error(err);
      process.exitCode = 1;
    });
}
