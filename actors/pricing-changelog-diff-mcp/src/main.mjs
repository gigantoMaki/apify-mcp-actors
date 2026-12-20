import { fileURLToPath } from 'node:url';
import {
  snapshotPage,
  diffSnapshots,
  batchCheckCompetitors,
} from './diff_engine.mjs';
import { createMcpHttpServer } from './mcp_server.mjs';

async function loadApifyActor() {
  try {
    const mod = await import('apify');
    return mod.Actor;
  } catch {
    return {
      async init() {},
      async getInput() {
        return {};
      },
      async pushData(item) {
        console.log(JSON.stringify(item, null, 2));
      },
      async charge() {},
      async exit() {},
    };
  }
}

export async function runActor(options = {}) {
  const actor = options.actor || (await loadApifyActor());
  await actor.init();

  const charge = async (eventName, count = 1) => {
    if (typeof actor.charge === 'function') {
      try {
        await actor.charge({ eventName, count });
      } catch {
        // Ignore local/non-PPE charge errors outside Apify cloud
      }
    }
  };

  await charge('actor_start', 1);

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
