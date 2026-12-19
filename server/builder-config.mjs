import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_CWD = path.join(os.homedir(), "dsh-agents");
const DEFAULT_PA_CWD = "";
const DEFAULT_CODEARTS_MODELS = [
  { id: "deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017" },
  { id: "deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash" },
  { id: "glm-5.3", name: "GLM-5.3" },
  { id: "glm-5.3-flash", name: "GLM-5.3-Flash" },
  { id: "kimi-k3", name: "Kimi K3" },
  { id: "kimi-k3.1-pro", name: "Kimi K3.1 Pro" },
  { id: "openpangu-2.1-pro", name: "OpenPangu 2.1 Pro" }
];

export function getDshHome() {
  return process.env.DSH_HOME || path.join(os.homedir(), ".dsh");
}

export function getBuilderConfigPath() {
  return path.join(
    os.homedir(),
    ".gemini",
    "antigravity",
    "plugin_data",
    "dsh-monitor",
    "builder-config.json"
  );
}

export function maskSecret(val) {
  const s = String(val || "").trim();
  if (!s) return "";
  if (s.length <= 8) return "***";
  return `${s.slice(0, 4)}***${s.slice(-4)}`;
}

export function readLocalEnvAndRefs() {
  const dshHome = getDshHome();
  const vars = {};

  const envPath = path.join(dshHome, ".env");
  if (fs.existsSync(envPath)) {
    try {
      for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
        const line = rawLine.trim();
        if (!line || line.startsWith("#")) continue;
        const eq = line.indexOf("=");
        if (eq > 0) {
          const k = line.slice(0, eq).trim();
          let v = line.slice(eq + 1).trim();
          if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
            v = v.slice(1, -1);
          }
          if (k && v) vars[k] = v;
        }
      }
    } catch {}
  }

  const credPath = path.join(dshHome, ".credentials.yaml");
  if (fs.existsSync(credPath)) {
    try {
      const lines = fs.readFileSync(credPath, "utf8").split(/\r?\n/);
      let inRefs = false;
      for (const line of lines) {
        if (/^refs:\s*$/.test(line)) {
          inRefs = true;
          continue;
        }
        if (inRefs) {
          if (/^\S/.test(line) && line.trim() !== "") {
            inRefs = false;
            continue;
          }
          const m = line.match(/^\s{2}([A-Za-z0-9_]+):\s*(.+?)\s*$/);
          if (m) {
            let v = m[2];
            if ((v.startsWith('"') && v.endsWith('"')) || (v.startsWith("'") && v.endsWith("'"))) {
              v = v.slice(1, -1);
            }
            if (v && !vars[m[1]]) vars[m[1]] = v;
          }
        }
      }
    } catch {}
  }

  return vars;
}

function unquoteYaml(s) {
  const t = String(s || "").trim();
  if ((t.startsWith('"') && t.endsWith('"')) || (t.startsWith("'") && t.endsWith("'"))) {
    return t.slice(1, -1);
  }
  return t;
}

function parseCordisPatchProviders(filePath) {
  if (!fs.existsSync(filePath)) return { piProviders: {}, codeartsModels: [] };
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  const piProviders = {};
  const codeartsModels = [];

  let block = ""; // "pi" | "codearts" | ""
  let inPiProviders = false;
  let curProv = null;
  let inModels = false;
  let curModel = null;
  let inCodeartsModels = false;

  for (const raw of lines) {
    if (/^- id:\s*/.test(raw)) {
      inPiProviders = false;
      curProv = null;
      inModels = false;
      curModel = null;
      inCodeartsModels = false;
      if (/^- id:\s*llm-pi-ai\b/.test(raw)) block = "pi";
      else if (/^- id:\s*llm-codearts\b/.test(raw)) block = "codearts";
      else block = "";
      continue;
    }

    if (block === "codearts") {
      if (/^\s{4}enabledModels:\s*$/.test(raw)) {
        inCodeartsModels = true;
        continue;
      }
      if (inCodeartsModels) {
        const m = raw.match(/^\s{6}-\s+(.+?)\s*$/);
        if (m) {
          const id = unquoteYaml(m[1]);
          if (id) codeartsModels.push({ id, name: id });
          continue;
        }
        if (/^\s{0,4}\S/.test(raw) && raw.trim() !== "") inCodeartsModels = false;
      }
    }

    if (block === "pi") {
      if (/^\s{4}providers:\s*$/.test(raw)) {
        inPiProviders = true;
        continue;
      }
      if (!inPiProviders) continue;

      const provMatch = raw.match(/^\s{6}([A-Za-z0-9_-]+):\s*$/);
      if (provMatch) {
        const pid = provMatch[1];
        curProv = {
          id: pid,
          displayName: pid,
          type: "openai-completions",
          baseURL: pid === "nvidia" ? "https://integrate.api.nvidia.com/v1" : "",
          apiKeyEnv: "",
          models: []
        };
        piProviders[pid] = curProv;
        inModels = false;
        curModel = null;
        continue;
      }

      if (!curProv) continue;
      if (/^\s{8}models:\s*$/.test(raw)) {
        inModels = true;
        curModel = null;
        continue;
      }
      if (inModels && /^\s{8}[A-Za-z0-9_]+:/.test(raw)) {
        inModels = false;
        curModel = null;
      }
      if (!inModels) {
        const kv = raw.match(/^\s{8}([A-Za-z0-9_]+):\s*(.+?)\s*$/);
        if (kv) {
          const k = kv[1];
          const v = unquoteYaml(kv[2]);
          if (k === "displayName") curProv.displayName = v;
          else if (k === "apiKeyEnv") curProv.apiKeyEnv = v;
          else if (k === "api") curProv.type = v;
          else if (k === "baseURL") curProv.baseURL = v;
        }
      } else {
        const idM = raw.match(/^\s{10}-\s+id:\s*(.+?)\s*$/);
        if (idM) {
          const id = unquoteYaml(idM[1]);
          curModel = { id, name: id, contextWindow: 1048576 };
          curProv.models.push(curModel);
          continue;
        }
        if (curModel) {
          const mkv = raw.match(/^\s{12}(name|contextWindow):\s*(.+?)\s*$/);
          if (mkv) {
            if (mkv[1] === "name") curModel.name = unquoteYaml(mkv[2]);
            else if (mkv[1] === "contextWindow") {
              const n = Number(mkv[2]);
              if (Number.isFinite(n) && n > 0) curModel.contextWindow = n;
            }
          }
        }
      }
    }
  }

  return { piProviders, codeartsModels };
}

export function discoverLocalDshConfig() {
  const dshHome = getDshHome();
  const envVars = readLocalEnvAndRefs();
  const webPatch = parseCordisPatchProviders(path.join(dshHome, "profiles", "web", "cordis.patch.yml"));
  const desktopPatch = parseCordisPatchProviders(path.join(dshHome, "profiles", "desktop", "cordis.patch.yml"));

  const codeartsModels = desktopPatch.codeartsModels.length
    ? desktopPatch.codeartsModels
    : DEFAULT_CODEARTS_MODELS;

  const providers = [
    {
      id: "codearts",
      displayName: "CodeArts（内置）",
      type: "codearts",
      enabled: true,
      baseURL: "",
      apiKeyEnv: "",
      apiKey: "",
      models: codeartsModels,
      source: "local-dsh"
    }
  ];

  const mergedPi = { ...desktopPatch.piProviders, ...webPatch.piProviders };
  if (!mergedPi.magpie) {
    mergedPi.magpie = {
      id: "magpie",
      displayName: "Magpie 本地网关",
      type: "openai-completions",
      baseURL: "http://127.0.0.1:3425/v1",
      apiKeyEnv: "MAGPIE_GATEWAY_KEY",
      models: [
        { id: "group/deepseek-v4.1-flash", name: "DeepSeek-v4.1-Flash · routing group", contextWindow: 1048576 },
        { id: "auto/glm-5.3-flash", name: "GLM-5.3-Flash · routing group", contextWindow: 1048576 },
        { id: "codearts/deepseek-v4.1-flash-1017", name: "DeepSeek V4.1 Flash 1017 · CodeArts", contextWindow: 1048576 },
        { id: "codearts/glm-5.3", name: "GLM-5.3 · CodeArts", contextWindow: 1048576 }
      ]
    };
  }

  for (const pid of Object.keys(mergedPi)) {
    const p = mergedPi[pid];
    const hasEnvKey = Boolean(p.apiKeyEnv && (envVars[p.apiKeyEnv] || process.env[p.apiKeyEnv]));
    providers.push({
      id: p.id,
      displayName: p.id === "magpie" ? "Magpie 本地网关" : (p.displayName || p.id),
      type: p.type || "openai-completions",
      enabled: p.id === "magpie" || hasEnvKey,
      baseURL: p.baseURL || "",
      apiKeyEnv: p.apiKeyEnv || "",
      apiKey: "",
      models: Array.isArray(p.models) && p.models.length ? p.models : [],
      source: "local-dsh"
    });
  }

  return {
    providers,
    envKeysAvailable: Object.keys(envVars)
  };
}

export function buildDefaultConfig() {
  const discovered = discoverLocalDshConfig();
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    routing: {
      defaultCwd: DEFAULT_CWD,
      paCwd: DEFAULT_PA_CWD
    },
    roles: {
      builder: {
        provider: "codearts",
        model: "deepseek-v4.1-flash-1017",
        effort: "",
        permission: "danger-full-access",
        timeoutSec: 600,
        fallbackProvider: "magpie",
        fallbackModel: "group/deepseek-v4.1-flash"
      },
      verifier: {
        provider: "codearts",
        model: "deepseek-v4.1-flash-1017",
        effort: "",
        permission: "danger-full-access",
        timeoutSec: 600,
        fallbackProvider: "",
        fallbackModel: ""
      },
      scout: {
        provider: "codearts",
        model: "deepseek-v4.1-flash-1017",
        effort: "",
        permission: "danger-full-access",
        timeoutSec: 420,
        fallbackProvider: "",
        fallbackModel: ""
      }
    },
    providers: discovered.providers
  };
}

function normalizeModelList(rawModels) {
  if (typeof rawModels === "string") {
    return rawModels
      .split(/\r?\n|,/)
      .map((s) => s.trim())
      .filter(Boolean)
      .map((id) => ({ id, name: id, contextWindow: 1048576 }));
  }
  if (!Array.isArray(rawModels)) return [];
  const seen = new Set();
  const out = [];
  for (const m of rawModels) {
    const id = String(typeof m === "string" ? m : m?.id || "").trim();
    if (!id || seen.has(id)) continue;
    seen.add(id);
    out.push({
      id,
      name: String(typeof m === "string" ? id : m?.name || id).trim() || id,
      contextWindow: Number(m?.contextWindow) > 0 ? Number(m.contextWindow) : 1048576
    });
  }
  return out;
}

export function loadBuilderConfig({ initialize = true } = {}) {
  const cfgPath = getBuilderConfigPath();
  if (!fs.existsSync(cfgPath)) {
    const def = buildDefaultConfig();
    if (!initialize) return def;
    try {
      fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
      fs.writeFileSync(cfgPath, JSON.stringify(def, null, 2), "utf8");
    } catch {}
    return def;
  }
  try {
    const raw = JSON.parse(fs.readFileSync(cfgPath, "utf8"));
    const def = buildDefaultConfig();
    return {
      version: 1,
      updatedAt: raw.updatedAt || def.updatedAt,
      routing: {
        defaultCwd: String(raw.routing?.defaultCwd || def.routing.defaultCwd).trim() || DEFAULT_CWD,
        paCwd: String(raw.routing?.paCwd ?? def.routing.paCwd ?? "").trim()
      },
      roles: {
        builder: { ...def.roles.builder, ...(raw.roles?.builder || {}) },
        verifier: { ...def.roles.verifier, ...(raw.roles?.verifier || {}) },
        scout: { ...def.roles.scout, ...(raw.roles?.scout || {}) }
      },
      providers: Array.isArray(raw.providers) && raw.providers.length
        ? raw.providers.map((p) => ({
            id: String(p.id || "").trim(),
            displayName: String(p.displayName || p.id || "").trim(),
            type: String(p.type || "openai-completions").trim(),
            enabled: p.enabled !== false,
            baseURL: String(p.baseURL || "").trim(),
            apiKeyEnv: String(p.apiKeyEnv || "").trim(),
            apiKey: String(p.apiKey || "").trim(),
            models: normalizeModelList(p.models),
            source: p.source || "user"
          })).filter((p) => p.id)
        : def.providers
    };
  } catch {
    return buildDefaultConfig();
  }
}

export function saveBuilderConfig(incoming) {
  if (!incoming || typeof incoming !== "object" || Array.isArray(incoming) ||
      ("providers" in incoming && !Array.isArray(incoming.providers))) {
    throw new Error("配置格式无效");
  }
  const prev = loadBuilderConfig({ initialize: false });
  const prevById = new Map(prev.providers.map((p) => [p.id, p]));

  const nextProviders = Array.isArray(incoming?.providers)
    ? incoming.providers
        .map((p) => {
          const id = String(p?.id || "").trim();
          if (!/^[a-zA-Z0-9_-]+$/.test(id)) throw new Error("Provider ID 仅支持字母、数字、下划线和连字符");
          const old = prevById.get(id);
          let apiKey = old?.apiKey || "";
          if (p.clearApiKey === true) {
            apiKey = "";
          } else if (typeof p.apiKey === "string" && p.apiKey.trim() && p.apiKey.trim() !== "__KEEP__") {
            apiKey = p.apiKey.trim();
          }
          return {
            id,
            displayName: String(p.displayName || id).trim(),
            type: String(p.type || (id === "codearts" ? "codearts" : "openai-completions")).trim(),
            enabled: p.enabled !== false,
            baseURL: String(p.baseURL || "").trim(),
            apiKeyEnv: String(p.apiKeyEnv || "").trim(),
            apiKey,
            models: normalizeModelList(p.models),
            source: old?.source || p.source || "user"
          };
        })
        .filter(Boolean)
    : prev.providers;

  if (!nextProviders.length || new Set(nextProviders.map(p => p.id)).size !== nextProviders.length) {
    throw new Error("至少保留一个 Provider，且 ID 不可重复");
  }

  const sanitizeRole = (roleKey) => {
    const r = incoming?.roles?.[roleKey] || prev.roles[roleKey];
    const t = Number(r?.timeoutSec);
    return {
      provider: String(r?.provider || prev.roles[roleKey].provider).trim(),
      model: String(r?.model ?? prev.roles[roleKey].model).trim(),
      effort: r?.effort !== undefined ? String(r.effort).trim() : (prev.roles[roleKey].effort || ""),
      permission: String(r?.permission || prev.roles[roleKey].permission || "danger-full-access").trim(),
      timeoutSec: Number.isFinite(t) && t >= 30 && t <= 7200 ? t : prev.roles[roleKey].timeoutSec,
      fallbackProvider: String(r?.fallbackProvider ?? prev.roles[roleKey].fallbackProvider ?? "").trim(),
      fallbackModel: String(r?.fallbackModel ?? prev.roles[roleKey].fallbackModel ?? "").trim()
    };
  };

  const next = {
    version: 1,
    updatedAt: new Date().toISOString(),
    routing: {
      defaultCwd: String(incoming?.routing?.defaultCwd || prev.routing.defaultCwd).trim() || DEFAULT_CWD,
      paCwd: String(incoming?.routing?.paCwd ?? prev.routing.paCwd ?? "").trim()
    },
    roles: {
      builder: sanitizeRole("builder"),
      verifier: sanitizeRole("verifier"),
      scout: sanitizeRole("scout")
    },
    providers: nextProviders
  };

  const enabled = new Set(nextProviders.filter(p => p.enabled).map(p => p.id));
  for (const [role, r] of Object.entries(next.roles)) {
    if (!enabled.has(r.provider) || (r.fallbackProvider && !enabled.has(r.fallbackProvider))) {
      throw new Error(`${role} 引用了不存在或未启用的网关`);
    }
    if (!r.model) throw new Error(`${role} 需要填写模型 ID`);
  }
  const cfgPath = getBuilderConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  const tmp = `${cfgPath}.${process.pid}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(next, null, 2), "utf8");
  fs.renameSync(tmp, cfgPath);
  return next;
}

export function toPublicBuilderConfig(cfg) {
  const envVars = readLocalEnvAndRefs();
  return {
    version: cfg.version,
    updatedAt: cfg.updatedAt,
    configPath: getBuilderConfigPath(),
    routing: cfg.routing,
    roles: cfg.roles,
    envKeysAvailable: Object.keys(envVars),
    providers: cfg.providers.map((p) => {
      const envVal = p.apiKeyEnv ? (envVars[p.apiKeyEnv] || process.env[p.apiKeyEnv] || "") : "";
      return {
        id: p.id,
        displayName: p.displayName,
        type: p.type,
        enabled: p.enabled,
        baseURL: p.baseURL,
        apiKeyEnv: p.apiKeyEnv,
        hasApiKey: Boolean(p.apiKey),
        apiKeyMasked: p.apiKey ? maskSecret(p.apiKey) : "",
        envKeyConfigured: Boolean(envVal),
        envKeyMasked: envVal ? maskSecret(envVal) : "",
        models: p.models,
        source: p.source
      };
    })
  };
}

export function resolveProviderRuntime(cfg, providerId) {
  const pid = String(providerId || "").trim();
  const provider = cfg.providers.find((p) => p.id === pid);
  if (!provider || provider.enabled === false) return null;
  const localVars = readLocalEnvAndRefs();
  const envKeyName = provider.apiKeyEnv || (provider.id !== "codearts" ? `DSH_BUILDER_KEY_${provider.id.replace(/[^a-zA-Z0-9_]/g, "_").toUpperCase()}` : "");
  const resolvedKey =
    (provider.apiKey || "").trim() ||
    (envKeyName ? (localVars[envKeyName] || process.env[envKeyName] || "").trim() : "");

  const envInject = {};
  if (envKeyName && resolvedKey) {
    envInject[envKeyName] = resolvedKey;
  }
  return { provider, envKeyName, apiKey: resolvedKey, envInject };
}

export async function testProviderConnection(cfg, input = {}) {
  const providerId = String(input.providerId || input.id || "").trim();
  const stored = cfg.providers.find((p) => p.id === providerId);
  const type = String(input.type || stored?.type || "openai-completions").trim();
  const baseURL = String(input.baseURL ?? stored?.baseURL ?? "").trim().replace(/\/+$/, "");
  const apiKeyEnv = String(input.apiKeyEnv ?? stored?.apiKeyEnv ?? "").trim();
  const localVars = readLocalEnvAndRefs();
  const rawKeyInput = typeof input.apiKey === "string" && input.apiKey.trim() && input.apiKey.trim() !== "__KEEP__"
    ? input.apiKey.trim()
    : (stored?.apiKey || "");
  const apiKey = rawKeyInput || (apiKeyEnv ? (localVars[apiKeyEnv] || process.env[apiKeyEnv] || "").trim() : "");

  if (type === "codearts") {
    const dshHome = getDshHome();
    const pluginPath = path.join(dshHome, "profiles", "desktop", "node_modules", "dsh-codearts", "lib", "index.mjs");
    const accFile = path.join(dshHome, ".codearts-accounts.json");
    const credFile = path.join(dshHome, ".credentials.yaml");
    const hasPlugin = fs.existsSync(pluginPath);
    const hasAuth = fs.existsSync(accFile) || (fs.existsSync(credFile) && /codearts/i.test(fs.readFileSync(credFile, "utf8")));
    return {
      ok: hasPlugin && hasAuth,
      type,
      detail: hasPlugin
        ? (hasAuth ? "dsh-codearts 插件与本地凭据均已就绪" : "已找到 dsh-codearts 插件，但未检测到本地 CodeArts 登录凭据")
        : "未找到 dsh-codearts 插件目录",
      discoveredModels: (stored?.models || DEFAULT_CODEARTS_MODELS).map((m) => m.id)
    };
  }

  if (!baseURL) {
    return { ok: false, error: "未填写网关 Base URL（如 http://127.0.0.1:3425/v1）" };
  }

  const modelsUrl = baseURL.endsWith("/models") ? baseURL : `${baseURL}/models`;
  const headers = { Accept: "application/json" };
  if (apiKey) {
    if (type === "anthropic-messages") headers["x-api-key"] = apiKey;
    else headers.Authorization = `Bearer ${apiKey}`;
  }

  const t0 = Date.now();
  const ac = new AbortController();
  const timer = setTimeout(() => ac.abort(), 6000);
  try {
    const res = await fetch(modelsUrl, { headers, signal: ac.signal, redirect: "error" });
    const latencyMs = Date.now() - t0;
    const text = await res.text();
    let json = null;
    try { json = JSON.parse(text); } catch {}
    if (!res.ok) {
      return {
        ok: false,
        status: res.status,
        latencyMs,
        error: `网关返回 HTTP ${res.status}`
      };
    }
    const list = Array.isArray(json?.data) ? json.data : (Array.isArray(json?.models) ? json.models : []);
    if (!Array.isArray(json?.data) && !Array.isArray(json?.models)) {
      return { ok: false, status: res.status, latencyMs, error: "网关未返回有效模型列表" };
    }
    const discoveredModels = list.map(m => typeof m === "string" ? m : m?.id || m?.name)
      .filter(id => typeof id === "string").map(id => id.trim()).filter(Boolean);
    if (list.length && !discoveredModels.length) return { ok: false, error: "模型 ID 无效" };
    return {
      ok: true,
      status: res.status,
      latencyMs,
      detail: `连接成功（${latencyMs}ms，返回 ${discoveredModels.length} 个模型）`,
      discoveredModels
    };
  } catch (err) {
    const latencyMs = Date.now() - t0;
    const msg = err?.name === "AbortError" ? "请求超时（6s）" : (err?.cause?.code === "ECONNREFUSED" ? "无法连接到网关端口（服务可能未启动）" : (err?.message || String(err)));
    return { ok: false, latencyMs, error: msg };
  } finally {
    clearTimeout(timer);
  }
}

function q(s) {
  return JSON.stringify(String(s ?? ""));
}

export function buildDispatchPatchYaml({
  config,
  providerId,
  modelId,
  effort,
  permission = "danger-full-access",
  runnerPath,
  codeartsPluginPath,
  claudePresetPath,
  claudeCompactionPath
}) {
  const runtime = resolveProviderRuntime(config, providerId);
  if (!runtime) throw new Error(`未知 Provider: ${providerId}`);
  const { provider, envKeyName, envInject } = runtime;
  const chosenModel = String(modelId || provider.models?.[0]?.id || "deepseek-v4.1-flash-1017").trim();

  const lines = ["- insert:"];

  if (provider.type === "codearts") {
    const enabledIds = new Set([chosenModel, ...(provider.models || []).map((m) => m.id)]);
    lines.push(
      "    - id: llm-codearts",
      `      name: ${q(codeartsPluginPath)}`,
      "      config:",
      "        enabledModels:"
    );
    for (const mid of enabledIds) {
      lines.push(`          - ${q(mid)}`);
    }
    lines.push("        keepAliveDaemon: false", "        queueWaitUntilReady: true");
  } else {
    const models = (provider.models || []).some((m) => m.id === chosenModel)
      ? provider.models
      : [{ id: chosenModel, name: chosenModel, contextWindow: 1048576 }, ...(provider.models || [])];
    lines.push(
      "    - id: llm-pi-ai",
      '      name: "@deepseek-ai/dsh-llm-pi-ai"',
      "      config:",
      "        providers:",
      `          ${q(provider.id)}:`,
      `            displayName: ${q(provider.displayName || provider.id)}`,
      `            apiKeyEnv: ${q(envKeyName || "OPENAI_API_KEY")}`,
      `            api: ${q(provider.type || "openai-completions")}`,
      `            baseURL: ${q(provider.baseURL)}`,
      "            streamIdleTimeoutMs: 600000",
      "            defaultMaxTokens: 32768",
      "            models:"
    );
    for (const m of models) {
      lines.push(
        `              - id: ${q(m.id)}`,
        `                name: ${q(m.name || m.id)}`,
        `                contextWindow: ${Number(m.contextWindow) || 1048576}`,
        "                input: [text, image]",
        "                reasoningEfforts:",
        '                  "off": none',
        "                  low: low",
        "                  medium: medium",
        "                  high: high",
        "                  xhigh: xhigh",
        "                  max: max"
      );
    }
  }

  lines.push(
    "    - id: preset-claude-code",
    '      name: "@deepseek-ai/dsh-agent-preset"',
    "      config:",
    "        id: claude-code",
    "        name: Claude Code",
    "        description: Agent preset whose system prompt is Claude Code's own prompt text.",
    "        order: 5",
    "        plugins:",
    "          - id: claude-code-prompt",
    `            name: ${q(claudePresetPath)}`,
    "          - id: agent-instructions",
    '            name: "@deepseek-ai/dsh-agent-instructions"',
    "            config:",
    "              maxBytes: 65536",
    "          - id: time-context",
    '            name: "@deepseek-ai/dsh-time-context"',
    "          - id: tool-bash",
    '            name: "@deepseek-ai/dsh-tool-bash"',
    "            disabled: !!js process.platform === 'win32'",
    "          - id: tool-pwsh",
    '            name: "@deepseek-ai/dsh-tool-pwsh"',
    "            disabled: !!js process.platform !== 'win32'",
    "          - id: tool-fs",
    '            name: "@deepseek-ai/dsh-tool-fs"',
    "            config:",
    "              applyPatch: false",
    "          - id: tool-fs-search",
    '            name: "@deepseek-ai/dsh-tool-fs-search"',
    "            config:",
    "              sampleOverCapGlobResults: false",
    "          - id: tool-jobs",
    '            name: "@deepseek-ai/dsh-tool-jobs"',
    "          - id: tool-schedule",
    '            name: "@deepseek-ai/dsh-tool-schedule"',
    "          - id: skill-filesystem",
    '            name: "@deepseek-ai/dsh-skill-filesystem"',
    "            config:",
    "              customSkillDirs: []",
    "          - id: tool-skill",
    '            name: "@deepseek-ai/dsh-tool-skill"',
    "          - id: command-goal",
    '            name: "@deepseek-ai/dsh-command-goal"',
    "          - id: tool-goal",
    '            name: "@deepseek-ai/dsh-tool-goal"',
    "          - id: compaction",
    "            name: cordis:group",
    "            group: true",
    "            isolate:",
    "              compaction: true",
    "              toolResultPruner: true",
    "            config:",
    "              - id: compaction-basic",
    `                name: ${q(claudeCompactionPath)}`,
    "              - id: command-compact",
    '                name: "@deepseek-ai/dsh-command-compact"',
    "              - id: tool-result-pruner",
    '                name: "@deepseek-ai/dsh-compaction-tool-result-pruner"',
    "                config:",
    "                  thresholdChars: 8192",
    "                  headChars: 4096",
    "                  tailChars: 1024",
    "          - id: delegation",
    "            name: cordis:group",
    "            group: true",
    "            isolate:",
    "              workflowEngine: true",
    "            config:",
    "              - id: tool-subagent-control",
    '                name: "@deepseek-ai/dsh-tool-subagent-control"',
    "                config:",
    "                  interrupt: false",
    "              - id: tool-subagent",
    '                name: "@deepseek-ai/dsh-tool-subagent"',
    "                config:",
    "                  provider: spawn",
    "                  toolName: subagent",
    "                  modelSelection: true",
    "                  modelDiscovery: true",
    "              - id: tool-subagent-fork",
    '                name: "@deepseek-ai/dsh-tool-subagent"',
    "                config:",
    "                  provider: fork",
    "                  toolName: subagent_fork",
    "          - id: tool-ask-user",
    '            name: "@deepseek-ai/dsh-tool-ask-user"',
    "          - id: tool-todo",
    '            name: "@deepseek-ai/dsh-tool-todo"',
    "            config:",
    "              allowParallelInProgress: true",
    "          - id: tool-web",
    '            name: "@deepseek-ai/dsh-tool-web"',
    "            config:",
    "              fetch: true",
    "              searchTimeoutMs: 60000",
    "          - id: present",
    '            name: "@deepseek-ai/dsh-tool-present"',
    "    - id: dsh-subagent-runner",
    `      name: ${q(runnerPath)}`,
    "- id: agent-preset-registry",
    "  config:",
    "    default: claude-code",
    "    selectedDefault: claude-code",
    "- id: agent-default-model",
    "  config:",
    `    provider: ${q(provider.id)}`,
    `    model: ${q(chosenModel)}`
  );

  if (effort) {
    lines.push(`    reasoningEffort: ${q(effort)}`);
  }

  lines.push(
    "- id: sandbox-policy",
    "  config:",
    `    mode: ${q(permission || "danger-full-access")}`,
    "- id: approval",
    "  config:",
    "    policy: never"
  );

  return {
    yaml: lines.join("\n") + "\n",
    providerId: provider.id,
    modelId: chosenModel,
    effort: effort || "",
    envInject
  };
}
