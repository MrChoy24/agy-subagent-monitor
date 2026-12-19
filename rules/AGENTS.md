# 子代理实时监控与子智能体调度规范 (`dsh-monitor`)

当你在对话中作为决策规划者调度 DeepSeek Harness (`dsh`) 执行任务（Builder 执行、独立 Verifier 验收或 Scout 只读调研）时：

1. **子智能体工作目录路由**：
   - **默认工作目录**：读取用户在 **子代理实时监控 → ⚙ 设置** 中配置的默认目录（未配置时默认 `%USERPROFILE%\dsh-agents`）。
   - **专项目录（可选）**：如在设置页配置了专项目录，传入 `--pa` 时自动路由至此目录；也可随时用 `--cwd "<dir>"` 显式指定。
2. **动态模型 / 网关配置与一键调度入口**：
   - 默认读取用户在 **子代理实时监控 → ⚙ 设置**（`%USERPROFILE%\.gemini\antigravity\plugin_data\dsh-monitor\builder-config.json`）中配置的角色模型、Magpie / OpenAI 兼容网关、回退策略与目录路由；无自定义配置时回退至 `dsh-claude-preset` (`claude-code`) + `dsh-codearts` (`deepseek-v4.1-flash-1017`)。
   - **一键调度命令**（已内置目录路由、Verifier 强制隔离、主网关失败回退与 `.zstd` 终稿/指标提取）：
     ```powershell
     node "%USERPROFILE%\.gemini\config\plugins\dsh-monitor\runner\dispatch.mjs" --role builder|verifier|scout --prompt-file "<prompt.txt>" [--pa | --cwd "<dir>"] [--provider "<id>"] [--model "<id>"] [--effort "<tier>"] [--session-id "<id>"] [--out "<report.md>"]
     ```
     - `--role verifier` 强制禁止传 `--session-id`，确保独立验收始终开全新干净会话。
3. **自动可视化追踪与右侧面板入口**：
   - 侧栏插件自动监控 `$DSH_HOME/sessions/` 下的所有 `session.v4.jsonl.zstd` 实时增量帧及 `%USERPROFILE%\.gemini\antigravity\plugin_data\dsh-monitor\runs\*.ndjson`。
   - 启动较长 `dsh` 任务或用户需要实时观察进度时，可在回复中附上右侧面板胶囊链接：`[子代理实时监控](sidecar://dsh-monitor/monitor/ui.html)`（同一对话无需重复刷屏）。
