#!/usr/bin/env bash
# Установка плагина в профиль web на станции.
set -euo pipefail
export PATH="/usr/lib/node_modules/corepack/shims:$PATH"

SRC="$(cd "$(dirname "$0")" && pwd)"
PROFILE="/home/user/.dsh/profiles/web"

echo "источник: $SRC"
node --check "$SRC/index.js"

if grep -q '"dsh-myMaxBot"' "$PROFILE/package.json"; then
  echo "уже в package.json профиля"
else
  dsh plugin --profile web add "link:$SRC"
fi

node - <<'JS'
const fs = require('fs')
const file = '/home/user/.dsh/profiles/web/package.json'
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.dsh ??= {}
pkg.dsh.profile ??= {}
pkg.dsh.profile.bundles ??= []
if (!pkg.dsh.profile.bundles.includes('dsh-myMaxBot')) pkg.dsh.profile.bundles.push('dsh-myMaxBot')
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
console.log('bundles:', pkg.dsh.profile.bundles.filter(x => x.includes('MaxBot') || x.includes('maxbot')))
JS
echo "готово: перезапустите dsh-web через гейт"
