# Security policy

## How to report

A private GitHub security advisory: https://github.com/ShelMX/dsh-myMaxBot/security/advisories/new
A public issue with vulnerability details is not allowed.

## What counts as a secret

- the MAX bot token (it lives in the encrypted `dsh-myConnects` registry and is
  never passed to the plugin);
- the `conn-api` access token (`tokenFile`, default `~/.dsh/conn/api-token`) and
  the `x-conn-token` header;
- connection strings with a login and password, private keys, `*.env`, `*.pem`
  and `*.key` files, database dumps.

## What we promise

- Secrets are never committed or printed: they are absent from the repository and
  from logs.
- `conn-api` (`127.0.0.1:8010`) and `conn-mcp` (`127.0.0.1:8090`) listen on
  loopback only and are not exposed.
- The plugin does not store the bot token: it receives only the connector
  operation result.
- CI runs `scripts/repo_secret_scan.py`; a match fails the build.
- Attachments and state live in `stateDir` (`~/.dsh/maxbot`) under the user's
  permissions.

## What is not a vulnerability

- Local access to the token file with `0600` permissions by the same user.
- A MAX or connector failure on an unavailable network: the bot replies “Agent
  unavailable” and keeps polling — that is expected behaviour.
- Bugs in a third-party MAX client or in the provider API.
