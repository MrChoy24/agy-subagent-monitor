#!/usr/bin/env node
/**
 * One-command turnkey dispatcher for DeepSeek Harness (dsh) subagents
 * using full `dsh-claude-preset` (claude-code) + `dsh-codearts` (deepseek-v4.1-flash-1017).
 *
 * Usage:
 *   node dispatch.mjs --role builder|verifier|scout --prompt-file <path>
 *                     [--pa | --cwd <dir>] [--session-id <id>] [--timeout <sec>]
 *                     [--out <report.md>] [--permission <preset>]
 */
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import zlib from "node:zlib";
import { spawn } from "node:child_process";
import { fileURLToPath, pathToFileURL } from "node:url";
import {
  buildDispatchPatchYaml,
  getDshHome,
  loadBuilderConfig
} from "../server/builder-config.mjs";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_CWD = path.join(os.homedir(), "dsh-agents");
const PA_CWD = "";
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);

function parseArgs(argv) {
  const args = {
    role: "builder",
    cwd: "",
    pa: false,
    promptFile: "",
    sessionId: "",
    outFile: "",
    provider: "",
    model: "",
    effort: "",
    timeoutSec: 600,
    timeoutExplicit: false,
    permission: "danger-full-access",
    permissionExplicit: false,
    dryRunPatch: false,
    help: false,
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === "-h" || a === "--help") args.help = true;
    else if (a === "--pa") args.pa = true;
    else if (a === "--dry-run-patch") args.dryRunPatch = true;
    else if (a === "--role") args.role = String(argv[++i] || "builder").toLowerCase();
    else if (a === "--cwd") args.cwd = String(argv[++i] || "");
    else if (a === "--prompt-file") args.promptFile = String(argv[++i] || "");
    else if (a === "--session-id") args.sessionId = String(argv[++i] || "");
    else if (a === "--out") args.outFile = String(argv[++i] || "");
    else if (a === "--provider") args.provider = String(argv[++i] || "");
    else if (a === "--model") args.model = String(argv[++i] || "");
    else if (a === "--effort") args.effort = String(argv[++i] || "");
    else if (a === "--timeout") {
      args.timeoutSec = Number(argv[++i] || 600);
      args.timeoutExplicit = true;
    }
    else if (a === "--permission") {
      args.permission = String(argv[++i] || "danger-full-access");
      args.permissionExplicit = true;
    }
  }
  return args;
}

function decompressMultiFrameZstd(buf) {
  const offsets = [];
  let i = 0;
  while ((i = buf.indexOf(ZSTD_MAGIC, i)) !== -1) {
    offsets.push(i);
    i += 4;
  }
  offsets.push(buf.length);
  const out = [];
  let s = 0;
  for (let k = 1; k < offsets.length; k++) {
    try {
      out.push(zlib.zstdDecompressSync(buf.subarray(offsets[s], offsets[k])));
      s = k;
    } catch {}
  }
  return Buffer.concat(out).toString("utf8");
}

function findSessionFile(sessionId) {
  const root = path.join(process.env.DSH_HOME || path.join(os.homedir(), ".dsh"), "sessions");
  if (!fs.existsSync(root)) return null;
  for (const ws of fs.readdirSync(root, { withFileTypes: true })) {
    if (!ws.isDirectory()) continue;
    const f = path.join(root, ws.name, sessionId, "session.v4.jsonl.zstd");
    if (fs.existsSync(f)) return f;
  }
  return null;
}

function extractReport(sessionId) {
  const file = findSessionFile(sessionId);
  if (!file) return null;
  const events = decompressMultiFrameZstd(fs.readFileSync(file))
    .split(/\r?\n/)
    .filter(Boolean)
    .map((l) => {
      try { return JSON.parse(l); } catch { return null; }
    })
    .filter(Boolean);

  let steps = 0;
  let toolCalls = 0;
  let toolErrors = 0;
  const byStep = new Map();

  let turn = 0;
  for (const e of events) {
    if (e.type === "turn/start") turn = e.data?.turn ?? turn + 1;
    if (e.type === "step/start") steps++;
    if (e.type === "tool/call") toolCalls++;
    if (e.type === "tool/result") {
      const m = e.data?.message || {};
      const txt = Array.isArray(m.content) ? m.content.map((p) => p?.text || "").join("\n") : String(m.content || "");
      if (m.isError || e.data?.isError || /\[exit code:\s*[1-9]/.test(txt)) toolErrors++;
    }
    const u = e.type === "assistant/message" ? (e.data?.message?.usage || e.data?.usage) : (e.type === "step/end" ? e.data?.usage : null);
    if (u && typeof u === "object") {
      const inp = Number(u.inputTokens ?? u.input ?? 0);
      const out = Number(u.outputTokens ?? u.output ?? 0);
      const cr = Number(u.cacheReadTokens ?? u.cacheRead ?? 0);
      const tot = Number(u.totalTokens ?? u.total ?? inp + out + cr);
      const k = `${e.data?.turn ?? turn}:${e.data?.step ?? steps}`;
      if (!byStep.has(k) || tot > byStep.get(k).tot) byStep.set(k, { inp, out, cr, tot });
    }
  }

  const usages = [...byStep.values()];
  const sumInput = usages.reduce((a, u) => a + u.inp, 0);
  const sumOutput = usages.reduce((a, u) => a + u.out, 0);
  const sumCacheRead = usages.reduce((a, u) => a + u.cr, 0);
  const sumTotal = usages.reduce((a, u) => a + u.tot, 0);
  const cacheHitPct = sumInput + sumCacheRead > 0 ? Number(((sumCacheRead / (sumInput + sumCacheRead)) * 100).toFixed(1)) : 0;

  const assistantMsgs = events.filter((e) => e.type === "assistant/message");
  const last = assistantMsgs[assistantMsgs.length - 1];
  const content = last?.data?.message?.content ?? last?.data?.content;
  const finalText = typeof content === "string" ? content : (Array.isArray(content) ? content : [])
    .filter((b) => typeof b === "string" || b?.type === "text")
    .map((b) => typeof b === "string" ? b : b.text)
    .join("\n");

  return { file, steps, toolCalls, toolErrors, sumInput, sumCacheRead, sumOutput, sumTotal, cacheHitPct, finalText };
}

async function runSingleAttempt({
  args,
  builderCfg,
  cwd,
  providerId,
  modelId,
  effort,
  permission,
  timeoutSec
}) {
  const dshHome = getDshHome();
  const desktopModules = path.join(dshHome, "profiles", "desktop", "node_modules");
  const patchBuilt = buildDispatchPatchYaml({
    config: builderCfg,
    providerId,
    modelId,
    effort,
    permission,
    runnerPath: pathToFileURL(path.join(__dirname, "dsh-subagent-runner.mjs")).href,
    codeartsPluginPath: pathToFileURL(path.join(desktopModules, "dsh-codearts", "lib", "index.mjs")).href,
    claudePresetPath: pathToFileURL(path.join(desktopModules, "dsh-claude-preset", "index.js")).href,
    claudeCompactionPath: pathToFileURL(path.join(desktopModules, "dsh-claude-preset", "compaction.js")).href
  });

  if (args.dryRunPatch) {
    return {
      dryRun: true,
      providerId: patchBuilt.providerId,
      modelId: patchBuilt.modelId,
      effort: patchBuilt.effort,
      envInjectedKeys: Object.keys(patchBuilt.envInject),
      yaml: patchBuilt.yaml
    };
  }

  const tmpPatch = path.join(os.tmpdir(), `dsh-patch-${Date.now()}-${process.pid}.yml`);
  const metaOut = path.join(os.tmpdir(), `dsh-dispatch-${Date.now()}-${process.pid}.json`);
  fs.writeFileSync(tmpPatch, patchBuilt.yaml, "utf8");

  const env = {
    ...process.env,
    ...patchBuilt.envInject,
    DSH_SUBAGENT_PRESET: "claude-code",
    DSH_SUBAGENT_PROVIDER: patchBuilt.providerId,
    DSH_SUBAGENT_MODEL: patchBuilt.modelId,
    DSH_SUBAGENT_EFFORT: patchBuilt.effort,
    DSH_SUBAGENT_CWD: cwd,
    DSH_SUBAGENT_PROMPT_FILE: path.resolve(args.promptFile),
    DSH_SUBAGENT_OUT_FILE: metaOut,
    DSH_SUBAGENT_PERMISSION: permission,
    DSH_SUBAGENT_TIMEOUT_SEC: String(timeoutSec),
  };
  if (args.sessionId) env.DSH_SUBAGENT_SESSION_ID = args.sessionId;
  else delete env.DSH_SUBAGENT_SESSION_ID;

  const dshCmd = process.platform === "win32" ? "dsh.cmd" : "dsh";
  let stderrBuf = "";
  let exitCode = 1;
  let meta = null;

  try {
    const patchArg = process.platform === "win32" ? `"${tmpPatch}"` : tmpPatch;
    const child = spawn(dshCmd, ["--profile", "web", "--patch", patchArg, "--no-open", "--port", "0"], {
      cwd,
      env,
      shell: process.platform === "win32",
      stdio: ["ignore", "pipe", "pipe"],
    });

    child.stdout.on("data", (chunk) => {
      const s = chunk.toString("utf8");
      for (const line of s.split(/\r?\n/)) {
        if (line.includes('"type":"subagent_start"') || line.includes('"type":"subagent_done"')) {
          console.log(line);
        }
      }
    });
    child.stderr.on("data", (chunk) => {
      stderrBuf += chunk.toString("utf8");
      if (stderrBuf.length > 8000) stderrBuf = stderrBuf.slice(-8000);
    });

    exitCode = await new Promise((resolve) => {
      child.once("error", (err) => { stderrBuf = err.message; resolve(1); });
      child.once("close", (code) => resolve(code ?? 1));
    });
    if (fs.existsSync(metaOut)) {
      try {
        meta = JSON.parse(fs.readFileSync(metaOut, "utf8"));
      } catch {}
    }
  } finally {
    try { if (fs.existsSync(tmpPatch)) fs.unlinkSync(tmpPatch); } catch {}
    try { if (fs.existsSync(metaOut)) fs.unlinkSync(metaOut); } catch {}
  }

  return {
    exitCode,
    meta,
    stderrBuf,
    providerId: patchBuilt.providerId,
    modelId: patchBuilt.modelId,
    effort: patchBuilt.effort
  };
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help || (!args.promptFile && !args.dryRunPatch)) {
    console.log("Usage: node dispatch.mjs --role builder|verifier|scout --prompt-file <file> [--pa | --cwd <dir>] [--provider <id>] [--model <id>] [--effort <tier>] [--session-id <id>] [--timeout <sec>] [--out <report.md>] [--dry-run-patch]");
    process.exit(args.help ? 0 : 2);
  }
  if (!["builder", "verifier", "scout"].includes(args.role)) throw new Error("Unknown role");
  if (args.role === "verifier" && args.sessionId) {
    console.error("[dispatch] ERROR: Verifier MUST run in a fresh isolated session (do not pass --session-id).");
    process.exit(2);
  }

  const builderCfg = loadBuilderConfig({ initialize: !args.dryRunPatch });
  const roleCfg = builderCfg.roles?.[args.role] || builderCfg.roles?.builder || {};
  const cwd = args.cwd || (args.pa && (builderCfg.routing?.paCwd || PA_CWD) ? (builderCfg.routing?.paCwd || PA_CWD) : (builderCfg.routing?.defaultCwd || DEFAULT_CWD));
  const permission = args.permissionExplicit ? args.permission : (roleCfg.permission || args.permission);
  const timeoutSec = args.timeoutExplicit ? args.timeoutSec : (roleCfg.timeoutSec || args.timeoutSec);
  const primaryProvider = args.provider || roleCfg.provider || "codearts";
  const primaryModel = args.model || (args.provider && args.provider !== roleCfg.provider ? "" : roleCfg.model);
  const effort = args.effort || roleCfg.effort || "";

  if (!args.dryRunPatch) fs.mkdirSync(cwd, { recursive: true });

  let attempt = await runSingleAttempt({
    args,
    builderCfg,
    cwd,
    providerId: primaryProvider,
    modelId: primaryModel,
    effort,
    permission,
    timeoutSec
  });

  if (attempt.dryRun) {
    console.log(JSON.stringify({
      ok: true,
      dryRun: true,
      role: args.role,
      cwd,
      provider: attempt.providerId,
      model: attempt.modelId,
      effort: attempt.effort,
      permission,
      timeoutSec,
      envInjectedKeys: attempt.envInjectedKeys,
      yamlBytes: Buffer.byteLength(attempt.yaml, "utf8")
    }, null, 2));
    return;
  }

  const attemptFailed = (res) =>
    !res || res.exitCode !== 0 || !res.meta?.sessionId || res.meta?.reason?.kind === "error";

  // Automatic fallback if primary gateway failed and user did not pin --provider
  if (attemptFailed(attempt) && !args.provider && roleCfg.fallbackProvider) {
    console.error(`[dispatch] primary ${primaryProvider}/${primaryModel} failed (rc=${attempt.exitCode}, reason=${attempt.meta?.reason?.kind || "none"}), falling back to ${roleCfg.fallbackProvider}/${roleCfg.fallbackModel || "(default)"}...`);
    attempt = await runSingleAttempt({
      args,
      builderCfg,
      cwd,
      providerId: roleCfg.fallbackProvider,
      modelId: roleCfg.fallbackModel || "",
      effort,
      permission,
      timeoutSec
    });
  }

  if (attemptFailed(attempt)) {
    const errMsg = attempt.meta?.reason?.error?.message || attempt.stderrBuf.trim() || `rc=${attempt.exitCode}`;
    console.error(`[dispatch] FAILED: ${errMsg}`);
    process.exit(attempt.exitCode || 1);
  }

  const report = extractReport(attempt.meta.sessionId);
  if (args.outFile && report?.finalText !== undefined) {
    fs.mkdirSync(path.dirname(path.resolve(args.outFile)), { recursive: true });
    fs.writeFileSync(args.outFile, report.finalText, "utf8");
  }

  console.log(JSON.stringify({
    ok: true,
    role: args.role,
    provider: attempt.providerId,
    model: attempt.modelId,
    effort: attempt.effort || null,
    sessionId: attempt.meta.sessionId,
    preset: attempt.meta.preset,
    cwd: attempt.meta.cwd,
    elapsedSec: Number(((attempt.meta.elapsedMs || 0) / 1000).toFixed(1)),
    steps: report?.steps ?? 0,
    toolCalls: report?.toolCalls ?? 0,
    toolErrors: report?.toolErrors ?? 0,
    sumInput: report?.sumInput ?? 0,
    sumOutput: report?.sumOutput ?? 0,
    sumTotal: report?.sumTotal ?? 0,
    cacheHitPct: report?.cacheHitPct ?? 0,
    outFile: args.outFile || null,
  }, null, 2));
}

main().catch((err) => {
  console.error("[dispatch] fatal:", err?.stack || String(err));
  process.exit(1);
});
