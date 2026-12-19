import { pathToFileURL } from 'node:url';
import { analyzeNiche, auditListing } from './analyzer.mjs';
import { createMcpHttpServer } from './mcp_server.mjs';

async function loadApifyActor() {
  try {
    const mod = await import('apify');
    return mod.Actor;
  } catch {
    return {
      init: async () => {},
      getInput: async () => {
        if (process.env.APIFY_INPUT_JSON) {
          return JSON.parse(process.env.APIFY_INPUT_JSON);
        }
        return {};
      },
      charge: async () => {},
      pushData: async () => {},
      exit: async () => {},
    };
  }
}

export async function runActor(options = {}) {
  const actor = options.actor || (await loadApifyActor());
  const analyzerOptions = options.analyzerOptions || {};

  await actor.init();

  const charge = async (eventName, count = 1) => {
    if (typeof actor.charge === 'function') {
      await actor.charge({ eventName, count });
    }
  };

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
