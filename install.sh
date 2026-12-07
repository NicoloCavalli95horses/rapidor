#!/usr/bin/env bash
# One-command setup for RAPIDOR. `npm install` alone is not enough: three more things are needed
# before the first run (a Chromium build that supports extensions, ~2 GB of ONNX models, a .env),
# and better-sqlite3 is a native module that may be compiled from source. Idempotent: re-running it
# only fills in what is missing.
set -euo pipefail
cd "$(dirname "$0")"

NODE_MAJOR_MIN=20
NODE_MAJOR_MAX=22
SKIP_MODELS="${SKIP_MODELS:-false}"

say()  { printf '\n\033[1m==> %s\033[0m\n' "$1"; }
warn() { printf '\033[33m[warn]\033[0m %s\n' "$1"; }
die()  { printf '\033[31m[error]\033[0m %s\n' "$1" >&2; exit 1; }

# ---------------------------------------------------------------- 0. prerequisites
say "Checking prerequisites"

command -v node >/dev/null || die "Node.js is not installed. Install Node ${NODE_MAJOR_MIN}.x (see README: Requirements)."
NODE_MAJOR="$(node -p 'process.versions.node.split(".")[0]')"
if [ "$NODE_MAJOR" -lt "$NODE_MAJOR_MIN" ] || [ "$NODE_MAJOR" -gt "$NODE_MAJOR_MAX" ]; then
  die "Node $(node -v) is out of the supported range (>=${NODE_MAJOR_MIN} <=${NODE_MAJOR_MAX}). RAPIDOR was tested on Node 20.20.0; better-sqlite3 is a native module and its prebuilt binaries are ABI-bound to the Node major."
fi
echo "  node $(node -v), npm $(npm -v)"

# better-sqlite3 compiles from source whenever no prebuilt binary matches this platform/Node ABI,
# and then it needs a C++ toolchain. For the tested configuration (Node 20, ABI 115) the project
# publishes NO prebuild, so the source build is certain and the toolchain is a hard requirement;
# on a newer Node a prebuild exists, so there we only warn and let npm decide.
TOOLCHAIN_HINT="install them and re-run — on Debian/Ubuntu: sudo apt-get install -y build-essential python3"
MISSING_BUILD_TOOLS=()
for tool in python3 make g++; do
  command -v "$tool" >/dev/null || MISSING_BUILD_TOOLS+=("$tool")
done
if [ "${#MISSING_BUILD_TOOLS[@]}" -gt 0 ]; then
  if [ "$NODE_MAJOR" -eq 20 ]; then
    die "missing build tools: ${MISSING_BUILD_TOOLS[*]}. better-sqlite3 has no prebuilt binary for Node 20 (ABI 115), so it must be compiled: $TOOLCHAIN_HINT"
  fi
  warn "missing build tools: ${MISSING_BUILD_TOOLS[*]} — needed if better-sqlite3 has to compile from source."
  warn "$TOOLCHAIN_HINT"
fi

# ---------------------------------------------------------------- 1. npm dependencies
say "Installing npm dependencies"
# `npm ci` is the reproducible path (lockfile-exact), but it DELETES node_modules — and the
# transformers model cache lives in node_modules/@huggingface/transformers/.cache, so on an
# existing checkout that would silently throw away ~2 GB and re-download it. Fresh tree -> ci.
if [ -f package-lock.json ] && [ ! -d node_modules ]; then
  NPM_INSTALL=(npm ci)
else
  NPM_INSTALL=(npm install)
fi
# The likely failure here is better-sqlite3's native build, whose node-gyp output buries the cause.
if ! "${NPM_INSTALL[@]}"; then
  if [ "${#MISSING_BUILD_TOOLS[@]}" -gt 0 ]; then
    die "npm failed, most likely because better-sqlite3 had to compile and ${MISSING_BUILD_TOOLS[*]} is missing: $TOOLCHAIN_HINT"
  fi
  die "npm failed — see its output above."
fi

# ---------------------------------------------------------------- 2. Chromium
# `channel: 'chromium'` in src/main.ts, not the default headless shell: Chrome extensions (RAPIDOR
# reads React state through one) do not load in the shell.
say "Installing Playwright Chromium"
if [ "$(id -u)" -eq 0 ]; then
  npx playwright install --with-deps chromium
else
  npx playwright install chromium
  warn "system libraries for Chromium were NOT installed (that step needs root)."
  warn "if the browser fails to start, run: sudo npx playwright install-deps chromium"
fi

# ---------------------------------------------------------------- 3. models
say "Pre-downloading the analysis models (~2 GB)"
if [ "$SKIP_MODELS" = "true" ]; then
  echo "  skipped (SKIP_MODELS=true); they will be downloaded on the first analysis."
else
  npx tsx scripts/prefetchModels.ts
fi

# ---------------------------------------------------------------- 4. .env
say "Configuration"
if [ -f .env ]; then
  echo "  .env already exists, left untouched."
else
  cp .env.example .env
  echo "  .env created from .env.example (every setting also works as a plain env var)."
fi

say "Done"
cat <<'MSG'
Verify the install:
  npm run typecheck
  npm test                                   # needs a real Chromium, slow

Then, to crawl one site:
  START_URL=https://example.com npm start

For a protected area, log in by hand once into a persistent profile (README: Authentication):
  USER_DATA_DIR=$HOME/.crawler-profile DEBUG_NO_CRAWLING=true HEADLESS=false START_URL=https://example.com/login npm start
MSG
