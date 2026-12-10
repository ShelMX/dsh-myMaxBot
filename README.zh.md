# dsh-myMaxBot

MAX 即时通讯软件与 DeepSeek Harness 智能体会话之间的桥梁：机器人在 MAX 中接收消息，并把智能体的回复发回同一个聊天。

[![ci](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml/badge.svg)](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/ShelMX/dsh-myMaxBot)](https://github.com/ShelMX/dsh-myMaxBot/releases)
[![license](https://img.shields.io/badge/license-MIT%20%2F%20CC%20BY%204.0-blue)](LICENSE)

[Русский](README.md) · [English](README.en.md) · 中文

## 目录

1. [状态与支持平台](#状态与支持平台)
2. [功能](#功能)
3. [示意图](#示意图)
4. [安装](#安装)
5. [配置](#配置)
6. [依赖](#依赖)
7. [安全](#安全)
8. [开发](#开发)
9. [发布](#发布)
10. [限制](#限制)
11. [许可证](#许可证)

## 状态与支持平台

| 参数 | 值 |
|---|---|
| 状态 | 已由所有者验收，正在发布 |
| 操作系统 | Ubuntu 24.04、macOS |
| DSH | 插件配置 `web` 或 `desktop`；已在 0.1.1-rc.2 上验证 |
| 运行时 | Node.js ≥ 22.15（CI 使用 Node 24） |
| 数据 | 本地：`~/.dsh/maxbot`（状态、日志、`inbox`） |
| 端口 | `127.0.0.1:8010`（`conn-api`）、`127.0.0.1:8090`（`conn-mcp`） |

## 功能

| 功能 | 作用 | 限制 |
|---|---|---|
| 每个用户独立会话 | 每个 MAX 对话都有自己的 DSH 会话；映射保存在 `state.json`，`/rethread` 只重置自己的 | — |
| 会话名称模板 | `threadMask`：`{messenger}`、`{bot}`、`{user}`；未知占位符原样保留 | 200 个字符 |
| 设置页面 | 传输方式、地址、连接器令牌、MAX 连接、目录、模板、权限、超时 — 都在插件页面上 | — |
| 两种传输方式 | `edit_message`/`delete_message` 走 MCP，其余操作直接调用 `conn-api`；`auto`/`mcp`/`direct` | 连续 3 次失败后回退 |
| 格式化 | 传入的 `markup` → markdown；回复以 `markdown` 发出并按段落切分 | 默认 3500 个字符 |
| 命令 | `/help`、`/model`、`/vision`、`/rethread`、`/compress`、`/plan`、`/goal`、`/subagent` | — |
| 队列 | 新消息等待当前回合；每条都有“强制”/“删除”操作 | — |
| 附件 | 图片、文档、语音和视频保存到 `inbox`；发出的卡片来自 `present` | — |
| 按钮 | `max_send_buttons` 工具：`callback`、`message`、`link`、`clipboard` | 30 行 × 7 个按钮 |
| 上下文溢出 | 只续一次：按模板新建会话并重新发送该消息 | 一次尝试 |
| 权限 | `owner` 获得管理命令，`allowlist` 控制谁可以写入；留空则使用旧字段 `allowed` | 200 个 id |

## 示意图

不适用，因为插件没有自己的界面：设置位于 DSH 的插件页面。消息流程见 [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md)。

## 安装

```bash
# 1. dsh-myConnects 注册表中必须有一个带机器人令牌的 MAX 连接
python3 ~/.dsh/conn/venv/bin/python ~/.dsh/conn/app/server/connctl.py list

# 2. 把插件装入配置（默认 web；desktop 用 DSH_PROFILE=desktop）
git clone https://github.com/ShelMX/dsh-myMaxBot.git
cd dsh-myMaxBot
bash install.sh

# 3. 重启 DSH：Desktop 重启应用，web 重启服务
```

完整流程 — [`AGENTS.md`](AGENTS.md)；全部参数 — [`docs/CONFIG.md`](docs/CONFIG.md)。

## 配置

| 参数 | 默认值 | 含义 |
|---|---|---|
| `connection` | `LuckAI` | 连接器注册表中的 MAX 连接标签 |
| `transport` | `auto` | `auto` — 先试 MCP 再回退，`mcp` — 只用 MCP，`direct` — 直接调用 |
| `apiUrl` | `http://127.0.0.1:8010` | `conn-api` 地址 |
| `mcpUrl` | `http://127.0.0.1:8090/mcp` | 连接器 MCP 地址 |
| `tokenFile` | `~/.dsh/conn/api-token` | `conn-api` 访问令牌（不是机器人令牌） |
| `stateDir` | `~/.dsh/maxbot` | 状态、日志、日志文件和 `inbox` |
| `cwd` | `~/dsh-test` | 未设置 `workspaceDir` 时的会话目录；`~` 会展开 |
| `threadMask` | `({messenger}) {bot} - {user}` | 新会话名称模板 |
| `owner` | — | 所有者 `user_id`：只有他能使用管理命令 |
| `allowlist` | —（空） | 谁可以写入；留空则使用 `allowed` |

`allowed` 的默认值是虚构的（`123456789`）。正式配置中请在重启**之前**显式设置 `owner` 或 `allowlist`，否则机器人不会放行所有者。

## 依赖

| 名称 | 用途 | 链接 | 版本 | 许可证 | 是否必需 |
|---|---|---|---|---|---|
| `dsh-myConnects` | 连接注册表以及到 MAX 的 `conn-api`/`conn-mcp` | https://github.com/ShelMX/dsh-myConnects | ≥ 0.11.1 | MIT | 是 |
| Node.js | 插件运行时 | https://nodejs.org/ | ≥ 22.15 | MIT | 是 |
| MAX Bot API | 通过连接器投递消息 | https://dev.max.ru/docs-api | — | 服务 | 是 |

## 安全

- 机器人令牌保存在加密的 `dsh-myConnects` 注册表中；插件从不读取它。
- `conn-api` 和 `conn-mcp` 只监听 `127.0.0.1`；不对外暴露端口。
- 连接器访问令牌是 `tokenFile`（默认 `~/.dsh/conn/api-token`）。
- MCP 请求携带 `x-conn-token`；令牌每次请求时读取，不会进入浏览器。
- 仓库中没有密钥；由 `scripts/repo_secret_scan.py` 和 CI 检查。
- 漏洞请按 [`SECURITY.md`](SECURITY.md) 报告，不要开公开 issue。

## 开发

```bash
node --test tests/*.test.mjs     # 全部测试
node --check index.js client.js lib/*.mjs
python3 scripts/repo_secret_scan.py .
```

发布门禁 — “仓库格式标准”（项目工作区，
`docs/REPO-STANDARD.md`）§9。尚未在干净机器上验证安装。

## 发布

[`CHANGELOG.md`](CHANGELOG.md) 和 [Releases](https://github.com/ShelMX/dsh-myMaxBot/releases)。

## 限制

- **语音：** 语音消息以文件形式进入 `inbox`；没有语音识别（STT）和语音合成（TTS）。
- 不接受 `open_app` 和 `request_*` 按钮；点击场景由发送方定义。
- 传输方式是长轮询；没有实现 webhook（需要公网 HTTPS）。
- 已在 Ubuntu 24.04 和 macOS 上验证；其他操作系统未验证。
- 尚未在干净机器上按 `AGENTS.md` 从零执行安装。

## 许可证

MIT (code) / CC BY 4.0 (docs)。完整文本 — [`LICENSE`](LICENSE)。
