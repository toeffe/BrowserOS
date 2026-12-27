# Source from the project root: . scripts/env.sh
export PROJECT="$PWD"
export HOME="$PROJECT/.cache/home" USERPROFILE="$PROJECT/.cache/home"
export XDG_CONFIG_HOME="$HOME/.config" XDG_DATA_HOME="$HOME/.local/share"
export XDG_CACHE_HOME="$HOME/.cache" XDG_STATE_HOME="$HOME/.local/state"
export TMPDIR="$PROJECT/.cache/tmp" TMP="$PROJECT/.cache/tmp" TEMP="$PROJECT/.cache/tmp"
export npm_config_cache="$PROJECT/.cache/npm" HF_HOME="$PROJECT/.cache/hf"
export PLAYWRIGHT_BROWSERS_PATH="$PROJECT/.cache/ms-playwright"
mkdir -p "$HOME" "$TMPDIR" "$npm_config_cache" "$HF_HOME"
