# dsh-myMaxBot

A bridge between the MAX messenger and a DeepSeek Harness Agent thread: the bot receives messages in MAX and returns the Agent's answer to the same chat.

[![ci](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml/badge.svg)](https://github.com/ShelMX/dsh-myMaxBot/actions/workflows/ci.yml)
[![release](https://img.shields.io/github/v/release/ShelMX/dsh-myMaxBot)](https://github.com/ShelMX/dsh-myMaxBot/releases)
[![license](https://img.shields.io/badge/license-MIT%20%2F%20CC%20BY%204.0-blue)](LICENSE)

[Русский](README.md) · English · [中文](README.zh.md)

## Contents

1. [Status and supported platforms](#status-and-supported-platforms)
2. [Features](#features)
3. [Diagram](#diagram)
4. [Installation](#installation)
5. [Configuration](#configuration)
6. [Dependencies](#dependencies)
7. [Security](#security)
8. [Development](#development)
9. [Releases](#releases)
10. [Limitations](#limitations)
11. [License](#license)

## Status and supported platforms

| Parameter | Value |
|---|---|
| State | accepted by the owner, being published |
| OS | Ubuntu 24.04, macOS |
| DSH | plugin profile `web` or `desktop`; tested on 0.1.1-rc.2 |
| Runtime | Node.js ≥ 22.15 (CI — Node 24) |
| Data | local: `~/.dsh/maxbot` (state, journal, `inbox`) |
| Ports | `127.0.0.1:8010` (`conn-api`), `127.0.0.1:8090` (`conn-mcp`) |

## Features

| Feature | What it does | Limit |
|---|---|---|
| Per-user thread | every MAX chat gets its own DSH thread; the map lives in `state.json`, `/rethread` resets only its own | — |
| Thread name mask | `threadMask`: `{messenger}`, `{bot}`, `{user}`; an unknown placeholder stays as is | 200 characters |
| Settings page | transport, addresses, connector token, MAX connection, directory, mask, permissions, timeouts — on the plugin page | — |
| Two transports | MCP for `edit_message`/`delete_message`, direct `conn-api` calls for the rest; `auto`/`mcp`/`direct` | 3 failures before fallback |
| Formatting | incoming `markup` → markdown; the reply goes as `markdown` and is split by paragraphs | 3500 characters by default |
| Commands | `/help`, `/model`, `/vision`, `/rethread`, `/compress`, `/plan`, `/goal`, `/subagent` | — |
| Queue | new messages wait for the running turn; each has “Force” / “Delete” actions | — |
| Attachments | photos, documents, voice and video are saved to `inbox`; outgoing cards come from `present` | — |
| Buttons | `max_send_buttons` tool: `callback`, `message`, `link`, `clipboard` | 30 rows × 7 buttons |
| Context overflow | once continues in a new thread by the mask and resends the message | one attempt |
| Permissions | `owner` gets admin commands, `allowlist` controls who may write; empty means legacy `allowed` | 200 ids |

## Diagram

Not applicable, because the plugin has no screen of its own: settings live on the DSH plugin page. The message flow is described in [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md).

## Installation

```bash
# 1. the dsh-myConnects registry must have a MAX connection with a bot token
python3 ~/.dsh/conn/venv/bin/python ~/.dsh/conn/app/server/connctl.py list

# 2. plugin into a profile (web by default; desktop — DSH_PROFILE=desktop)
git clone https://github.com/ShelMX/dsh-myMaxBot.git
cd dsh-myMaxBot
bash install.sh

# 3. restart DSH: Desktop — the app, web — the service
```

Full protocol — [`AGENTS.md`](AGENTS.md); all parameters — [`docs/CONFIG.md`](docs/CONFIG.md).

## Configuration

| Parameter | Default | Meaning |
|---|---|---|
| `connection` | `LuckAI` | MAX connection label in the connector registry |
| `transport` | `auto` | `auto` — try MCP and fall back, `mcp` — MCP only, `direct` — direct |
| `apiUrl` | `http://127.0.0.1:8010` | `conn-api` address |
| `mcpUrl` | `http://127.0.0.1:8090/mcp` | connector MCP address |
| `tokenFile` | `~/.dsh/conn/api-token` | `conn-api` access token (not the bot token) |
| `stateDir` | `~/.dsh/maxbot` | state, journal, logs, `inbox` |
| `cwd` | `~/dsh-test` | thread directory when `workspaceDir` is not set; `~` is expanded |
| `threadMask` | `({messenger}) {bot} - {user}` | new thread name mask |
| `owner` | — | owner `user_id`: only they get admin commands |
| `allowlist` | — (empty) | who may write; empty means `allowed` applies |

The default `allowed` is fictitious (`123456789`). In a real profile set `owner` or `allowlist` explicitly **before** the restart; otherwise the bot will not let the owner in.

## Dependencies

| Name | Why | Link | Version | License | Required |
|---|---|---|---|---|---|
| `dsh-myConnects` | connection registry and `conn-api`/`conn-mcp` to MAX | https://github.com/ShelMX/dsh-myConnects | ≥ 0.11.1 | MIT | yes |
| Node.js | plugin runtime | https://nodejs.org/ | ≥ 22.15 | MIT | yes |
| MAX Bot API | message delivery through the connector | https://dev.max.ru/docs-api | — | service | yes |

## Security

- The bot token lives in the encrypted `dsh-myConnects` registry; the plugin never reads it.
- `conn-api` and `conn-mcp` listen on `127.0.0.1` only; no ports are exposed.
- The connector access token is the `tokenFile` (default `~/.dsh/conn/api-token`).
- MCP requests carry `x-conn-token`; the token is read per request and never reaches the browser.
- No secrets are in the repository; `scripts/repo_secret_scan.py` and CI check this.
- Report vulnerabilities per [`SECURITY.md`](SECURITY.md), not in a public issue.

## Development

```bash
node --test tests/*.test.mjs     # full suite
node --check index.js client.js lib/*.mjs
python3 scripts/repo_secret_scan.py .
```

Release gates — “Repository formatting standard” (project workspace,
`docs/REPO-STANDARD.md`), §9. Installation on a clean machine has not been tested yet.

## Releases

[`CHANGELOG.md`](CHANGELOG.md) and [Releases](https://github.com/ShelMX/dsh-myMaxBot/releases).

## Limitations

- **Speech:** voice messages arrive as files in `inbox`; there is no STT or TTS.
- Buttons `open_app` and `request_*` are not accepted; tap scenarios are defined by the sender.
- Transport is long polling; no webhook (it would need public HTTPS).
- Tested on Ubuntu 24.04 and macOS; other OSes are untested.
- Installation from scratch per `AGENTS.md` on a clean machine has not been run yet.

## License

MIT (code) / CC BY 4.0 (docs). Full text — [`LICENSE`](LICENSE).
