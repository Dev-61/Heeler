import { readFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

const DAY_MS = 86_400_000;
const NANO_USD = 1e9;
const WINDOW_DAYS = 29;

const count = value => (Number.isFinite(value) && value >= 0 ? value : 0);

function parseNanoUsd(raw) {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) return raw / NANO_USD;
  if (typeof raw === "string" && /^\d+$/.test(raw)) {
    const value = Number(raw);
    return Number.isFinite(value) ? value / NANO_USD : 0;
  }
  return 0;
}

function normalizeConfig(raw) {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return null;
  if (raw.enabled === false) return null;
  const baseUrl = typeof raw.baseUrl === "string" ? raw.baseUrl.trim().replace(/\/+$/, "") : "";
  const authKey = typeof raw.authKey === "string" ? raw.authKey.trim() : "";
  if (!baseUrl || !/^https?:\/\//i.test(baseUrl) || !authKey) return null;

  let groupMapping = null;
  if (raw.groupMapping && typeof raw.groupMapping === "object" && !Array.isArray(raw.groupMapping)) {
    groupMapping = {};
    for (const [program, ids] of Object.entries(raw.groupMapping)) {
      if (!Array.isArray(ids)) continue;
      const normalized = ids.map(Number).filter(id => Number.isInteger(id) && id > 0);
      if (normalized.length) groupMapping[program] = normalized;
    }
  }

  return {
    baseUrl,
    authKey,
    groupMapping,
    preferCcdtLimits: raw.preferCcdtLimits !== false,
    timeoutMs: Number.isFinite(raw.timeoutMs) && raw.timeoutMs >= 1000 ? raw.timeoutMs : 8_000,
  };
}

/**
 * Reads optional `gptload-usage.json` from the Helper/plugin account directory
 * or `~/.config/heeler/gptload-usage.json`. Missing or disabled files return null.
 */
export function readGptLoadConfig(accountDirectory, runtime) {
  const candidates = [];
  if (typeof accountDirectory === "string" && isAbsolute(accountDirectory)) {
    candidates.push(join(accountDirectory, "gptload-usage.json"));
  }
  if (typeof runtime?.env?.HOME === "string" && isAbsolute(runtime.env.HOME)) {
    candidates.push(join(runtime.env.HOME, ".config", "heeler", "gptload-usage.json"));
  }
  for (const path of candidates) {
    try {
      const parsed = JSON.parse(readFileSync(path, "utf8"));
      return normalizeConfig(parsed);
    } catch (error) {
      if (error?.code === "ENOENT") continue;
      return null;
    }
  }
  return null;
}

/**
 * Maps a `gpt-load` group to a Heeler program (`claude` / `codex` / `agy`).
 * Explicit `groupMapping` wins; otherwise classifies by channel_id & group name.
 */
export function classifyGptLoadGroup(group, explicitMapping = null) {
  const id = Number(group?.id);
  if (explicitMapping) {
    for (const [program, ids] of Object.entries(explicitMapping)) {
      if (ids.includes(id)) return program;
    }
    return null;
  }
  const channel = String(group?.channel_id || "").toLowerCase();
  const name = String(group?.name || "").toLowerCase();
  if (channel === "gemini" || name.includes("agy")) return "agy";
  if (channel === "anthropic" || name.includes("claude") || name.endsWith("-cc")) return "claude";
  if (channel === "cliproxyapi" || name === "cpa" || name.startsWith("cpa-") || name.includes("codex") || name.endsWith("-cx")) {
    return "codex";
  }
  return null;
}

async function gptLoadGet(config, path, fetchImpl) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), config.timeoutMs);
  try {
    const response = await fetchImpl(`${config.baseUrl}${path}`, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${config.authKey}`,
        Accept: "application/json",
      },
      signal: controller.signal,
    });
    if (!response.ok) throw new Error(`HTTP ${response.status}`);
    const payload = await response.json();
    if (payload?.code !== undefined && payload.code !== 0) {
      throw new Error(payload.message || `API code ${payload.code}`);
    }
    return payload?.data ?? payload;
  } finally {
    clearTimeout(timer);
  }
}

async function listAllGroups(config, fetchImpl) {
  const groups = [];
  let page = 1;
  while (page <= 10) {
    const data = await gptLoadGet(config, `/api/groups?page=${page}&page_size=100`, fetchImpl);
    const items = Array.isArray(data?.items) ? data.items : [];
    groups.push(...items);
    const totalPages = Number(data?.pagination?.total_pages || 1);
    if (page >= totalPages || items.length === 0) break;
    page += 1;
  }
  return groups;
}

function zeroTokens() {
  return { input: 0, cacheRead: 0, cacheWrite: 0, output: 0, reasoning: 0, total: 0 };
}

function addTokens(target, source) {
  target.input += source.input;
  target.cacheRead += source.cacheRead;
  target.cacheWrite += source.cacheWrite;
  target.output += source.output;
  target.reasoning += source.reasoning;
  target.total += source.total;
}

function tokensFromSeriesEntry(entry) {
  const input = count(entry?.uncached_input_tokens);
  const cacheRead = count(entry?.cache_read_tokens);
  const cacheWrite = count(entry?.cache_write_5m_tokens)
    + count(entry?.cache_write_1h_tokens)
    + count(entry?.cache_write_unknown_tokens);
  const output = count(entry?.output_tokens);
  const total = count(entry?.total_tokens) || (input + cacheRead + cacheWrite + output);
  return { input, cacheRead, cacheWrite, output, reasoning: 0, total };
}

/**
 * Fetches 30-day usage from `gpt-load` HTTP API (`/api/groups` + `/api/usage`)
 * and returns per-program series + model breakdown ready to cache in `buckets.json`.
 */
export async function fetchGptLoadSnapshot(config, now = Date.now(), fetchImpl = globalThis.fetch) {
  if (typeof fetchImpl !== "function") throw new Error("fetch unavailable");
  const toMs = Math.floor(now);
  const nowDate = new Date(toMs);
  const fromMs = Date.UTC(nowDate.getUTCFullYear(), nowDate.getUTCMonth(), nowDate.getUTCDate() - WINDOW_DAYS);

  const [groups, globalUsage] = await Promise.all([
    listAllGroups(config, fetchImpl),
    gptLoadGet(config, `/api/usage?from_ms=${fromMs}&to_ms=${toMs}`, fetchImpl),
  ]);

  const groupToProgram = new Map();
  for (const group of groups) {
    const program = classifyGptLoadGroup(group, config.groupMapping);
    if (program && Number.isInteger(Number(group.id))) {
      groupToProgram.set(Number(group.id), program);
    }
  }
  // Also include explicitly mapped IDs even if not returned in /api/groups pagination.
  if (config.groupMapping) {
    for (const [program, ids] of Object.entries(config.groupMapping)) {
      for (const id of ids) {
        if (!groupToProgram.has(id)) groupToProgram.set(id, program);
      }
    }
  }

  const activeGroupIds = new Set();
  const groupDist = globalUsage?.distributions?.group?.tokens?.items;
  if (Array.isArray(groupDist)) {
    for (const item of groupDist) {
      const gid = Number(item?.group_id);
      if (groupToProgram.has(gid) && count(item?.total_tokens) > 0) {
        activeGroupIds.add(gid);
      }
    }
  }
  // If distribution was truncated (`other != null`), query all mapped groups so nothing is missed.
  if (globalUsage?.distributions?.group?.tokens?.other) {
    for (const gid of groupToProgram.keys()) activeGroupIds.add(gid);
  }

  const perProgram = new Map();
  for (const program of ["claude", "codex", "agy"]) {
    perProgram.set(program, { seriesByTs: new Map(), models: new Map() });
  }

  const groupResponses = await Promise.all(
    [...activeGroupIds].map(async gid => ({
      gid,
      program: groupToProgram.get(gid),
      data: await gptLoadGet(config, `/api/usage?from_ms=${fromMs}&to_ms=${toMs}&group_id=${gid}`, fetchImpl),
    })),
  );

  for (const { program, data } of groupResponses) {
    if (!program) continue;
    if (!perProgram.has(program)) {
      perProgram.set(program, { seriesByTs: new Map(), models: new Map() });
    }
    const target = perProgram.get(program);

    for (const entry of Array.isArray(data?.series) ? data.series : []) {
      const ts = Number(entry?.bucket_start_ms);
      if (!Number.isFinite(ts)) continue;
      const tokens = tokensFromSeriesEntry(entry);
      const cost = parseNanoUsd(entry?.estimated_cost_nano_usd);
      if (tokens.total === 0 && cost === 0) continue;

      let bucket = target.seriesByTs.get(ts);
      if (!bucket) {
        bucket = { timestamp: ts, tokens: zeroTokens(), estimatedCostUSD: 0, unpricedTokens: 0 };
        target.seriesByTs.set(ts, bucket);
      }
      addTokens(bucket.tokens, tokens);
      bucket.estimatedCostUSD += cost;
    }

    const modelItems = Array.isArray(data?.distributions?.model?.tokens?.items)
      ? data.distributions.model.tokens.items
      : [];
    for (const item of modelItems) {
      const name = typeof item?.model === "string" && item.model.trim() ? item.model.trim() : "unknown";
      const total = count(item?.total_tokens);
      const cost = parseNanoUsd(item?.estimated_cost_nano_usd);
      if (total === 0 && cost === 0) continue;
      let model = target.models.get(name);
      if (!model) {
        model = {
          model: name,
          priced: true,
          tokens: zeroTokens(),
          estimatedCostUSD: 0,
          unpricedTokens: 0,
        };
        target.models.set(name, model);
      }
      model.tokens.total += total;
      model.estimatedCostUSD += cost;
      if (cost === 0 && total > 0) {
        model.priced = false;
        model.unpricedTokens += total;
      }
    }
  }

  const programs = {};
  for (const [program, { seriesByTs, models }] of perProgram.entries()) {
    programs[program] = {
      series: [...seriesByTs.values()].sort((a, b) => a.timestamp - b.timestamp),
      models: [...models.values()].sort((a, b) => b.tokens.total - a.tokens.total || a.model.localeCompare(b.model)),
    };
  }

  return {
    fetchedAt: new Date(now).toISOString(),
    coveredSince: fromMs,
    programs,
  };
}

/**
 * Converts a cached `gpt-load` program snapshot into Heeler's `TokenUsage` object
 * aligned to the requested 30-day calendar in `timeZone`.
 */
export function tokenUsageFromGptLoad(programData, dates, dayInZone) {
  if (!programData || !Array.isArray(programData.series)) return { state: "noData" };
  const daily = dates.map(date => ({
    date,
    tokens: zeroTokens(),
    estimatedCostUSD: 0,
    unpricedTokens: 0,
  }));
  const byDay = new Map(daily.map(entry => [entry.date, entry]));
  let hasData = false;

  for (const bucket of programData.series) {
    // Shift UTC midnight bucket slightly into midday before local TZ date lookup
    // only when bucket_width is 1d? No: `bucket_start_ms` in UTC (00:00Z) maps cleanly
    // in UTC+8 to 08:00 of the same calendar date! Using dayInZone(bucket.timestamp)
    // matches `gpt-load` UTC day for positive offsets and exact local day for smaller buckets.
    const day = byDay.get(dayInZone(bucket.timestamp));
    if (!day) continue;
    addTokens(day.tokens, bucket.tokens);
    day.estimatedCostUSD += bucket.estimatedCostUSD || 0;
    day.unpricedTokens += bucket.unpricedTokens || 0;
    if (bucket.tokens.total > 0) hasData = true;
  }

  if (!hasData) return { state: "noData" };

  const pricedSummary = summary => ({
    ...summary,
    estimatedCostUSD: summary.tokens.total > 0 && summary.unpricedTokens === summary.tokens.total
      ? null
      : Math.max(0, summary.estimatedCostUSD),
  });

  const sum = entries => {
    const total = { tokens: zeroTokens(), estimatedCostUSD: 0, unpricedTokens: 0 };
    for (const entry of entries) {
      addTokens(total.tokens, entry.tokens);
      total.estimatedCostUSD += entry.estimatedCostUSD || 0;
      total.unpricedTokens += entry.unpricedTokens || 0;
    }
    return pricedSummary(total);
  };

  const models = Array.isArray(programData.models)
    ? programData.models.map(model => ({
      ...pricedSummary(model),
      priced: model.priced !== false && (model.unpricedTokens || 0) === 0,
    }))
    : [];

  return {
    state: "ok",
    totals: {
      today: sum(daily.slice(-1)),
      last7Days: sum(daily.slice(-7)),
      last30Days: sum(daily),
    },
    daily: daily.map(pricedSummary),
    models,
    directories: [],
  };
}
