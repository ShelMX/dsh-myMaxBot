#!/usr/bin/env bash
# Установка плагина в профиль DSH (web или desktop).
set -euo pipefail

# corepack-шимы есть не на каждой машине: добавляем каталог только если он существует.
if [ -d /usr/lib/node_modules/corepack/shims ]; then
  export PATH="/usr/lib/node_modules/corepack/shims:$PATH"
fi

SRC="$(cd "$(dirname "$0")" && pwd)"
PROFILE_NAME="${DSH_PROFILE:-web}"
PROFILE="$HOME/.dsh/profiles/$PROFILE_NAME"

if [ ! -d "$PROFILE" ]; then
  echo "нет профиля DSH: $PROFILE" >&2
  exit 1
fi

echo "источник: $SRC"
echo "профиль:  $PROFILE_NAME"
node --check "$SRC/index.js"

if grep -q '"dsh-myMaxBot"' "$PROFILE/package.json"; then
  echo "уже в package.json профиля"
else
  dsh plugin --profile "$PROFILE_NAME" add "link:$SRC"
fi

PROFILE="$PROFILE" node - <<'JS'
const fs = require('fs')
const file = process.env.PROFILE + '/package.json'
const pkg = JSON.parse(fs.readFileSync(file, 'utf8'))
pkg.dsh ??= {}
pkg.dsh.profile ??= {}
pkg.dsh.profile.bundles ??= []
if (!pkg.dsh.profile.bundles.includes('dsh-myMaxBot')) pkg.dsh.profile.bundles.push('dsh-myMaxBot')
fs.writeFileSync(file, JSON.stringify(pkg, null, 2) + '\n')
console.log('bundles:', pkg.dsh.profile.bundles.filter(x => x.includes('MaxBot') || x.includes('maxbot')))
JS
echo "готово: перезапустите DSH (Desktop — перезапуск приложения; web — перезапуск службы)"
