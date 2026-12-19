import fs from "node:fs";
import os from "node:os";
import http from "node:http";
import path from "node:path";
import zlib from "node:zlib";
import crypto from "node:crypto";
import { fileURLToPath } from "node:url";
import {
  discoverLocalDshConfig,
  loadBuilderConfig,
  saveBuilderConfig,
  testProviderConnection,
  toPublicBuilderConfig
} from "./builder-config.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

const BIND_HOST = "127.0.0.1";
const DEFAULT_PORT = 49188;
const ZSTD_MAGIC = Buffer.from([0x28, 0xb5, 0x2f, 0xfd]);
const MAX_PREVIEW_CHARS = 12000;
const MAX_SESSIONS_RETURNED = 40;
const RUNNING_RECENCY_MS = 10 * 60 * 1000;

function getCliArg(prefix) {
  for (const arg of process.argv.slice(2)) {
    if (arg.startsWith(prefix)) return arg.slice(prefix.length).trim();
  }
  return undefined;
}

function resolvePort() {
  const cli = getCliArg("--port=");
  if (cli !== undefined) {
    const n = Number(cli);
    if (Number.isFinite(n) && n >= 0) return n;
  }
  const envPort = Number(process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || "");
  if (Number.isFinite(envPort) && envPort > 0) return envPort;
  return DEFAULT_PORT;
}

function resolveAuthToken() {
  const cli = getCliArg("--token=");
  if (cli !== undefined) return cli;
  return (
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ??
    process.env.ANTIGRAVITY_SIDECAR_AUTH_TOKEN ??
    process.env.ANTIGRAVITY_SIDECAR_WEB_TOKEN ??
    ""
  ).trim();
}

function safeTokenEquals(a, b) {
  if (!a || !b) return false;
  const ba = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function isAllowedHostHeader(hostHeader) {
  const h = String(hostHeader || "").trim().toLowerCase();
  if (!h) return true;
  return (
    /^127\.0\.0\.1(?::\d+)?$/.test(h) ||
    /^localhost(?::\d+)?$/.test(h) ||
    /^\[::1\](?::\d+)?$/.test(h)
  );
}

function extractPresentedToken(req, urlObj) {
  const hdr =
    typeof req.headers["x-sidecar-token"] === "string"
      ? req.headers["x-sidecar-token"].trim()
      : "";
  if (hdr) return hdr;
  const auth =
    typeof req.headers.authorization === "string"
      ? req.headers.authorization.trim()
      : "";
  if (auth.toLowerCase().startsWith("bearer ")) {
    const b = auth.slice(7).trim();
    if (b) return b;
  }
  return (urlObj.searchParams.get("token") || "").trim();
}

function escapeJsonForHtmlScript(value) {
  return JSON.stringify(value)
    .replace(/</g, "\\u003c")
    .replace(/>/g, "\\u003e")
    .replace(/&/g, "\\u0026")
    .replace(/\u2028/g, "\\u2028")
    .replace(/\u2029/g, "\\u2029");
}

function truncateText(text, maxChars = MAX_PREVIEW_CHARS) {
  const s = typeof text === "string" ? text : String(text ?? "");
  if (s.length <= maxChars) return { text: s, truncated: false, totalChars: s.length };
  return {
    text: s.slice(0, maxChars) + `\n... [已截断，共 ${s.length.toLocaleString()} 字符]`,
    truncated: true,
    totalChars: s.length
  };
}

function decodeWorkspaceSlug(slug) {
  // e.g. --D-Gemini~0020WorkSpace-Codebase-PA~667A~80FD~4F53--
  const stripped = String(slug || "").replace(/^--+|--+$/g, "");
  const decoded = stripped.replace(/~([0-9a-fA-F]{4})/g, (_, hex) =>
    String.fromCharCode(parseInt(hex, 16))
  );
  return decoded.replace(/^([A-Za-z])-/, "$1:\\").replace(/-/g, "\\");
}

function inferRole(textHint, filenameHint = "") {
  const f = filenameHint.toLowerCase();
  if (f.includes("verifier") || f.includes("verify")) return "Verifier";
  if (f.includes("builder") || f.includes("build")) return "Builder";
  if (f.includes("preflight") || f.includes("check")) return "Preflight";
  const t = String(textHint || "").slice(0, 500);
  if (/独立验收|Verifier|验收官|验收清单/i.test(t)) return "Verifier";
  if (/Builder|阶段二|执行工程师|完成修改/i.test(t)) return "Builder";
  if (/只读排查|只读预检|阶段一/i.test(t)) return "Scout";
  return "DSH";
}

function decompressMultiFrameZstd(buf) {
  if (!buf || buf.length < 4) return "";
  const offsets = [];
  let idx = 0;
  while ((idx = buf.indexOf(ZSTD_MAGIC, idx)) !== -1) {
    offsets.push(idx);
    idx += 4;
  }
  if (offsets.length === 0) return "";
  offsets.push(buf.length);
  const chunks = [];
  let startIdx = 0;
  for (let k = 1; k < offsets.length; k++) {
    try {
      const slice = buf.subarray(offsets[startIdx], offsets[k]);
      chunks.push(zlib.zstdDecompressSync(slice));
      startIdx = k;
    } catch {
      // Either false magic inside compressed stream or trailing incomplete frame
    }
  }
  return chunks.length > 0 ? Buffer.concat(chunks).toString("utf8") : "";
}

function readTextSmart(filePath) {
  const raw = fs.readFileSync(filePath);
  if (raw.length >= 2 && raw[0] === 0xff && raw[1] === 0xfe) {
    return raw.subarray(2).toString("utf16le");
  }
  if (raw.length >= 3 && raw[0] === 0xef && raw[1] === 0xbb && raw[2] === 0xbf) {
    return raw.subarray(3).toString("utf8");
  }
  return raw.toString("utf8");
}

function extractTextFromContent(content) {
  if (typeof content === "string") return content;
  if (!Array.isArray(content)) return "";
  const out = [];
  for (const part of content) {
    if (!part) continue;
    if (typeof part === "string") out.push(part);
    else if (part.type === "text" && typeof part.text === "string") out.push(part.text);
  }
  return out.join("\n").trim();
}

function summarizeToolInput(toolName, rawArgs) {
  let obj = rawArgs;
  if (typeof rawArgs === "string") {
    try {
      obj = JSON.parse(rawArgs);
    } catch {
      return rawArgs.slice(0, 140);
    }
  }
  if (!obj || typeof obj !== "object") return "";
  if (obj.description) return String(obj.description);
  if (obj.command) return String(obj.command).replace(/\s+/g, " ").slice(0, 140);
  if (obj.path) return String(obj.path);
  if (obj.pattern) return `${obj.pattern}${obj.path ? " @ " + obj.path : ""}`;
  if (obj.todos && Array.isArray(obj.todos)) {
    const done = obj.todos.filter((t) => t.status === "completed" || t.status === "done").length;
    return `更新 TODO 列表 (${done}/${obj.todos.length} 完成)`;
  }
  return JSON.stringify(obj).slice(0, 140);
}

function parseZstdSession(filePath, stat, workspaceSlug) {
  const buf = fs.readFileSync(filePath);
  const text = decompressMultiFrameZstd(buf);
  const rawLines = text.split(/\r?\n/).filter(Boolean);

  let sessionId = path.basename(path.dirname(filePath));
  let cwd = decodeWorkspaceSlug(workspaceSlug);
  let createdAt = stat.birthtimeMs || stat.mtimeMs;
  let title = "";
  let provider = "";
  let model = "";
  let contextWindow = 0;
  let permissionPreset = "";
  let firstUserText = "";

  let turns = 0;
  let steps = 0;
  let openTurns = 0;
  let completedTurns = 0;
  let latestTotalTokens = 0;
  let latestCacheReadTokens = 0;
  let latestInputTokens = 0;
  const usageByStep = new Map();
  function recordUsage(u, step) {
    if (!u) return;
    const inp = Number(u.inputTokens ?? u.input ?? 0);
    const out = Number(u.outputTokens ?? u.output ?? 0);
    const cr = Number(u.cacheReadTokens ?? u.cacheRead ?? 0);
    const tot = Number(u.totalTokens || u.total || inp + out + cr);
    const key = `${turns}:${step ?? steps}`;
    const old = usageByStep.get(key);
    if (!tot || (old && old.tot >= tot)) return;
    usageByStep.set(key, { inp, out, cr, tot });
    latestInputTokens = inp;
    latestCacheReadTokens = cr;
    latestTotalTokens = tot;
    sumInput += inp - (old?.inp ?? 0);
    sumOutput += out - (old?.out ?? 0);
    sumCacheRead += cr - (old?.cr ?? 0);
  }
  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let toolCallCount = 0;
  let todos = [];

  const events = [];
  const toolEventByCallId = new Map();
  let lastTs = createdAt;
  let activeTool = null;

  for (const line of rawLines) {
    let e;
    try {
      e = JSON.parse(line);
    } catch {
      continue;
    }
    if (!e) continue;
    const ts = typeof e.time === "number" ? e.time : lastTs;
    if (ts > lastTs) lastTs = ts;
    const d = e.data || {};

    switch (e.type) {
      case "session": {
        if (typeof e.id === "string" && e.id) sessionId = e.id;
        if (e.cwd) cwd = e.cwd;
        if (typeof e.createdAt === "number") createdAt = e.createdAt;
        break;
      }
      case "permission/preset":
        if (d.preset) permissionPreset = String(d.preset);
        break;
      case "request/context":
        if (d.provider) provider = String(d.provider);
        if (d.model) model = String(d.model);
        if (typeof d.contextWindow === "number") contextWindow = d.contextWindow;
        break;
      case "request/header":
        if (d.header?.config?.provider && !provider) provider = String(d.header.config.provider);
        if (d.header?.config?.model && !model) model = String(d.header.config.model);
        break;
      case "session/title":
        if (d.title) title = String(d.title);
        break;
      case "user/message": {
        const msgText = extractTextFromContent(d.content || d.message?.content);
        if (msgText) {
          if (!firstUserText) firstUserText = msgText;
          const prev = truncateText(msgText, 6000);
          events.push({
            idx: events.length,
            ts,
            kind: "user",
            turn: turns || 1,
            text: prev.text,
            truncated: prev.truncated
          });
        }
        break;
      }
      case "turn/start":
        turns = Math.max(turns + 1, Number(d.turn || 0));
        openTurns++;
        events.push({
          idx: events.length,
          ts,
          kind: "status",
          label: `Turn ${d.turn || turns} 开始`
        });
        break;
      case "turn/end":
        openTurns = Math.max(0, openTurns - 1);
        completedTurns++;
        events.push({
          idx: events.length,
          ts,
          kind: "status",
          label: `Turn ${d.turn || turns} 结束 (${d.reason?.kind || "completed"})`,
          done: true
        });
        break;
      case "step/start":
        steps++;
        break;
      case "step/end": {
        recordUsage(d.usage, d.step);
        break;
      }
      case "todo/write":
        if (Array.isArray(d.todos)) todos = d.todos;
        break;
      case "assistant/message": {
        const msg = d.message || d;
        recordUsage(msg.usage || d.usage, d.step);
        const parts = Array.isArray(msg.content) ? msg.content : [{ type: "text", text: msg.content }];
        for (const p of parts) {
          if (typeof p?.text !== "string") continue;
          if ((p.type === "reasoning" || p.type === "thinking") && p.text && p.text.trim()) {
            const prev = truncateText(p.text.trim(), 6000);
            events.push({
              idx: events.length,
              ts,
              kind: "thinking",
              turn: d.turn || turns,
              step: d.step || steps,
              text: prev.text,
              truncated: prev.truncated
            });
          } else if (p.type === "text" && p.text && p.text.trim()) {
            const prev = truncateText(p.text.trim(), MAX_PREVIEW_CHARS);
            events.push({
              idx: events.length,
              ts,
              kind: "text",
              turn: d.turn || turns,
              step: d.step || steps,
              text: prev.text,
              truncated: prev.truncated
            });
          }
        }
        break;
      }
      case "tool/call": {
        toolCallCount++;
        const callId = String(d.callId || `call_${events.length}`);
        const name = String(d.name || d.tool || "tool");
        const rawArgs = d.arguments ?? d.input ?? "";
        const argStr =
          typeof rawArgs === "string" ? rawArgs : JSON.stringify(rawArgs, null, 2);
        const summary = summarizeToolInput(name, rawArgs);
        const ev = {
          idx: events.length,
          ts,
          kind: "tool",
          turn: d.turn || turns,
          step: d.step || steps,
          callId,
          tool: name,
          summary,
          input: truncateText(argStr, 4000).text,
          output: "",
          status: "running"
        };
        events.push(ev);
        toolEventByCallId.set(callId, ev);
        activeTool = `${name}: ${summary}`.slice(0, 80);
        break;
      }
      case "tool/result": {
        const msg = d.message || d;
        const callId = String(
          msg.toolCallId || msg.source?.callId || d.callId || ""
        );
        const resultText =
          extractTextFromContent(msg.content) ||
          (typeof d.result === "string" ? d.result : JSON.stringify(d.result ?? ""));
        const isErr = Boolean(msg.isError || d.isError || /\[exit code:\s*[1-9]/.test(resultText));
        const ev = toolEventByCallId.get(callId);
        const prev = truncateText(resultText, 8000);
        if (ev) {
          ev.output = prev.text;
          ev.outputTruncated = prev.truncated;
          ev.status = isErr ? "error" : "completed";
          ev.durationMs = Math.max(0, ts - ev.ts);
        } else {
          events.push({
            idx: events.length,
            ts,
            kind: "tool",
            callId,
            tool: "tool_result",
            summary: callId,
            input: "",
            output: prev.text,
            outputTruncated: prev.truncated,
            status: isErr ? "error" : "completed"
          });
        }
        activeTool = null;
        break;
      }
      default:
        break;
    }
  }

  // Promote last assistant text of a completed turn to `final` for emphasis
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i].kind === "text") {
      if (openTurns === 0 && completedTurns > 0) events[i].kind = "final";
      break;
    }
    if (events[i].kind === "tool") break;
  }

  const ageMs = Date.now() - stat.mtimeMs;
  let status = "idle";
  if (openTurns > 0 && ageMs < RUNNING_RECENCY_MS) status = "running";
  else if (completedTurns > 0) status = "completed";

  // If still marked running but has no running tool, show step info
  if (status !== "running") {
    activeTool = null;
    for (const ev of events) {
      if (ev.kind === "tool" && ev.status === "running") ev.status = "completed";
    }
  }

  const cacheDenom = latestInputTokens + latestCacheReadTokens;
  const cacheHitPct =
    cacheDenom > 0
      ? Math.round((latestCacheReadTokens / cacheDenom) * 100)
      : sumInput + sumCacheRead > 0
      ? Math.round((sumCacheRead / (sumInput + sumCacheRead)) * 100)
      : 0;

  const durationMs = Math.max(0, lastTs - createdAt);
  const role = inferRole(firstUserText || title);
  const wsName = path.basename(cwd) || cwd;
  const cleanTitle = (title || firstUserText.split(/\r?\n/)[0] || sessionId).slice(0, 64);

  return {
    id: `zstd:${path.basename(path.dirname(filePath))}`,
    rawId: sessionId,
    source: "zstd",
    filePath,
    role,
    label: cleanTitle,
    cwd,
    workspaceName: wsName,
    provider: provider || "dsh",
    model: model || "unknown",
    contextWindow,
    permissionPreset,
    status,
    activeTool,
    turns,
    steps,
    toolCallCount,
    totalTokens: latestTotalTokens || sumInput + sumOutput + sumCacheRead,
    inputTokens: sumInput,
    outputTokens: sumOutput,
    cacheReadTokens: sumCacheRead,
    cacheHitPct,
    durationMs,
    createdAt,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    todos,
    events
  };
}

function parseNdjsonRun(filePath, stat) {
  const raw = readTextSmart(filePath);
  const lines = raw.split(/\r?\n/).filter(Boolean);
  const baseName = path.basename(filePath, path.extname(filePath));

  let sessionId = baseName;
  let cwd = "";
  let turns = 0;
  let steps = 0;
  let toolCallCount = 0;
  let latestTotalTokens = 0;
  let latestInputTokens = 0;
  let latestCacheReadTokens = 0;
  let sumInput = 0;
  let sumOutput = 0;
  let sumCacheRead = 0;
  let hasFinal = false;
  let activeTool = null;
  let todos = [];

  const events = [];
  const toolByCallId = new Map();

  for (const line of lines) {
    if (!line.startsWith("{")) continue;
    let obj;
    try {
      obj = JSON.parse(line);
    } catch {
      continue;
    }
    switch (obj.type) {
      case "session":
        if (obj.sessionId) sessionId = obj.sessionId;
        if (obj.cwd) cwd = obj.cwd;
        break;
      case "status":
        if (obj.phase === "turn_start") {
          hasFinal = false;
          turns = Math.max(turns + 1, Number(obj.turn || 0));
          events.push({ idx: events.length, ts: stat.mtimeMs, kind: "status", label: `Turn ${obj.turn || turns} 开始` });
        } else if (obj.phase === "step_start") {
          steps++;
        } else if (obj.phase === "step_end" && obj.usage) {
          const inp = Number(obj.usage.inputTokens || 0);
          const out = Number(obj.usage.outputTokens || 0);
          const cr = Number(obj.usage.cacheReadTokens || 0);
          const tot = Number(obj.usage.totalTokens || inp + out + cr);
          latestInputTokens = inp;
          latestCacheReadTokens = cr;
          latestTotalTokens = tot;
          sumInput += inp;
          sumOutput += out;
          sumCacheRead += cr;
        } else if (obj.phase === "turn_end") {
          hasFinal = true;
          events.push({
            idx: events.length,
            ts: stat.mtimeMs,
            kind: "status",
            label: `Turn ${obj.turn || turns} 结束 (${obj.reason?.kind || "completed"})`,
            done: true
          });
        }
        break;
      case "thinking":
        if (typeof obj.text === "string" && obj.text.trim()) {
          const prev = truncateText(obj.text.trim(), 6000);
          events.push({ idx: events.length, ts: stat.mtimeMs, kind: "thinking", turn: turns, step: steps, text: prev.text, truncated: prev.truncated });
        }
        break;
      case "tool_call": {
        toolCallCount++;
        const callId = String(obj.callId || `call_${events.length}`);
        const tool = String(obj.tool || "tool");
        if (tool === "todo_write" && Array.isArray(obj.input?.todos)) {
          todos = obj.input.todos;
        }
        const summary = summarizeToolInput(tool, obj.input);
        const ev = {
          idx: events.length,
          ts: stat.mtimeMs,
          kind: "tool",
          turn: turns,
          step: steps,
          callId,
          tool,
          summary,
          input: truncateText(JSON.stringify(obj.input ?? {}, null, 2), 4000).text,
          output: "",
          status: "running"
        };
        events.push(ev);
        toolByCallId.set(callId, ev);
        activeTool = `${tool}: ${summary}`.slice(0, 80);
        break;
      }
      case "tool_result": {
        const callId = String(obj.callId || "");
        const resText = typeof obj.result === "string" ? obj.result : JSON.stringify(obj.result ?? "");
        const isErr = obj.status === "error" || /\[exit code:\s*[1-9]/.test(resText);
        const ev = toolByCallId.get(callId);
        const prev = truncateText(resText, 8000);
        if (ev) {
          ev.output = prev.text;
          ev.outputTruncated = prev.truncated;
          ev.status = isErr ? "error" : "completed";
        }
        activeTool = null;
        break;
      }
      case "text":
        if (typeof obj.text === "string" && obj.text.trim()) {
          const prev = truncateText(obj.text.trim(), MAX_PREVIEW_CHARS);
          events.push({ idx: events.length, ts: stat.mtimeMs, kind: "text", turn: turns, step: steps, text: prev.text, truncated: prev.truncated });
        }
        break;
      case "final":
        hasFinal = true;
        activeTool = null;
        if (typeof obj.text === "string" && obj.text.trim()) {
          const prev = truncateText(obj.text.trim(), MAX_PREVIEW_CHARS);
          events.push({ idx: events.length, ts: stat.mtimeMs, kind: "final", turn: turns, step: steps, text: prev.text, truncated: prev.truncated });
        }
        break;
      default:
        break;
    }
  }

  const ageMs = Date.now() - stat.mtimeMs;
  const status = hasFinal ? "completed" : ageMs < RUNNING_RECENCY_MS ? "running" : "idle";
  if (status !== "running") {
    activeTool = null;
    for (const ev of events) {
      if (ev.kind === "tool" && ev.status === "running") ev.status = "completed";
    }
  }

  const cacheDenom = latestInputTokens + latestCacheReadTokens;
  const cacheHitPct = cacheDenom > 0 ? Math.round((latestCacheReadTokens / cacheDenom) * 100) : 0;
  const role = inferRole(events.find((e) => e.kind === "final")?.text || "", baseName);

  return {
    id: `ndjson:${Buffer.from(filePath, "utf8").toString("base64url")}`,
    rawId: sessionId,
    source: "ndjson",
    filePath,
    role,
    label: baseName,
    cwd,
    workspaceName: cwd ? path.basename(cwd) : "NDJSON",
    provider: "dsh-headless",
    model: "stream",
    contextWindow: 0,
    permissionPreset: "",
    status,
    activeTool,
    turns,
    steps,
    toolCallCount,
    totalTokens: latestTotalTokens || sumInput + sumOutput + sumCacheRead,
    inputTokens: sumInput,
    outputTokens: sumOutput,
    cacheReadTokens: sumCacheRead,
    cacheHitPct,
    durationMs: Math.max(0, stat.mtimeMs - (stat.birthtimeMs || stat.mtimeMs)),
    createdAt: stat.birthtimeMs || stat.mtimeMs,
    mtimeMs: stat.mtimeMs,
    size: stat.size,
    todos,
    events
  };
}

class SessionStore {
  constructor() {
    this.cache = new Map();
    this.dshHome = process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
    this.runsDir = path.join(
      os.homedir(),
      ".gemini",
      "antigravity",
      "plugin_data",
      "dsh-monitor",
      "runs"
    );
    this.brainDir = path.join(os.homedir(), ".gemini", "antigravity", "brain");
    try {
      fs.mkdirSync(this.runsDir, { recursive: true });
    } catch {}
  }

  discoverCandidates() {
    const candidates = [];

    // 1. ~/.dsh/sessions/<ws>/<session>/session.v4.jsonl.zstd
    const sessionsRoot = path.join(this.dshHome, "sessions");
    try {
      if (fs.existsSync(sessionsRoot)) {
        for (const wsEntry of fs.readdirSync(sessionsRoot, { withFileTypes: true })) {
          if (!wsEntry.isDirectory()) continue;
          const wsPath = path.join(sessionsRoot, wsEntry.name);
          let subEntries = [];
          try {
            subEntries = fs.readdirSync(wsPath, { withFileTypes: true });
          } catch {
            continue;
          }
          for (const sEntry of subEntries) {
            if (!sEntry.isDirectory()) continue;
            const zstdFile = path.join(wsPath, sEntry.name, "session.v4.jsonl.zstd");
            try {
              const st = fs.statSync(zstdFile);
              if (st.isFile() && st.size > 0) {
                candidates.push({
                  source: "zstd",
                  filePath: zstdFile,
                  stat: st,
                  workspaceSlug: wsEntry.name,
                  id: `zstd:${sEntry.name}`
                });
              }
            } catch {}
          }
        }
      }
    } catch {}

    // 2. plugin_data/dsh-monitor/runs/*.ndjson
    try {
      if (fs.existsSync(this.runsDir)) {
        for (const entry of fs.readdirSync(this.runsDir, { withFileTypes: true })) {
          if (!entry.isFile() || !entry.name.endsWith(".ndjson")) continue;
          const full = path.join(this.runsDir, entry.name);
          try {
            const st = fs.statSync(full);
            candidates.push({
              source: "ndjson",
              filePath: full,
              stat: st,
              id: `ndjson:${Buffer.from(full, "utf8").toString("base64url")}`
            });
          } catch {}
        }
      }
    } catch {}

    // 3. Recent brain/*/scratch/*.ndjson (last 7 days)
    try {
      if (fs.existsSync(this.brainDir)) {
        const cutoff = Date.now() - 7 * 24 * 60 * 60 * 1000;
        const convDirs = fs
          .readdirSync(this.brainDir, { withFileTypes: true })
          .filter((d) => d.isDirectory())
          .map((d) => {
            const full = path.join(this.brainDir, d.name, "scratch");
            try {
              const st = fs.statSync(full);
              return st.isDirectory() && st.mtimeMs >= cutoff ? { full, mtimeMs: st.mtimeMs } : null;
            } catch {
              return null;
            }
          })
          .filter(Boolean)
          .sort((a, b) => b.mtimeMs - a.mtimeMs)
          .slice(0, 12);

        for (const dir of convDirs) {
          try {
            for (const f of fs.readdirSync(dir.full, { withFileTypes: true })) {
              if (!f.isFile() || !f.name.endsWith(".ndjson")) continue;
              const full = path.join(dir.full, f.name);
              const st = fs.statSync(full);
              if (st.size > 0) {
                candidates.push({
                  source: "ndjson",
                  filePath: full,
                  stat: st,
                  id: `ndjson:${Buffer.from(full, "utf8").toString("base64url")}`
                });
              }
            }
          } catch {}
        }
      }
    } catch {}

    candidates.sort((a, b) => b.stat.mtimeMs - a.stat.mtimeMs);
    return candidates.slice(0, MAX_SESSIONS_RETURNED);
  }

  getParsed(cand) {
    const key = cand.filePath;
    const cached = this.cache.get(key);
    if (
      cached &&
      cached.mtimeMs === cand.stat.mtimeMs &&
      cached.size === cand.stat.size &&
      !(cached.data.status === "running" && Date.now() - cached.mtimeMs >= RUNNING_RECENCY_MS)
    ) {
      return cached.data;
    }
    const data =
      cand.source === "zstd"
        ? parseZstdSession(cand.filePath, cand.stat, cand.workspaceSlug)
        : parseNdjsonRun(cand.filePath, cand.stat);
    this.cache.set(key, {
      mtimeMs: cand.stat.mtimeMs,
      size: cand.stat.size,
      data
    });
    if (this.cache.size > 60) {
      const oldestKey = this.cache.keys().next().value;
      this.cache.delete(oldestKey);
    }
    return data;
  }

  listSummaries() {
    const cands = this.discoverCandidates();
    return cands.map((c) => {
      try {
        const p = this.getParsed(c);
        return {
          id: p.id,
          rawId: p.rawId,
          source: p.source,
          role: p.role,
          label: p.label,
          cwd: p.cwd,
          workspaceName: p.workspaceName,
          provider: p.provider,
          model: p.model,
          status: p.status,
          activeTool: p.activeTool,
          turns: p.turns,
          steps: p.steps,
          toolCallCount: p.toolCallCount,
          totalTokens: p.totalTokens,
          cacheHitPct: p.cacheHitPct,
          durationMs: p.durationMs,
          mtimeMs: p.mtimeMs,
          size: p.size,
          todoCount: p.todos.length,
          todoDone: p.todos.filter((t) => t.status === "completed" || t.status === "done").length
        };
      } catch {
        return null;
      }
    }).filter(Boolean);
  }

  getSessionDetail(id) {
    const cands = this.discoverCandidates();
    const match = id ? cands.find((c) => c.id === id) : cands[0];
    if (!match) return null;
    try {
      return this.getParsed(match);
    } catch {
      return null;
    }
  }
}

function sendJson(res, status, data) {
  const body = Buffer.from(JSON.stringify(data), "utf8");
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": String(body.byteLength),
    "Cache-Control": "no-store",
    "X-Content-Type-Options": "nosniff"
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 262144) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on("data", (c) => {
      total += c.length;
      if (total > maxBytes) {
        reject(new Error("payload_too_large"));
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8").trim();
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error("invalid_json"));
      }
    });
    req.on("error", reject);
  });
}

function isAllowedLoopbackOrigin(originHeader) {
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(
    String(originHeader || "").trim()
  );
}

function rewriteAssetUrls(html, reqToken) {
  if (!reqToken) return html;
  const tp = `token=${encodeURIComponent(reqToken)}`;
  return html.replace(
    /\b(href|src)=(["'])(\/[^"'\s>]*)\2/g,
    (match, attr, quote, urlPath) => {
      if (urlPath.startsWith("//") || /[?&]token=/.test(urlPath)) return match;
      const sep = urlPath.includes("?") ? "&" : "?";
      return `${attr}=${quote}${urlPath}${sep}${tp}${quote}`;
    }
  );
}

const FALLBACK_PRELOAD_JS = `(function() {
  window.sidecar = window.sidecar || { conversationId: "" };
})();\n`;

const UI_CSP = [
  "default-src 'self'",
  "script-src 'self'",
  "style-src 'self' 'unsafe-inline'",
  "img-src 'self' data: blob:",
  "font-src 'self' data: blob:",
  "connect-src 'self' http://127.0.0.1:* http://localhost:*",
  "object-src 'none'",
  "base-uri 'none'"
].join("; ");

async function main() {
  const port = resolvePort();
  const token = resolveAuthToken();
  const store = new SessionStore();
  const uiPath = path.join(__dirname, "ui.html");
  const appJsPath = path.join(__dirname, "app.js");
  let listeningPort = port || DEFAULT_PORT;

  const activeClients = new Set();
  let shuttingDown = false;
  let bootMtimeMs = 0;
  try {
    bootMtimeMs = fs.statSync(__filename).mtimeMs;
  } catch {}

  const checkSelfUpdated = () => {
    if (!bootMtimeMs || shuttingDown) return;
    try {
      if (fs.statSync(__filename).mtimeMs !== bootMtimeMs) {
        setTimeout(() => gracefulShutdown(), 150);
      }
    } catch {}
  };

  const server = http.createServer((req, res) => {
    if (!isAllowedHostHeader(req.headers.host)) {
      sendJson(res, 403, { error: "forbidden_host" });
      return;
    }

    const origin = typeof req.headers.origin === "string" ? req.headers.origin.trim() : "";
    if (origin) {
      if (isAllowedLoopbackOrigin(origin)) {
        res.setHeader("Access-Control-Allow-Origin", origin);
        res.setHeader("Vary", "Origin");
        res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
        res.setHeader("Access-Control-Allow-Headers", "Content-Type, X-Sidecar-Token, Authorization");
      } else if (req.method === "OPTIONS") {
        sendJson(res, 403, { error: "forbidden_origin" });
        return;
      }
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = URL.parse(req.url || "/", `http://${BIND_HOST}:${listeningPort}`);
    if (!urlObj) return sendJson(res, 400, { error: "invalid_url" });
    const pathname = urlObj.pathname;

    if (req.method === "GET" && pathname === "/healthz") {
      sendJson(res, 200, { ok: true, service: "dsh-monitor", dshHome: store.dshHome });
      checkSelfUpdated();
      return;
    }

    if (req.method === "GET" && pathname === "/preload.js") {
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(FALLBACK_PRELOAD_JS);
      return;
    }

    if (req.method === "GET" && pathname === "/app.js") {
      const jsBuf = fs.readFileSync(appJsPath);
      res.writeHead(200, {
        "Content-Type": "application/javascript; charset=utf-8",
        "Content-Length": String(jsBuf.byteLength),
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff"
      });
      res.end(jsBuf);
      return;
    }

    if (req.method === "GET" && (pathname === "/" || pathname === "/ui.html")) {
      const reqToken = extractPresentedToken(req, urlObj);
      if (token && !safeTokenEquals(reqToken, token)) {
        sendJson(res, 401, { error: "unauthorized" });
        return;
      }
      res.setHeader("Referrer-Policy", "no-referrer");
      let html = fs.readFileSync(uiPath, "utf8");
      const boot = {
        token: reqToken,
        initialSessionId: (urlObj.searchParams.get("session") || "").trim(),
        dshHome: store.dshHome,
        runsDir: store.runsDir
      };
      html = html.replace(
        "/*__DSH_MONITOR_BOOT_JSON__*/",
        () => escapeJsonForHtmlScript(boot)
      );
      html = rewriteAssetUrls(html, reqToken);
      res.writeHead(200, {
        "Content-Type": "text/html; charset=utf-8",
        "Cache-Control": "no-store",
        "Content-Security-Policy": UI_CSP,
        "X-Content-Type-Options": "nosniff"
      });
      res.end(html);
      checkSelfUpdated();
      return;
    }

    if (pathname.startsWith("/api/")) {
      if (token) {
        const presented = extractPresentedToken(req, urlObj);
        if (!safeTokenEquals(presented, token)) {
          sendJson(res, 401, { error: "unauthorized" });
          return;
        }
      }

      if (req.method === "GET" && pathname === "/api/sessions") {
        const sessions = store.listSummaries();
        sendJson(res, 200, { sessions, now: Date.now() });
        return;
      }

      if (req.method === "GET" && pathname === "/api/session") {
        const id = (urlObj.searchParams.get("id") || "").trim();
        const detail = store.getSessionDetail(id);
        if (!detail) {
          sendJson(res, 404, { error: "no_session_found" });
          return;
        }
        sendJson(res, 200, { session: detail, now: Date.now() });
        return;
      }

      if (req.method === "GET" && pathname === "/api/builder-config") {
        sendJson(res, 200, { ok: true, config: toPublicBuilderConfig(loadBuilderConfig()) });
        return;
      }

      if (req.method === "POST" && pathname === "/api/builder-config") {
        readJsonBody(req)
          .then((body) => {
            const saved = saveBuilderConfig(body);
            sendJson(res, 200, { ok: true, config: toPublicBuilderConfig(saved) });
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err?.message || "bad_request" }));
        return;
      }

      if (req.method === "POST" && pathname === "/api/builder-test") {
        readJsonBody(req)
          .then(async (body) => {
            const result = await testProviderConnection(loadBuilderConfig(), body);
            sendJson(res, 200, result);
          })
          .catch((err) => sendJson(res, 400, { ok: false, error: err?.message || "test_failed" }));
        return;
      }

      if (req.method === "POST" && pathname === "/api/builder-discover") {
        const discovered = discoverLocalDshConfig();
        sendJson(res, 200, {
          ok: true,
          providers: discovered.providers.map((p) => ({
            id: p.id,
            displayName: p.displayName,
            type: p.type,
            enabled: p.enabled,
            baseURL: p.baseURL,
            apiKeyEnv: p.apiKeyEnv,
            models: p.models,
            source: p.source
          })),
          envKeysAvailable: discovered.envKeysAvailable,
          magpieExeExists: discovered.magpieExeExists
        });
        return;
      }

      if (req.method === "GET" && pathname === "/api/stream") {
        // Legacy cached tabs must not pin HTTP/1.1 sockets; short-polling handles live updates.
        res.writeHead(204, { "Cache-Control": "no-store", Connection: "close" });
        res.end();
        return;
      }

      if (false && req.method === "GET" && pathname === "/api/stream_disabled") {
        let watchedId = (urlObj.searchParams.get("id") || "").trim();
        res.writeHead(200, {
          "Content-Type": "text/event-stream; charset=utf-8",
          "Cache-Control": "no-store",
          Connection: "keep-alive",
          "X-Accel-Buffering": "no"
        });
        let closed = false;
        let lastListSig = "";
        let lastDetailSig = "";

        const writeEvent = (name, payload) => {
          if (closed || res.writableEnded || res.destroyed) return;
          try {
            res.write(`event: ${name}\ndata: ${JSON.stringify(payload)}\n\n`);
          } catch {}
        };

        const tick = () => {
          if (closed) return;
          try {
            const summaries = store.listSummaries();
            const listSig = summaries
              .slice(0, 15)
              .map((s) => `${s.id}:${s.mtimeMs}:${s.size}:${s.status}:${s.steps}`)
              .join("|");
            if (listSig !== lastListSig) {
              lastListSig = listSig;
              writeEvent("sessions", { sessions: summaries, now: Date.now() });
            }
            const targetId = watchedId || (summaries[0]?.id || "");
            if (targetId) {
              const detail = store.getSessionDetail(targetId);
              if (detail) {
                const detailSig = `${detail.id}:${detail.mtimeMs}:${detail.size}:${detail.events.length}:${detail.status}`;
                if (detailSig !== lastDetailSig) {
                  lastDetailSig = detailSig;
                  writeEvent("session", { session: detail, now: Date.now() });
                }
              }
            }
            // Hot-restart if server file updated on disk
            if (bootMtimeMs) {
              const curM = fs.statSync(__filename).mtimeMs;
              if (curM !== bootMtimeMs && !shuttingDown) {
                gracefulShutdown();
              }
            }
          } catch {}
        };

        writeEvent("ready", { ok: true });
        tick();
        const pollTimer = setInterval(tick, 900);
        const pingTimer = setInterval(() => {
          if (!closed && !res.writableEnded) {
            try {
              res.write(": ping\n\n");
            } catch {}
          }
        }, 15000);

        const cleanup = () => {
          if (closed) return;
          closed = true;
          clearInterval(pollTimer);
          clearInterval(pingTimer);
          activeClients.delete(clientObj);
        };
        const clientObj = { res, cleanup };
        activeClients.add(clientObj);
        req.on("close", cleanup);
        res.on("close", cleanup);
        res.on("error", cleanup);
        return;
      }
    }

    sendJson(res, 404, { error: "not_found" });
  });

  const gracefulShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    for (const c of Array.from(activeClients)) {
      c.cleanup();
      try {
        c.res.end();
      } catch {}
    }
    try {
      server.close();
      server.closeAllConnections?.();
    } catch {}
    process.exit(0);
  };

  process.on("SIGINT", gracefulShutdown);
  process.on("SIGTERM", gracefulShutdown);
  process.on("uncaughtException", (err) => console.error("[dsh-monitor] uncaught:", err));
  process.on("unhandledRejection", (err) => console.error("[dsh-monitor] unhandled:", err));

  server.listen(port, BIND_HOST, () => {
    const addr = server.address();
    listeningPort = typeof addr === "object" && addr ? addr.port : port;
    console.log(`[dsh-monitor] listening on http://${BIND_HOST}:${listeningPort} (dshHome=${store.dshHome})`);
  });
}

main().catch((err) => {
  console.error("[dsh-monitor] fatal:", err);
  process.exit(1);
});
