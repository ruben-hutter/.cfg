# ============================================================================
# Environment — sourced for every fish shell, before config.fish.
# Keep this non-interactive: no prompts, no fetches, env/PATH only.
# ============================================================================

set -gx EDITOR nvim
set -gx SSH_AUTH_SOCK "$XDG_RUNTIME_DIR/ssh-agent.socket"
set -gx PNPM_HOME "$HOME/.local/share/pnpm"

# Tool PATH mirrors ~/.config/shell/env.sh (format contract inside it):
# the dir-argument lines below must stay identical to that file.
# --path is deliberate: session-local, no universal $fish_user_paths
# persistence, and it reorders instead of ignoring already-present entries,
# so declarations converge the shared order every time fish starts.
function _pdir --argument-names d
    test -d "$d"; and fish_add_path --move --path "$d"
end
_pdir "$HOME/.nix-profile/bin"
_pdir "$HOME/.pi/agent/bin"
_pdir "$PNPM_HOME"
_pdir "$HOME/.docker/sbx/bin"
test -d "$HOME/.ghcup/bin"; and _pdir "$HOME/.ghcup/bin"
_pdir "$HOME/.cabal/bin"
test -d "$HOME/.juliaup/bin"; and _pdir "$HOME/.juliaup/bin"
_pdir "$HOME/.local/share/JetBrains/Toolbox/scripts"
_pdir "$HOME/scripts"
test -d "$HOME/.opencode/bin"; and _pdir "$HOME/.opencode/bin"
test -d "$HOME/go/bin"; and _pdir "$HOME/go/bin"
_pdir "$HOME/.local/bin"
_pdir "$HOME/.cargo/bin"
functions -e _pdir
