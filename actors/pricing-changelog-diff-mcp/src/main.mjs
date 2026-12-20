import { fileURLToPath } from 'node:url';
import {
  snapshotPage,
  diffSnapshots,
  batchCheckCompetitors,
} from './diff_engine.mjs';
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
  const charge = createSafeCharge(actor);
  await actor.init();

  await charge('actor_start', 1, { idempotencyKey: 'actor_start' });

  const isStandby =
    process.env.ACTOR_META_ORIGIN === 'STANDBY' ||
    Boolean(process.env.MCP_HTTP_PORT);

  if (isStandby) {
    const mcpServer = createMcpHttpServer({ charge });
    const boundPort = await mcpServer.start();
    console.log(`pricing-changelog-diff-mcp listening on port ${boundPort} (STANDBY/MCP mode)`);
    return { mode: 'standby', port: boundPort, server: mcpServer };
  }

  const input = (await actor.getInput()) || {};
  const mode = input.mode || 'snapshot_page';
  const timeoutMs = input.timeoutMs || 10_000;

  let result;
  if (mode === 'diff_snapshots') {
    result = await diffSnapshots(
      input.previousSnapshot,
      input.currentUrlOrSnapshot || input.url,
      { charge, timeoutMs, mode: input.pageMode || 'auto' }
    );
  } else if (mode === 'batch_check_competitors') {
    result = await batchCheckCompetitors(input.targets, { charge, timeoutMs });
  } else {
    result = await snapshotPage(input.url, input.pageMode || 'auto', { charge, timeoutMs });
  }

  await actor.pushData(result);
  await actor.exit();
  return result;
}

const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  runActor().catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
