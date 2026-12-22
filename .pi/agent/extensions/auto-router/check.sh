#!/bin/sh
# Verify the auto-router: type-check it against the installed pi packages,
# then run its unit tests. Usage: extensions/auto-router/check.sh
#
# Needs the network once, to cache typescript and @types/node in
# ~/.cache/pi-ext-types; afterwards it works offline.
set -eu

here=$(cd "$(dirname "$0")" && pwd)
agent=${PI_CODING_AGENT_DIR:-$HOME/.pi/agent}
version=$(cat "$agent/install/current-version")
packages="$agent/install/releases/$version/node_modules/@earendil-works"
cache=${XDG_CACHE_HOME:-$HOME/.cache}/pi-ext-types

mkdir -p "$cache"
if [ ! -x "$cache/node_modules/.bin/tsc" ]; then
    echo "caching typescript + @types/node in $cache (once)…" >&2
    (cd "$cache" && npm install --silent --no-audit --no-fund typescript@5 @types/node@22 >/dev/null)
fi

cat > "$cache/tsconfig.json" <<EOF
{
  "compilerOptions": {
    "noEmit": true,
    "strict": true,
    "skipLibCheck": true,
    "noUnusedLocals": true,
    "noUnusedParameters": true,
    "target": "ES2022",
    "module": "ESNext",
    "moduleResolution": "Bundler",
    "allowImportingTsExtensions": true,
    "types": ["node"],
    "typeRoots": ["$cache/node_modules/@types"],
    "baseUrl": "$packages",
    "paths": {
      "@earendil-works/pi-coding-agent": ["pi-coding-agent/dist/index.d.ts"],
      "@earendil-works/pi-ai": ["pi-ai/dist/index.d.ts"],
      "@earendil-works/pi-tui": ["pi-tui/dist/index.d.ts"],
      "@earendil-works/pi-agent-core": ["pi-agent-core/dist/index.d.ts"]
    }
  },
  "include": ["$here/*.ts"]
}
EOF

"$cache/node_modules/.bin/tsc" -p "$cache/tsconfig.json" --pretty false
echo "types: ok (pi $version)"
node --test "$here/auto-router.test.ts"
