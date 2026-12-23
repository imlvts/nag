import { validTz, parseCron } from './time.js';

// Only overrides are stored in nag-db/config.json.
export const DEFAULTS = {
  timezone: 'UTC',
  activeHost: null,          // the one machine that runs the bots; others stand by
  paused: false,             // true = no nags and no scheduled agent runs; chat still works
  agent: {
    provider: 'claude',      // claude | codex
    claudeModel: 'sonnet',
    codexModel: null,        // null = codex's own default
    timeoutSec: 300,
    maxUsdPerRun: 1,         // claude only
    tools: [],               // extra claude tools for chat, e.g. ["WebSearch"]
  },
  code: { claudeModel: 'opus', codexModel: null, timeoutSec: 3600, maxUsdPerRun: 10 }, // self-changes
  review: { cron: '0 10 * * *' },
  quietHours: { from: '22:00', to: '09:00' },
  limits: { // rolling windows
    chatRunsPerDay: 80, autoRunsPerDay: 20, runsPerHour: 20, usdPerDay: 5,
    nagsPerDay: 10, nagsPerHour: 4,
    mailRunsPerDay: 60, // new mail is sorted in batches, one run per batch
    watches: 15, watchRunsPerDay: 20, // scheduled web lookups
    rcOpen: 4, rcPerHour: 8, // claude --rc windows: open at once, started per hour
  },
  nag: { everyMinutes: 1440, maxRepeats: 5 },
  sync: { everyMinutes: 5, push: true },
  upgrade: { mode: 'ask', everyHours: 12 }, // ask | auto | off
  notify: { channels: 'auto' },             // auto = where you last wrote; or "telegram", "discord", "all"
  telegram: { owner: null },
  discord: { owner: null },
  // Chat reuses the agent's own session until it goes quiet or grows too big; then it is summarized. 0 idleMinutes = off.
  session: { idleMinutes: 60, maxTokens: 80000 },
  context: { messages: 30, events: 40, summaries: 10 },
  media: { maxMb: 10 },
  watch: { grok: true }, // also ask grok, at the same time, when it is signed in for nag
  // Accounts are in config.toml. query is a Gmail search that picks which inbox mail is looked at. rules are the user's own, in plain words.
  mail: { everyMinutes: 5, query: '-category:promotions -category:social -category:forums', rules: [], keepDays: 14 },
  // `claude --rc` may be started from chat only in these repos ("~/path" or "name=~/path"), as windows of this tmux session.
  rc: { session: 'main', repos: [] },
};

const isObj = v => v && typeof v === 'object' && !Array.isArray(v);
export function merge(base, over) {
  const out = { ...base };
  for (const [k, v] of Object.entries(over ?? {})) out[k] = isObj(v) && isObj(base[k]) ? merge(base[k], v) : v;
  return out;
}
export const getKey = (obj, key) => key.split('.').reduce((o, k) => o?.[k], obj);

// { "quietHours.from": "22:00", ... }: every key that can be set, with its current value.
export const flatten = (obj, prefix = '') => Object.assign({}, ...Object.entries(obj).map(([k, v]) => isObj(v) ? flatten(v, `${prefix}${k}.`) : { [prefix + k]: v }));

const ENUMS = { 'agent.provider': ['claude', 'codex'], 'upgrade.mode': ['ask', 'auto', 'off'], 'notify.channels': ['auto', 'all', 'telegram', 'discord'] };
const NULLABLE_STRINGS = ['activeHost', 'agent.codexModel', 'agent.claudeModel', 'code.codexModel', 'code.claudeModel', 'telegram.owner', 'discord.owner'];

// Validates and normalizes a value for a known key; throws with a readable reason.
export function checkSetting(key, value) {
  if (/token$|secret|password/i.test(key)) throw new Error('secrets do not go in config; use: nag secret set <telegram|discord>');
  if (!Object.hasOwn(DEFAULTS, key.split('.')[0]) || getKey(DEFAULTS, key) === undefined) throw new Error(`unknown setting "${key}"`);
  const def = getKey(DEFAULTS, key);
  if (isObj(def)) throw new Error(`"${key}" is a group; set one of: ${Object.keys(def).map(k => `${key}.${k}`).join(', ')}`);
  if (NULLABLE_STRINGS.includes(key)) return value === null ? null : String(value);
  if (ENUMS[key] && !ENUMS[key].includes(value)) throw new Error(`${key} must be one of: ${ENUMS[key].join(', ')}`);
  if (Array.isArray(def)) {
    if (!Array.isArray(value) || value.some(v => typeof v !== 'string')) throw new Error(`${key} must be a JSON list of strings`);
  } else if (typeof value !== typeof def) throw new Error(`${key} must be a ${typeof def}`);
  if (typeof value === 'number' && !(value >= 0)) throw new Error(`${key} must be >= 0`);
  if (/^(sync\.everyMinutes|mail\.everyMinutes|upgrade\.everyHours|nag\.everyMinutes)$/.test(key) && value < 1) throw new Error(`${key} must be >= 1`);
  if (key === 'timezone' && !validTz(value)) throw new Error(`unknown time zone "${value}" (example: Europe/Berlin)`);
  if (key.endsWith('.cron')) parseCron(value);
  if (key.startsWith('quietHours.') && !/^([01]?\d|2[0-3]):[0-5]\d$/.test(value)) throw new Error(`${key} must be HH:MM`);
  return value;
}
