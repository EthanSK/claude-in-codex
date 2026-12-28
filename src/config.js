// Shared model routes and local configuration for the bridge server and installer.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export const BRIDGE_HOME =
  process.env.CODEX_CLAUDE_BRIDGE_HOME || path.join(os.homedir(), '.codex-claude-bridge');

// Codex treats a base URL ending in /backend-api/codex as the ChatGPT backend,
// which keeps every GPT feature (remote compaction, model catalog, etc.) on.
export const BASE_PATH = '/backend-api/codex';

function readUserConfig() {
  try {
    const user = JSON.parse(fs.readFileSync(path.join(BRIDGE_HOME, 'config.json'), 'utf8'));
    if (!user || typeof user !== 'object' || Array.isArray(user)) throw new Error('Expected a configuration object');
    return user;
  } catch (error) {
    if (error.code === 'ENOENT') return {};
    throw error;
  }
}

function modelsFromConfig(user) {
  const configured = user.models === undefined ? JSON.parse(fs.readFileSync(new URL('./models.json', import.meta.url), 'utf8')) : user.models;
  const hasProviderOverride = user.antigravityModels !== undefined;
  const antigravityModels = hasProviderOverride ? user.antigravityModels : [];
  if (!Array.isArray(configured) || !Array.isArray(antigravityModels)) throw new Error('Expected a model list');
  // The old Gemini opt-in remains an explicit provider override, including an
  // empty list. New installs use the shipped routes without a JSON setup step.
  const base = user.models === undefined && hasProviderOverride
    ? configured.filter((model) => !model.antigravityModel) : configured;
  const models = [...base, ...antigravityModels];
  const slugs = new Set();
  for (const model of models) {
    if (!model || ['slug', 'displayName'].some((key) => typeof model[key] !== 'string' || !model[key].trim()) || slugs.has(model.slug)) {
      throw new Error('Each model needs a unique slug and displayName');
    }
    const providers = ['claudeModel', 'antigravityModel'].filter((key) => model[key] !== undefined);
    if (providers.length !== 1 || typeof model[providers[0]] !== 'string' || !model[providers[0]].trim()) {
      throw new Error('Each model needs exactly one claudeModel or antigravityModel');
    }
    if (model.antigravityModel && model.defaultEffort && !['low', 'medium', 'high', 'xhigh'].includes(model.defaultEffort)) {
      throw new Error('Antigravity defaultEffort must be low, medium, high or xhigh');
    }
    if (model.hidden !== undefined && typeof model.hidden !== 'boolean') throw new Error('Model hidden must be a boolean');
    slugs.add(model.slug);
  }
  return models;
}

/** Reads model data again without applying unrelated service settings to active work. */
export function loadModels() {
  return modelsFromConfig(readUserConfig());
}

// Reuse Codex's installed computer-use server only when the user enabled that plugin.
export function findCodexComputerUseMcpConfig(codexHome = process.env.CODEX_HOME || path.join(os.homedir(), '.codex')) {
  let enabled = false;
  try {
    let inPluginSection = false;
    for (const line of fs.readFileSync(path.join(codexHome, 'config.toml'), 'utf8').split('\n')) {
      const trimmed = line.trim();
      if (trimmed.startsWith('[')) {
        inPluginSection = trimmed === '[plugins."unified-computer-use@openai-bundled"]';
      } else if (inPluginSection && /^enabled\s*=\s*true(?:\s*(?:#.*)?)?$/.test(trimmed)) {
        enabled = true;
      } else if (inPluginSection && /^enabled\s*=\s*false(?:\s*(?:#.*)?)?$/.test(trimmed)) {
        enabled = false;
      }
    }
  } catch {
    return null;
  }
  if (!enabled) return null;

  const cache = path.join(codexHome, 'plugins', 'cache', 'openai-bundled', 'unified-computer-use');
  try {
    const versions = fs.readdirSync(cache).sort((a, b) => b.localeCompare(a, undefined, { numeric: true }));
    for (const version of versions) {
      const config = path.join(cache, version, '.mcp.json');
      if (fs.existsSync(config)) return config;
    }
  } catch {
    return null;
  }
  return null;
}

export const DEFAULTS = {
  host: '127.0.0.1',
  port: 18787,
  // Optional dedicated local credential, independent of OpenAI authorization.
  localAuthToken: null,
  // Opt in to executing tools only via Codex's permission-controlled runtime.
  codexOnlyTools: false,
  // Where GPT traffic is forwarded, unchanged.
  upstream: 'https://chatgpt.com/backend-api/codex',
  // Absolute path is best when running under launchd (PATH is minimal there).
  claudePath: 'claude',
  antigravityPath: 'agy', // The installer supplies normal CLI locations on PATH, including a later install.
  // Models added to Codex's picker. Provider model IDs are kept separate from picker slugs.
  // Every displayName includes the model version (e.g. "Fable 5.2", not "Fable"), so
  // the picker always shows exactly which model a chat runs on.
  models: modelsFromConfig({}), // JSON data can change during use; keep older entries there for chats that must survive future service restarts too.
  // Keep selected upstream models usable in existing chats while omitting them from the picker.
  hiddenModels: [],
  // Codex sandbox_mode -> Claude Code permission mode.
  permissionModes: {
    'danger-full-access': 'bypassPermissions',
    'workspace-write': 'acceptEdits',
    'read-only': 'dontAsk',
  },
  defaultPermissionMode: 'acceptEdits',
  // Context window advertised to Codex until Claude Code reports the real one.
  defaultContextWindow: 200000,
  historyTokenBudget: 100000, // Estimated retained-history tokens, reduced to leave room for the rest of the model input and reply. — GPT-6.1 Sol
  // GPT model used for Codex housekeeping requests (titles, summaries) made while a
  // Claude model is selected. null = highest-priority GPT model in the catalog.
  fallbackModel: null,
  // Extra text appended to Claude Code's system prompt for every bridged turn.
  extraSystemPrompt: '',
  // Claude can use the same app-backed browser and desktop MCP server as Codex.
  codexComputerUseMcpConfig: findCodexComputerUseMcpConfig(),
  // Seconds between keep-alive events while Claude works silently.
  keepAliveSeconds: 15,
  // Set to a directory to dump sanitized request bodies for debugging.
  debugDumpDir: null,
  logLevel: 'info',
};

export function loadConfig() {
  // Missing configuration is handled by readUserConfig. A corrupt or unreadable
  // file must not reset a user's authentication or tool-isolation preferences.
  let user;
  try {
    user = readUserConfig();
  } catch {
    // JSON parse errors may contain fragments of the file, including credentials.
    throw new Error(`[bridge] could not read valid configuration at ${path.join(BRIDGE_HOME, 'config.json')}`);
  }
  const config = {
    ...DEFAULTS,
    ...user,
    models: modelsFromConfig(user),
    permissionModes: { ...DEFAULTS.permissionModes, ...(user.permissionModes || {}) },
  };
  if (Object.hasOwn(process.env, 'CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN')) config.localAuthToken = process.env.CODEX_CLAUDE_BRIDGE_LOCAL_TOKEN;
  if (process.env.CODEX_CLAUDE_BRIDGE_PORT) config.port = Number(process.env.CODEX_CLAUDE_BRIDGE_PORT);
  if (process.env.CODEX_CLAUDE_BRIDGE_UPSTREAM) config.upstream = process.env.CODEX_CLAUDE_BRIDGE_UPSTREAM;
  if (process.env.CODEX_CLAUDE_BRIDGE_CLAUDE) config.claudePath = process.env.CODEX_CLAUDE_BRIDGE_CLAUDE;
  config.upstream = config.upstream.replace(/\/+$/, '');
  return config;
}
