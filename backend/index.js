'use strict';
/**
 * "Deplao Connect AI": Deplao app (runtime local) that serves Deplao's AI features from the ChatGPT, Claude Code or
 * Google Antigravity plan the user already has, with a monitoring page.
 *
 *  - aiProviders.{chatgpt,claude,antigravity,gia-lap}: Deplao sends every turn of an assistant on these providers here.
 *  - commands: what the app's page calls with deplao.backend.call (docs/CONTRACTS.md).
 * Everything goes through one Engine (lib/engine.js), created on first use.
 */
const os = require('node:os');
const path = require('node:path');
const { Engine } = require('./lib/engine');
const { CskhRuntime } = require('./lib/cskh/runtime');
const { commands } = require('./lib/commands');
const { refreshLanguage } = require('./lib/t');

let engine = null;
let starting = null;

function dataDirOf(ctx) {
  return (ctx && ctx.dataDir) || process.env.DEPLAO_PLUGIN_DATA_DIR || path.join(os.tmpdir(), 'deplao-aitrenmay');
}

function ensureEngine(ctx) {
  if (engine) return Promise.resolve(engine);
  if (!starting) {
    starting = (async () => {
      const next = new Engine({ dataDir: dataDirOf(ctx), deplao: ctx && ctx.deplao });
      await next.init();
      // Support groups: own assistants, bindings, message events.
      next.cskh = new CskhRuntime({ engine: next, deplao: ctx && ctx.deplao, dataDir: dataDirOf(ctx) });
      await next.cskh.init();
      engine = next;
      return next;
    })().catch(err => {
      starting = null;
      throw err;
    });
  }
  return starting;
}

function provider(id) {
  return {
    async complete(req, ctx) {
      return (await ensureEngine(ctx)).complete(id, req);
    },
    async status(ctx) {
      return (await ensureEngine(ctx)).statusForDeplao(id);
    },
    async models(ctx) {
      return (await ensureEngine(ctx)).models(id);
    },
  };
}

/** @type {import('@deplao/plugin-sdk').PluginBackend} */
module.exports = {
  async activate(ctx) {
    await refreshLanguage(ctx && ctx.deplao, { force: true });
    await ensureEngine(ctx);
  },

  async deactivate() {
    const current = engine;
    engine = null;
    starting = null;
    if (current) {
      if (current.cskh) current.cskh.close();
      await current.close();
    }
  },

  aiProviders: {
    chatgpt: provider('chatgpt'),
    claude: provider('claude'),
    antigravity: provider('antigravity'),
    'gia-lap': provider('gia-lap'),
  },

  commands: Object.fromEntries(Object.entries(commands).map(([name, fn]) => [
    name,
    async (params, ctx) => {
      // The page reloads after a language change, so its calls also pick up the new language.
      await refreshLanguage(ctx && ctx.deplao);
      return fn(await ensureEngine(ctx), params && typeof params === 'object' && !Array.isArray(params) ? params : {}, ctx);
    },
  ])),
};
