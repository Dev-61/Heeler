import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { parseCcdtOutput } from "../src/usage/ccdt-limits.js";
import {
  classifyGptLoadGroup,
  fetchGptLoadSnapshot,
  readGptLoadConfig,
  tokenUsageFromGptLoad,
} from "../src/usage/gptload-usage.js";
import { reportFromSnapshot } from "../src/usage/buckets.js";

describe("ccdt-limits", () => {
  it("parses 5h, weekly, and model-specific windows with ANSI codes stripped", () => {
    const now = new Date(2026, 11, 5, 19, 50, 0).getTime();
    const raw = [
      "\u001B[36m正在连接 fg ……\u001B[0m",
      "5 小时额度   已用 63%，今天 20:50 重置 · 241 次请求 · 约 $27.74",
      "每周额度     已用 59%，12月8日 17:00 重置 · 1987 次请求 · 约 $185.99",
      "Fable 每周   已用 40%，明天 01:30 重置 · 12 次请求 · 约 $4.10",
      "金额是按 API 价格估算的等价消耗，不是订阅账单。",
    ].join("\n");

    const reading = parseCcdtOutput(raw, now);
    assert.equal(reading.state, "ok");
    assert.equal(reading.source, "service");
    assert.equal(reading.plan, "ccdt (fg)");
    assert.equal(reading.windows.length, 3);
    assert.equal(reading.windows[0].id, "fiveHour");
    assert.equal(reading.windows[0].usedPercent, 63);
    assert.equal(reading.windows[0].durationMinutes, 300);
    assert.ok(reading.windows[0].resetsAt);
    assert.equal(reading.windows[1].id, "sevenDay");
    assert.equal(reading.windows[1].usedPercent, 59);
    assert.equal(reading.windows[1].durationMinutes, 10080);
    assert.equal(reading.windows[2].id, "claude:ccdt:Fable 每周");
    assert.equal(reading.windows[2].usedPercent, 40);
  });

  it("parses English locale ccdt usage output (LC_ALL=C / launchd env)", () => {
    const now = new Date(2026, 11, 5, 19, 50, 0).getTime();
    const raw = [
      "Connecting to fg…",
      "5-hour quota 64% used, resets Today 20:50 · 244 requests · about $28.16",
      "Weekly quota 59% used, resets Dec 8 17:00 · 1990 requests · about $186.42",
    ].join("\n");

    const reading = parseCcdtOutput(raw, now);
    assert.equal(reading.state, "ok");
    assert.equal(reading.plan, "ccdt (fg)");
    assert.equal(reading.windows.length, 2);
    assert.equal(reading.windows[0].id, "fiveHour");
    assert.equal(reading.windows[0].usedPercent, 64);
    assert.ok(reading.windows[0].resetsAt);
    assert.equal(reading.windows[1].id, "sevenDay");
    assert.equal(reading.windows[1].usedPercent, 59);
    assert.ok(reading.windows[1].resetsAt);
  });

  it("maps auth failures and missing plan limits cleanly", () => {
    assert.deepEqual(parseCcdtOutput("401 未登录，请先执行 ccdt login"), {
      state: "unavailable",
      reason: "notSignedIn",
    });
    assert.deepEqual(parseCcdtOutput("服务端未提供订阅额度"), {
      state: "unavailable",
      reason: "noPlanLimits",
    });
  });
});

describe("gptload-usage", () => {
  it("returns null silently when gptload-usage.json is absent or disabled", () => {
    const dir = mkdtempSync(join(tmpdir(), "heeler-gptload-"));
    try {
      assert.equal(readGptLoadConfig(dir, { env: { HOME: dir } }), null);
      writeFileSync(join(dir, "gptload-usage.json"), JSON.stringify({
        enabled: false,
        baseUrl: "http://10.6.0.1:23000",
        authKey: "dummy",
      }));
      assert.equal(readGptLoadConfig(dir, { env: { HOME: dir } }), null);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("classifies groups automatically and respects explicit groupMapping", () => {
    assert.equal(classifyGptLoadGroup({ id: 29, name: "claude-subscription-local", channel_id: "anthropic" }), "claude");
    assert.equal(classifyGptLoadGroup({ id: 37, name: "claude-subscription-fg", channel_id: "anthropic" }), "claude");
    assert.equal(classifyGptLoadGroup({ id: 11, name: "cpa", channel_id: "cliproxyapi" }), "codex");
    assert.equal(classifyGptLoadGroup({ id: 36, name: "agy-subscription-local", channel_id: "gemini" }), "agy");
    assert.equal(classifyGptLoadGroup({ id: 33, name: "deepseek-official", channel_id: "deepseek" }), null);

    const mapping = { claude: [37], codex: [11] };
    assert.equal(classifyGptLoadGroup({ id: 29, name: "claude-subscription-local", channel_id: "anthropic" }, mapping), null);
    assert.equal(classifyGptLoadGroup({ id: 37, name: "claude-subscription-fg", channel_id: "anthropic" }, mapping), "claude");
  });

  it("merges multiple Claude groups (local + fg) and feeds reportFromSnapshot without double counting", async () => {
    const now = Date.parse("2026-12-05T12:00:00Z");
    const dayTs = Date.parse("2026-12-05T00:00:00Z");
    const calls = [];
    const fakeFetch = async url => {
      calls.push(url);
      if (url.includes("/api/groups")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              items: [
                { id: 29, name: "claude-subscription-local", channel_id: "anthropic" },
                { id: 37, name: "claude-subscription-fg", channel_id: "anthropic" },
                { id: 11, name: "cpa", channel_id: "cliproxyapi" },
                { id: 36, name: "agy-subscription-local", channel_id: "gemini" },
              ],
              pagination: { total_pages: 1 },
            },
          }),
        };
      }
      if (!url.includes("group_id=")) {
        return {
          ok: true,
          json: async () => ({
            code: 0,
            data: {
              distributions: {
                group: {
                  tokens: {
                    items: [
                      { group_id: 29, total_tokens: 1000 },
                      { group_id: 37, total_tokens: 2500 },
                      { group_id: 11, total_tokens: 4000 },
                      { group_id: 36, total_tokens: 3000 },
                    ],
                    other: null,
                  },
                },
              },
            },
          }),
        };
      }
      const gid = Number(/group_id=(\d+)/.exec(url)[1]);
      const payloads = {
        29: {
          series: [{
            bucket_start_ms: dayTs,
            uncached_input_tokens: 200,
            cache_read_tokens: 500,
            cache_write_5m_tokens: 100,
            cache_write_1h_tokens: 50,
            cache_write_unknown_tokens: 0,
            output_tokens: 150,
            total_tokens: 1000,
            estimated_cost_nano_usd: "1500000000",
          }],
          distributions: {
            model: { tokens: { items: [{ model: "claude-opus-5-5", total_tokens: 1000, estimated_cost_nano_usd: "1500000000" }] } },
          },
        },
        37: {
          series: [{
            bucket_start_ms: dayTs,
            uncached_input_tokens: 500,
            cache_read_tokens: 1500,
            cache_write_5m_tokens: 200,
            cache_write_1h_tokens: 100,
            cache_write_unknown_tokens: 0,
            output_tokens: 200,
            total_tokens: 2500,
            estimated_cost_nano_usd: "3500000000",
          }],
          distributions: {
            model: { tokens: { items: [{ model: "claude-opus-5-5", total_tokens: 2500, estimated_cost_nano_usd: "3500000000" }] } },
          },
        },
        11: {
          series: [{
            bucket_start_ms: dayTs,
            uncached_input_tokens: 1000,
            cache_read_tokens: 2500,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_write_unknown_tokens: 0,
            output_tokens: 500,
            total_tokens: 4000,
            estimated_cost_nano_usd: "2000000000",
          }],
          distributions: {
            model: { tokens: { items: [{ model: "gpt-6.2-sol", total_tokens: 4000, estimated_cost_nano_usd: "2000000000" }] } },
          },
        },
        36: {
          series: [{
            bucket_start_ms: dayTs,
            uncached_input_tokens: 800,
            cache_read_tokens: 2000,
            cache_write_5m_tokens: 0,
            cache_write_1h_tokens: 0,
            cache_write_unknown_tokens: 0,
            output_tokens: 200,
            total_tokens: 3000,
            estimated_cost_nano_usd: "4000000000",
          }],
          distributions: {
            model: { tokens: { items: [{ model: "gemini-4-neon-high", total_tokens: 3000, estimated_cost_nano_usd: "4000000000" }] } },
          },
        },
      };
      return { ok: true, json: async () => ({ code: 0, data: payloads[gid] }) };
    };

    const gptload = await fetchGptLoadSnapshot(
      { baseUrl: "http://10.6.0.1:23000", authKey: "test-token", groupMapping: null, timeoutMs: 5000 },
      now,
      fakeFetch,
    );

    assert.equal(calls.length, 6);
    const snapshot = { complete: true, generatedAt: new Date(now).toISOString(), buckets: [], gptload };
    const report = reportFromSnapshot(snapshot, "Asia/Shanghai", false, now, false, {
      accounts: [
        { id: "default", isDefault: true, name: null, directory: "/tmp/.claude", state: "ok" },
        { id: "extra", isDefault: false, name: "Extra", directory: "/tmp/.claude-extra", state: "ok" },
      ],
    });

    const claude = report.programs.find(p => p.program === "claude");
    const codex = report.programs.find(p => p.program === "codex");
    const agy = report.programs.find(p => p.program === "agy");

    assert.equal(claude.tokenUsage.state, "ok");
    assert.equal(claude.tokenUsage.totals.today.tokens.total, 3500);
    assert.equal(claude.tokenUsage.totals.today.tokens.input, 700);
    assert.equal(claude.tokenUsage.totals.today.tokens.cacheWrite, 450);
    assert.equal(claude.tokenUsage.totals.today.estimatedCostUSD, 5);
    assert.equal(claude.tokenUsage.models[0].model, "claude-opus-5-5");
    assert.equal(claude.tokenUsage.models[0].tokens.total, 3500);
    // Secondary account does not double count in gpt-load mode
    assert.equal(claude.accounts[1].tokenUsage.state, "noData");

    assert.equal(codex.tokenUsage.totals.today.tokens.total, 4000);
    assert.equal(agy.tokenUsage.totals.today.tokens.total, 3000);
    assert.equal(tokenUsageFromGptLoad(null, [], () => "").state, "noData");
  });
});
