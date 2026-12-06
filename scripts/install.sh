#!/bin/bash
# Installs the Codex ↔ Claude bridge on macOS:
#  - background service (LaunchAgent) on 127.0.0.1:18787
#  - points Codex at it with one line in ~/.codex/config.toml (backed up first)
set -euo pipefail

DIR="$(cd "$(dirname "$0")/.." && pwd)"
PORT="${CODEX_CLAUDE_BRIDGE_PORT:-18787}"
LABEL="com.codex-claude-bridge"
PLIST="$HOME/Library/LaunchAgents/$LABEL.plist"
BRIDGE_HOME="$HOME/.codex-claude-bridge"
CODEX_CONFIG="$HOME/.codex/config.toml"
LOG="$HOME/Library/Logs/codex-claude-bridge.log"
TAG="# codex-claude-bridge"

say() { printf '\033[1m==>\033[0m %s\n' "$*"; }
die() { printf '\033[31mError:\033[0m %s\n' "$*" >&2; exit 1; }

# Model Bar assembles a self-contained distribution at build time. Both
# entry points share the same route editor, LaunchAgent and health check.
PACKAGED=false
case "${1:-}" in
  --packaged)
    [ "$#" -eq 3 ] || die "usage: install.sh --packaged /path/to/node /path/to/claude"
    PACKAGED=true
    NODE="$2"
    CLAUDE="$3"
    [[ "$NODE" = /* && "$CLAUDE" = /* ]] || die "packaged executable paths must be absolute"
    [ -f "$DIR/node_modules/ws/package.json" ] || die "packaged bridge dependencies are missing"
    [ ! -e "$PLIST" ] && [ ! -L "$PLIST" ] || die "an existing bridge installation was left in place"
    if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
      die "an existing bridge service was left running"
    fi
    ;;
  "")
    NODE="$(command -v node || true)"
    [ -z "$NODE" ] && NODE="$(zsh -lic 'command -v node' 2>/dev/null | tail -1 || true)"
    CLAUDE="$(command -v claude || true)"
    [ -z "$CLAUDE" ] && CLAUDE="$(zsh -lic 'command -v claude' 2>/dev/null | tail -1 || true)"
    [ -z "$CLAUDE" ] && [ -x "$HOME/.local/bin/claude" ] && CLAUDE="$HOME/.local/bin/claude"
    ;;
  *) die "unknown installer option" ;;
esac
[ -x "$NODE" ] || die "node not found. Install Node 22+ (brew install node)."
# `node` on PATH may be a shell shim (nvm/volta/fnm wrapper) rather than the real
# binary. launchd should exec the real binary: a shim that sources nvm.sh on every
# start is slow, depends on the shim's own environment, and is a needless failure
# point for a KeepAlive service. process.execPath is always the actual executable.
NODE="$("$NODE" -p 'process.execPath')"
[ -x "$NODE" ] || die "could not resolve the real node binary (got '$NODE')."
NODE_MAJOR="$("$NODE" -p 'process.versions.node.split(".")[0]')"
[ "$NODE_MAJOR" -ge 20 ] || die "Node $("$NODE" -v) is too old; need 20+."
HAS_ZSTD="$("$NODE" -p 'typeof require("zlib").zstdDecompressSync === "function"')"

CLAUDE_DIRECTORY="$(dirname "$CLAUDE")"
if [ "$PACKAGED" = true ] && [ ! -x "$CLAUDE" ]; then
  # A new Model Bar user can install/sign in to Claude Code later. Resolve it
  # through the LaunchAgent's PATH on each new turn, including Homebrew installs.
  CLAUDE=claude
elif [ ! -x "$CLAUDE" ]; then
  die "claude CLI not found. Install Claude Code and run: claude auth login"
fi
say "node:   $NODE ($("$NODE" -v))"
say "claude: $CLAUDE"

# The bridge inspects each WebSocket message so a GPT-prewarmed side chat can
# switch to Claude without sending that Claude request to OpenAI.
if [ "$PACKAGED" = false ]; then
  command -v npm >/dev/null 2>&1 || die "npm not found. Install npm alongside Node.js."
  npm ci --omit=dev --prefix "$DIR"
fi

# Reject unsupported routes before changing a service or its configuration.
mkdir -p "$(dirname "$CODEX_CONFIG")"
touch "$CODEX_CONFIG"
"$NODE" "$DIR/scripts/configure-route.js" "$CODEX_CONFIG" "http://127.0.0.1:$PORT/backend-api/codex" check

# --- bridge config -------------------------------------------------------------
mkdir -p "$BRIDGE_HOME" "$(dirname "$PLIST")" "$(dirname "$LOG")"
if [ ! -f "$BRIDGE_HOME/config.json" ]; then
  cat > "$BRIDGE_HOME/config.json" <<JSON
{
  "port": $PORT,
  "claudePath": "$CLAUDE"
}
JSON
  say "wrote $BRIDGE_HOME/config.json"
else
  "$NODE" -e '
    const fs=require("fs"), f=process.argv[1], c=JSON.parse(fs.readFileSync(f,"utf8"));
    c.claudePath=process.argv[2]; c.port=Number(process.argv[3]); fs.writeFileSync(f, JSON.stringify(c,null,2)+"\n");' "$BRIDGE_HOME/config.json" "$CLAUDE" "$PORT"
  say "updated claudePath and port in $BRIDGE_HOME/config.json"
fi

# --- LaunchAgent ----------------------------------------------------------------
SERVICE_PATH="$(dirname "$NODE"):$CLAUDE_DIRECTORY:$HOME/.local/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PLIST_OUTPUT="$PLIST"
if [ "$PACKAGED" = true ]; then
  PLIST_OUTPUT="$(mktemp "$PLIST.XXXXXX")"
  BOOTSTRAPPED=false
  cleanup_packaged_plist() {
    result=$?
    if [ "$result" -ne 0 ] && [ "$PLIST_OUTPUT" -ef "$PLIST" ]; then
      if [ "$BOOTSTRAPPED" = true ]; then
        launchctl bootout "gui/$(id -u)" "$PLIST" >/dev/null 2>&1 || return
      fi
      /bin/rm "$PLIST"
    fi
    /bin/rm "$PLIST_OUTPUT"
  }
  trap cleanup_packaged_plist EXIT
fi
cat > "$PLIST_OUTPUT" <<PLIST
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>$LABEL</string>
  <key>ProgramArguments</key>
  <array>
    <string>$NODE</string>
    <string>$DIR/src/server.js</string>
  </array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>PATH</key><string>$SERVICE_PATH</string>
    <key>HOME</key><string>$HOME</string>
  </dict>
  <key>RunAtLoad</key><true/>
  <key>KeepAlive</key><true/>
  <key>StandardOutPath</key><string>$LOG</string>
  <key>StandardErrorPath</key><string>$LOG</string>
</dict>
</plist>
PLIST
[ "$PACKAGED" = false ] || ln "$PLIST_OUTPUT" "$PLIST"
# Unload any previous copy of the service. `bootout` returns before launchd has
# actually finished tearing the job down, and a `bootstrap` issued while the old
# registration is still draining fails with "Bootstrap failed: 5: Input/output
# error" (seen on re-install). So poll until the label is really gone instead of
# relying on a fixed sleep.
if [ "$PACKAGED" = false ]; then
  launchctl bootout "gui/$(id -u)/$LABEL" 2>/dev/null || true
fi
for i in $(seq 1 40); do
  launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1 || break
  sleep 0.25
done
if launchctl print "gui/$(id -u)/$LABEL" >/dev/null 2>&1; then
  die "could not unload the previous $LABEL service; run: launchctl bootout gui/$(id -u)/$LABEL"
fi
if lsof -nP -iTCP:"$PORT" -sTCP:LISTEN >/dev/null 2>&1; then
  die "port $PORT is already used by: $(lsof -nP -iTCP:"$PORT" -sTCP:LISTEN | awk 'NR==2{print $1" (pid "$2")"}'). Re-run with CODEX_CLAUDE_BRIDGE_PORT=<free port>."
fi
# One retry: even after the label disappears from `launchctl print`, a bootstrap
# that lands in the same instant can still hit the transient EIO above.
if ! launchctl bootstrap "gui/$(id -u)" "$PLIST" 2>/dev/null; then
  sleep 1
  launchctl bootstrap "gui/$(id -u)" "$PLIST" || die "launchctl bootstrap failed; see $LOG"
fi
BOOTSTRAPPED=true
say "service started (logs: $LOG)"

for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null 2>&1; then break; fi
  sleep 0.5
done
curl -fsS "http://127.0.0.1:$PORT/health" >/dev/null || die "bridge didn't start; see $LOG"
say "bridge healthy on http://127.0.0.1:$PORT"

# --- Codex config ------------------------------------------------------------------
mkdir -p "$(dirname "$CODEX_CONFIG")"
touch "$CODEX_CONFIG"
"$NODE" "$DIR/scripts/configure-route.js" "$CODEX_CONFIG" "http://127.0.0.1:$PORT/backend-api/codex"
say "configured selected Codex provider"

if [ "$HAS_ZSTD" != "true" ] && ! grep -q "enable_request_compression" "$CODEX_CONFIG"; then
  # This Node can't decode Codex's zstd request bodies, so ask Codex not to compress.
  if grep -q '^\[features\]' "$CODEX_CONFIG"; then
    /usr/bin/sed -i '' "/^\[features\]/a\\
enable_request_compression = false $TAG
" "$CODEX_CONFIG"
  else
    printf '\n[features] %s\nenable_request_compression = false %s\n' "$TAG" "$TAG" >> "$CODEX_CONFIG"
  fi
  say "disabled Codex request compression (Node $("$NODE" -v) has no zstd)"
fi

say "Done. Quit and reopen the Codex app, then pick Opus 5.5 or Fable 5.1 in the model picker."
