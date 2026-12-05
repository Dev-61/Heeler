import { spawn } from "node:child_process";
import { delimiter, isAbsolute, join } from "node:path";
import { failed, strings } from "./claude-limits.js";
import { executableOnPath } from "./runtime-record.js";

const unavailable = reason => ({ state: "unavailable", reason });
const ANSI_PATTERN = /\u001B\[[0-9;]*[A-Za-z]/g;
const AUTH_FAILURE = /(?:401|未登录|unauthorized|please\s+login|ccdt\s+login)/i;
const RATE_LIMIT = /(?:429|rate\s*limit)/i;

/**
 * `ccdt` installs into `~/.local/bin/ccdt`, which a launchd background service
 * may not include on its default `PATH`.
 */
export function ccdtSearchPath(env) {
  const fallback = typeof env?.HOME === "string" && isAbsolute(env.HOME)
    ? join(env.HOME, ".local", "bin")
    : null;
  const parts = [env?.PATH, fallback].filter(Boolean);
  return parts.length > 0 ? parts.join(delimiter) : null;
}

export function ccdtExecutable(runtime) {
  if (typeof runtime?.ccdt === "string" && isAbsolute(runtime.ccdt)) return runtime.ccdt;
  if (runtime?.ccdt === null) return null;
  return executableOnPath("ccdt", ccdtSearchPath(runtime?.env));
}

function stripAnsi(text) {
  return String(text || "").replace(ANSI_PATTERN, "");
}

function extractUsedPercent(line) {
  const match = /(?:已用\s*(\d+(?:\.\d+)?)\s*%|(\d+(?:\.\d+)?)\s*%\s*used)/i.exec(line);
  if (!match) return null;
  const value = Number(match[1] ?? match[2]);
  return Number.isFinite(value) ? Math.min(100, Math.max(0, value)) : null;
}

const MONTHS_EN = {
  jan: 1, feb: 2, mar: 3, apr: 4, may: 5, jun: 6,
  jul: 7, aug: 8, sep: 9, oct: 10, nov: 11, dec: 12,
};

function extractResetIso(line, now) {
  const base = now instanceof Date ? now : new Date(now);
  // Chinese relative: "今天 20:50 重置" / "明天 01:30 重置"
  const relZh = /(今天|明天)\s*(\d{1,2}):(\d{2})\s*重置/.exec(line);
  if (relZh) {
    const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), Number(relZh[2]), Number(relZh[3]), 0, 0);
    if (relZh[1] === "明天") dt.setDate(dt.getDate() + 1);
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
  }
  // English relative: "resets Today 20:50" / "resets Tomorrow 01:30"
  const relEn = /resets?\s+(today|tomorrow)\s+(\d{1,2}):(\d{2})/i.exec(line);
  if (relEn) {
    const dt = new Date(base.getFullYear(), base.getMonth(), base.getDate(), Number(relEn[2]), Number(relEn[3]), 0, 0);
    if (relEn[1].toLowerCase() === "tomorrow") dt.setDate(dt.getDate() + 1);
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
  }
  // Chinese absolute: "12月8日 17:00 重置"
  const absZh = /(\d{1,2})月(\d{1,2})日\s*(\d{1,2}):(\d{2})\s*重置/.exec(line);
  if (absZh) {
    const month = Number(absZh[1]);
    let year = base.getFullYear();
    if (base.getMonth() + 1 === 12 && month === 1) year += 1;
    const dt = new Date(year, month - 1, Number(absZh[2]), Number(absZh[3]), Number(absZh[4]), 0, 0);
    return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
  }
  // English absolute: "resets Dec 8 17:00"
  const absEn = /resets?\s+([A-Za-z]{3})\s+(\d{1,2})\s+(\d{1,2}):(\d{2})/i.exec(line);
  if (absEn) {
    const month = MONTHS_EN[absEn[1].toLowerCase()];
    if (month) {
      let year = base.getFullYear();
      if (base.getMonth() + 1 === 12 && month === 1) year += 1;
      const dt = new Date(year, month - 1, Number(absEn[2]), Number(absEn[3]), Number(absEn[4]), 0, 0);
      return Number.isFinite(dt.getTime()) ? dt.toISOString() : null;
    }
  }
  return null;
}

/**
 * Parses `ccdt usage` output (Chinese or English locale) into a Heeler Usage Limits reading.
 */
export function parseCcdtOutput(output, now = Date.now()) {
  const cleaned = stripAnsi(output);
  const lines = cleaned
    .split(/\r?\n/)
    .map(line => line.trim())
    .filter(Boolean);

  let serverTag = null;
  const windows = [];

  for (const line of lines) {
    if (line.startsWith("正在连接 ")) {
      const name = line
        .replace(/^正在连接\s+/, "")
        .replace(/[….]+$/, "")
        .trim();
      if (name) serverTag = name;
      continue;
    }
    const enConn = /^Connecting to\s+([^….]+)/i.exec(line);
    if (enConn) {
      const name = enConn[1].trim();
      if (name) serverTag = name;
      continue;
    }

    const usedPercent = extractUsedPercent(line);
    if (usedPercent === null) continue;
    const resetsAt = extractResetIso(line, now);

    if (line.startsWith("5 小时") || line.startsWith("5小时") || /^5-?h(?:our)?\b/i.test(line)) {
      windows.push({
        id: "fiveHour",
        durationMinutes: 300,
        usedPercent,
        resetsAt,
        expired: false,
      });
    } else if (line.startsWith("每周") || /^weekly\b/i.test(line)) {
      windows.push({
        id: "sevenDay",
        durationMinutes: 10080,
        usedPercent,
        resetsAt,
        expired: false,
      });
    } else if (line.includes("每周") || /weekly/i.test(line)) {
      const label = line.split(/(?:已用|\d+(?:\.\d+)?\s*%\s*used)/i)[0].trim() || "Model weekly";
      windows.push({
        id: `claude:ccdt:${label}`,
        durationMinutes: 10080,
        usedPercent,
        resetsAt,
        expired: false,
        label,
      });
    }
  }

  if (!windows.length) {
    if (cleaned.includes("未提供订阅额度") || cleaned.includes("无订阅额度") || /no subscription quota/i.test(cleaned)) {
      return unavailable("noPlanLimits");
    }
    if (AUTH_FAILURE.test(cleaned)) {
      return unavailable("notSignedIn");
    }
    return failed("invalidResponse");
  }

  return {
    state: "ok",
    source: "service",
    observedAt: new Date(now).toISOString(),
    plan: serverTag ? `ccdt (${serverTag})` : "ccdt",
    windows,
  };
}

function ccdtEnv(runtime) {
  const env = strings(runtime?.env || {});
  const path = ccdtSearchPath(runtime?.env);
  if (path) env.PATH = path;
  return env;
}

/**
 * Runs `ccdt usage` in a bounded subprocess and parses its subscription limits.
 */
export function readCcdtLimits(runtime, directory, { timeoutMs = 10_000 } = {}) {
  const executable = ccdtExecutable(runtime);
  if (!executable) return Promise.resolve(unavailable("programMissing"));

  return new Promise(resolve => {
    const child = spawn(executable, ["usage"], {
      cwd: directory,
      env: ccdtEnv(runtime),
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    let settled = false;
    let stdout = "";
    let stderr = "";
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let terminated = false;

    const terminateGroup = () => {
      if (terminated) return;
      terminated = true;
      if (child.pid) {
        try { process.kill(-child.pid, "SIGKILL"); }
        catch { child.kill("SIGKILL"); }
      }
    };

    const finish = reading => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      terminateGroup();
      child.stdout.destroy();
      child.stderr.destroy();
      resolve(reading);
    };

    const timer = setTimeout(() => finish(failed("timeout")), timeoutMs);
    child.stdout.on("error", () => finish(failed("requestFailed")));
    child.stderr.on("error", () => finish(failed("requestFailed")));
    child.on("error", error => finish(
      error.code === "ENOENT" || error.code === "EACCES"
        ? unavailable("programMissing")
        : failed("requestFailed"),
    ));

    child.stdout.setEncoding("utf8");
    child.stderr.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (settled) return;
      stdoutBytes += Buffer.byteLength(chunk);
      if (stdoutBytes > 256 * 1024) { finish(failed("invalidResponse")); return; }
      stdout += chunk;
    });
    child.stderr.on("data", chunk => {
      if (settled || stderrBytes >= 64 * 1024) return;
      stderrBytes += Buffer.byteLength(chunk);
      stderr += chunk.slice(0, 64 * 1024);
    });

    child.on("exit", terminateGroup);
    child.on("close", code => {
      clearTimeout(timer);
      if (settled) return;
      const combined = [stdout, stderr].filter(text => text.trim().length > 0).join("\n");
      if (code === 126 || code === 127) { finish(unavailable("programMissing")); return; }
      if (code !== 0) {
        if (AUTH_FAILURE.test(combined)) { finish(unavailable("notSignedIn")); return; }
        if (RATE_LIMIT.test(combined)) { finish(failed("rateLimited")); return; }
        finish(failed("requestFailed"));
        return;
      }
      finish(parseCcdtOutput(combined));
    });
  });
}
