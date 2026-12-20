#!/bin/sh
# Installs gw, the ai.raygen.dev observability CLI, to ~/.local/bin/gw.
#   curl -fsSL https://ai.raygen.dev/install.sh | sh
# Needs Node 18 or newer. Set GW_BIN_DIR to install somewhere else.
set -eu

base="${GW_URL:-https://ai.raygen.dev}"
bin_dir="${GW_BIN_DIR:-$HOME/.local/bin}"

if ! command -v node >/dev/null 2>&1; then
  echo "gw needs Node 18 or newer; install Node first." >&2
  exit 1
fi
major=$(node -p 'process.versions.node.split(".")[0]')
if [ "$major" -lt 18 ]; then
  echo "gw needs Node 18 or newer; found $(node -v)." >&2
  exit 1
fi

mkdir -p "$bin_dir"
tmp="$bin_dir/.gw.$$"
curl -fsSL "$base/gw.mjs" -o "$tmp"
if [ "$(head -n 1 "$tmp")" != "#!/usr/bin/env node" ]; then
  rm -f "$tmp"
  echo "Download from $base/gw.mjs is not the gw CLI." >&2
  exit 1
fi
chmod 755 "$tmp"
mv "$tmp" "$bin_dir/gw"
echo "Installed gw $("$bin_dir/gw" --version) to $bin_dir/gw"

case ":$PATH:" in
  *":$bin_dir:"*) ;;
  *) echo "Add $bin_dir to your PATH." ;;
esac
if [ -z "${GW_TOKEN:-}" ] && [ ! -f "${XDG_CONFIG_HOME:-$HOME/.config}/gw/token" ]; then
  echo "Then save a key with log access: echo <key> | gw login"
fi
