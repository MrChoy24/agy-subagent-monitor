import fs from "node:fs";
import path from "node:path";
import { randomUUID } from "node:crypto";

export const name = "dsh-subagent-runner";
export const inject = ["agents", "agentPresets", "llm"];

const DEFAULT_SUBAGENT_CWD = path.join(process.env.USERPROFILE || process.env.HOME || ".", "dsh-agents");

export function apply(ctx) {
  const targetPreset = (process.env.DSH_SUBAGENT_PRESET || "claude-code").trim();
  const targetProvider = (process.env.DSH_SUBAGENT_PROVIDER || "codearts").trim();
  const targetModel = (process.env.DSH_SUBAGENT_MODEL || "").trim();
  const targetEffort = (process.env.DSH_SUBAGENT_EFFORT || "").trim();
  const cwd = (process.env.DSH_SUBAGENT_CWD || DEFAULT_SUBAGENT_CWD).trim();
  const resumeSessionId = (process.env.DSH_SUBAGENT_SESSION_ID || "").trim();
  const promptFile = (process.env.DSH_SUBAGENT_PROMPT_FILE || "").trim();
  const outFile = (process.env.DSH_SUBAGENT_OUT_FILE || "").trim();
  const permissionPreset = (process.env.DSH_SUBAGENT_PERMISSION || "danger-full-access").trim();
  const timeoutSec = Number(process.env.DSH_SUBAGENT_TIMEOUT_SEC || 600);

  if (!promptFile) {
    console.error("[dsh-subagent-runner] missing DSH_SUBAGENT_PROMPT_FILE");
    process.exit(2);
  }

  fs.mkdirSync(cwd, { recursive: true });
  const promptText = fs.readFileSync(promptFile, "utf8");

  const run = async () => {
    const t0 = Date.now();
    // Wait up to 15s for target preset & provider
    for (let i = 0; i < 75; i++) {
      const list = await Promise.resolve(ctx.agentPresets.list?.());
      const ids = Array.isArray(list) ? list.map((p) => p?.id ?? p) : [];
      if (ids.includes(targetPreset)) break;
      await new Promise((r) => setTimeout(r, 200));
    }
    for (let i = 0; i < 40; i++) {
      try {
        const models = await ctx.llm.listModels?.(targetProvider);
        if (Array.isArray(models) && models.length > 0) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 250));
    }

    const ctrl = ctx.get?.("sessionController");
    const defaults = ctx.get?.("agentDefaultModel");
    const agentOptions = defaults
      ? {
          get provider() { return targetProvider || defaults.currentSelection().provider; },
          get model() { return targetModel || defaults.currentSelection().model; },
          get reasoningEffort() { return targetEffort || defaults.currentSelection().reasoningEffort; },
        }
      : {
          provider: targetProvider || "codearts",
          model: targetModel || "deepseek-v4.1-flash-1017",
          ...(targetEffort ? { reasoningEffort: targetEffort } : {}),
        };

    let agent;
    let actualSessionId = resumeSessionId || `session-${randomUUID()}`;

    if (resumeSessionId) {
      agent = ctx.agents.get(resumeSessionId);
      if (!agent && typeof ctx.agents.resume === "function") {
        const resumed = await ctx.agents.resume({
          sessionId: resumeSessionId,
          cwd,
          agentOptions,
          meta: { cwd },
        });
        agent = resumed?.agent ?? resumed ?? ctx.agents.get(resumeSessionId);
      }
      if (!agent) throw new Error(`Cannot resume session ${resumeSessionId}`);
      actualSessionId = String(agent.id ?? resumeSessionId);
    }

    if (!agent && ctrl && typeof ctrl.create === "function") {
      const res = await ctrl.create({ cwd });
      actualSessionId = String(res?.sessionId ?? res?.id ?? actualSessionId);
      agent = ctx.agents.get(actualSessionId);
      if (!agent && typeof ctx.agents.resume === "function") {
        const r = await ctx.agents.resume({
          sessionId: actualSessionId,
          cwd,
          agentOptions,
          meta: { cwd },
        });
        agent = r?.agent ?? r ?? ctx.agents.get(actualSessionId);
      }
    }

    if (!agent) {
      const created = await ctx.agents.create({
        sessionId: actualSessionId,
        agentOptions,
        meta: { cwd },
      });
      agent = created?.agent ?? created;
      actualSessionId = String(agent?.id ?? actualSessionId);
    }

    if (!resumeSessionId && ctx.agentPresets.composedPreset(agent.ctx) !== targetPreset) {
      if (typeof ctx.agentPresets.select === "function") {
        await ctx.agentPresets.select(actualSessionId, targetPreset);
      } else if (typeof ctx.agentPresets.bind === "function") {
        await ctx.agentPresets.bind(agent, targetPreset);
      }
      await new Promise((r) => setTimeout(r, 300));
    }

    try {
      const perm = agent.ctx?.get?.("permission") ?? ctx.get?.("permission");
      if (perm && typeof perm.select === "function") {
        await perm.select(agent.session ?? actualSessionId, permissionPreset);
      }
    } catch {}
    try {
      const sb = agent.ctx?.get?.("sandboxPolicy") ?? ctx.get?.("sandboxPolicy");
      if (sb && typeof sb.setMode === "function") sb.setMode(permissionPreset);
    } catch {}
    try {
      const appr = agent.ctx?.get?.("approval") ?? ctx.get?.("approval");
      if (appr && typeof appr.setPolicy === "function") appr.setPolicy("never");
    } catch {}

    console.log(JSON.stringify({
      type: "subagent_start",
      sessionId: actualSessionId,
      preset: ctx.agentPresets.composedPreset(agent.ctx),
      cwd,
      resumed: Boolean(resumeSessionId),
    }));

    const donePromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`timeout after ${timeoutSec}s`)), timeoutSec * 1000);
      const off = ctx.on("session/event", (sess, ev) => {
        if (!sess || sess.id !== actualSessionId) return;
        if (ev?.type === "turn/end") {
          clearTimeout(timer);
          off?.();
          resolve(ev.data?.reason ?? { kind: "completed" });
        }
      });
    });

    const ac = new AbortController();
    if (ctrl && typeof ctrl.prompt === "function") {
      await ctrl.prompt(
        {
          sessionId: actualSessionId,
          requestId: randomUUID(),
          mode: "queue",
          content: [{ type: "text", text: promptText }],
        },
        ac.signal
      );
    } else if (typeof agent.followup === "function") {
      agent.followup({
        id: randomUUID(),
        role: "user",
        content: [{ type: "text", text: promptText }],
        source: { kind: "user" },
      });
    } else {
      throw new Error("no prompt/followup method on controller or agent");
    }

    const reason = await donePromise;
    await new Promise((r) => setTimeout(r, 800));
    const result = {
      type: "subagent_done",
      sessionId: actualSessionId,
      preset: ctx.agentPresets.composedPreset(agent.ctx),
      cwd,
      elapsedMs: Date.now() - t0,
      reason,
    };
    if (outFile) fs.writeFileSync(outFile, JSON.stringify(result, null, 2), "utf8");
    console.log(JSON.stringify(result));
    process.exit(0);
  };

  setTimeout(() => {
    run().catch((err) => {
      console.error("[dsh-subagent-runner] error:", err?.stack || String(err));
      process.exit(1);
    });
  }, 800);
}
