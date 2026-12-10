# Agent rules: dsh-myMaxBot

Product: a MAX → DSH bridge; the bot receives messages in MAX and runs the Agent
conversation in a thread. Environment: Ubuntu 24.04 or macOS, DSH `web`/`desktop`,
Node.js ≥ 22.15. Step order — `docs/REPO-STANDARD.md` §6 (project workspace). A step
is skipped only with the note “not applicable, because …”.

## 1. Conformance check

| What | Command | Expected |
|---|---|---|
| OS | `lsb_release -ds` or `sw_vers -productVersion` | Ubuntu 24.04 / macOS |
| Node.js | `node -v` | ≥ `v22.15` |
| DSH | `dsh --version` | a plugin-capable version |
| Profile | `ls ~/.dsh/profiles/<web\|desktop>` | the directory exists |
| Connector | `python3 ~/.dsh/conn/venv/bin/python ~/.dsh/conn/app/server/connctl.py list` | a `max-bots` connection is listed |
| Port in use | `lsof -iTCP:8010 -sTCP:LISTEN` or `ss -ltnp \| grep 8010` | empty or the connector process |
| Package | `node --check index.js` | no output |

Any failed item → **stop**, name the item and what was expected. Do not continue
“to see what happens”.

## 2. Porting

- Another OS: there are no site-specific paths; the state directory is `stateDir`,
  the thread directory is `workspaceDir`/`cwd`, both understand `~`.
- Another DSH flavour: set `DSH_PROFILE=desktop` (or `web`) when running
  `install.sh`; profile `web` is the default.
- Tested: Ubuntu 24.04 and macOS. Not tested: other OSes and Windows — treat as
  unknown.

## 3. Installation

```bash
git clone https://github.com/ShelMX/dsh-myMaxBot.git
cd dsh-myMaxBot
bash install.sh                 # web profile
DSH_PROFILE=desktop bash install.sh   # desktop profile
dsh plugin --profile web list | grep -i maxbot
```

`install.sh` links the directory (`link:<path>`) into
`~/.dsh/profiles/<profile>/package.json` and adds `dsh-myMaxBot` to
`dsh.profile.bundles`. Success check: `dsh plugin --profile <profile> list`
contains `dsh-myMaxBot`, and after the restart `~/.dsh/maxbot/bot.log` has a
startup line.

## 4. Dependencies

1. `dsh-myConnects` ≥ 0.11.1 — connection registry and `conn-api`/`conn-mcp`.
   Check: `connctl.py list` returns a list; `curl -s http://127.0.0.1:8010/health`
   returns `ok` (if the connector has a health route).
2. Node.js ≥ 22.15 — check `node -v`.
3. A MAX connection with a bot token — created in the connector panel; a human
   enters the token, the agent only receives the connection label.

## 5. Configuration

1. Where to enter: Plugins → Installed → `dsh-myMaxBot` (plugin page) or the
   `max-bot` entry in the profile's `cordis.patch.yml`. A human enters secret values.
2. Required minimum: `connection` (the `max-bots` label), `owner` or `allowlist`
   (otherwise `allowed` applies), and `workspaceDir` if needed.
3. Success check: the “Check connection” button shows a `get_me` response;
   `~/.dsh/maxbot/mcp.log` gets call lines.
4. Rollback: remove the changed keys from `cordis.patch.yml` (or restore the
   previous `max-bot` entry) and restart DSH.
5. Important when upgrading to 0.14.0: the default `allowed` is now a fictitious
   value (`123456789`). If the real profile does not set `allowed`, `owner` or
   `allowlist` explicitly, the owner will not be able to write after the upgrade —
   set access **before** the restart.

## 6. Upgrade and rollback

- Upgrade: `git fetch --tags`, `git checkout vX.Y.Z`, `bash install.sh`, then
  restart DSH. There are no DB migrations; the `state.json`
  format is readable by both old and new code.
- Rollback: `git checkout <previous tag>`, `bash install.sh`,
  restart DSH, then check the startup line and one MAX reply.
- A published tag is never moved: a bad release is fixed by the next patch.

## 7. Behaviour rules

- Secrets are never read or printed: a human enters values; the agent names the
  path (`tokenFile`) or the variable name.
- The live profile `~/.dsh/profiles/**` is not edited by hand; use the plugin page
  or `install.sh`.
- Restart DSH: Desktop — restart the app, web — restart the service.
  “Tests are green” does not replace checking the startup line in the log.
- Before changing code: `node --test tests/*.test.mjs` (expect at least 191
  tests), `node --check index.js client.js lib/*.mjs`.
- Do not touch `~/.dsh/conn` (the connector registry) or its database; MAX
  operations go only through `conn-api`/`conn-mcp`.
- Do not change public operation names (`max.send_message`, `max.edit_message`,
  etc.) or the thread reply format.
- If a check refuses: read the reason, fix it, retry; do not bypass the gate.

## 8. What must not be changed

- The live profile and `~/.dsh/*` without an owner's task.
- The `dsh-myConnects` schema and migrations — they live in its repository.
- The task wording, to make it match the code.
- Public contracts: operation names, response shape, `state.json` format.
- Secrets and real connection values.

## 9. Thread mentor

- The thread receives verbatim user messages and the `maxbot:thread-rules`
  system section; rules are not appended to the message text.
- The plugin does by itself: long polling, queue, buttons, downloading attachments
  to `~/.dsh/maxbot/inbox`, delivering cards from `present`, splitting long
  replies, and a separate thread per MAX chat.
- The agent does by itself: it does not call `connctl` or `max.send_media`; it
  does not claim it “sent something to the messenger”; it adds attachments with
  the `present` tool; it does not create a new session instead of `/rethread`; it
  does not edit `state.json` by hand.

Tested: macOS 26.5.2, 2026-12-10 (current profile). Installation on a clean
machine — not tested.
