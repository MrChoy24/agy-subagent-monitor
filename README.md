# 子代理实时监控 (`agy-subagent-monitor`)

面向 **Google Antigravity** 的子代理（DeepSeek Harness / `dsh`）实时监控与调度配置插件。

在 Antigravity 右侧辅助面板或左侧常驻导航栏中，实时查看子代理的思考过程、工具调用与输出、TODO 进度、Token 与 KV Cache 命中率，并通过内置 **⚙ 设置** 面板管理多网关、分角色模型路由与失败回退策略。

> 说明：本仓库已完成全面脱敏，不包含任何个人密钥、本地用户路径或私有服务器配置。

## 主要功能

- **实时轨迹监控**：自动发现并增量解析 `$DSH_HOME/sessions/**/session.v4.jsonl.zstd` 多帧压缩会话与 `runs/*.ndjson` 任务日志，采用可见性感知短轮询（避免占用 Chromium 同源 6 条 HTTP/1.1 连接上限）。
- **时间线与筛选**：支持全部 / 工具 / 思考 / 结论筛选、关键字过滤、事件卡片展开/折叠、TODO 进度面板、自动跟踪运行中任务、自动滚动与亮/暗主题切换。
- **内置 Builder 设置面板（⚙ 设置）**：
  - 按 `Builder` / `Verifier` / `Scout` 分别配置主 Provider、模型 ID、思考强度、超时、权限与失败回退网关。
  - 支持 `codearts` 与任意 OpenAI / Anthropic 兼容网关（如 Magpie 本地网关、NVIDIA NIM 等），支持一键测试连接与自动拉取模型列表。
  - 密钥仅存储在用户本地配置目录（`~/.gemini/antigravity/plugin_data/dsh-monitor/builder-config.json`），界面返回全部脱敏，并通过子进程环境变量注入而不写入临时 YAML。
- **一键调度器（`runner/dispatch.mjs`）**：动态生成 Cordis Patch YAML，支持 `--provider` / `--model` / `--effort` / `--cwd` 覆盖、主网关失败自动回退及 Verifier 强制新会话隔离。

## 目录结构

```text
├── plugin.json                     # 插件清单（displayName: 子代理实时监控）
├── assets/logo.svg                 # 插件图标
├── rules/AGENTS.md                 # Antigravity 调度与面板链接规范
├── sidecars/monitor/sidecar.json   # Sidecar 服务配置（AUX_PANE + SIDEBAR 双入口）
├── server/
│   ├── sidecar-server.mjs          # 本地 HTTP 服务、会话聚合与安全鉴权
│   ├── builder-config.mjs          # 本机配置发现、密钥脱敏与动态 Patch 生成
│   ├── ui.html                     # 监控面板与设置页结构样式
│   └── app.js                      # 前端交互逻辑
└── runner/
    ├── dispatch.mjs                # 一键调度器（含 --dry-run-patch 预演）
    ├── dsh-subagent-runner.mjs     # DSH 会话创建/恢复与执行器
    └── claude-code-codearts.yml    # 模板示例（实际调度由 dispatch.mjs 动态生成）
```

## 安装方法

1. 将本仓库复制到 Antigravity 插件目录：
   - **Windows**：`%USERPROFILE%\.gemini\config\plugins\dsh-monitor`
   - **macOS / Linux**：`~/.gemini/config/plugins/dsh-monitor`
2. 确认本机已安装 **Node.js >= 22**（内置 `node:zlib` 的 zstd 解压支持）。如 `node` 不在系统 `PATH` 中，可将 `sidecars/monitor/sidecar.json` 中的 `"command"` 改为 `node` 可执行文件绝对路径。
3. 在 Antigravity 的 **Customizations / Plugins** 中启用 **子代理实时监控**，重新打开右侧面板或左侧导航栏即可使用。

## 调度示例

```powershell
# 预演生成的 Patch（不消耗模型请求）
node "%USERPROFILE%\.gemini\config\plugins\dsh-monitor\runner\dispatch.mjs" --role builder --dry-run-patch

# 正式调度（按设置页配置运行，并可按需覆盖网关与模型）
node "%USERPROFILE%\.gemini\config\plugins\dsh-monitor\runner\dispatch.mjs" --role builder --prompt-file "<prompt.txt>" --cwd "<workspace>" [--provider "<id>"] [--model "<id>"] [--out "<report.md>"]
```

## 环境与安全说明

- 本地服务仅监听 `127.0.0.1`，并校验 `Host`、`Origin` 与会话 `token`。
- 内部插件目录与 ID 保留 `dsh-monitor` 以兼容 `sidecar://dsh-monitor/monitor/ui.html` 链接与现有本地配置。

## License

MIT License
