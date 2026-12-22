# ============================================================================
# Interactive setup only.
# Environment/PATH:  ~/.config/fish/conf.d/00-env.fish
# Session autostart: ~/.config/fish/conf.d/99-niri-autostart.fish
# ============================================================================

if status is-interactive
    # Suppress the default fish greeting
    set fish_greeting

    # Set fish vi key bindings
    fish_user_key_bindings

    # Print fastfetch (not installed in every container)
    if type -q fastfetch
        fastfetch
    end

    # Print walrus stats
    walrus show -p month

    # Starship prompt
    starship init fish | source

    # Set up fzf key bindings
    fzf --fish | source

    # Enable direnv (pipe to `source`, not `eval`: eval joins the hook into one
    # line, so any `#` comment in newer direnv hooks comments out the rest)
    if type -q direnv
        direnv hook fish | source
    end

    # Nix Daemon
    if test -e /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.fish
        source /nix/var/nix/profiles/default/etc/profile.d/nix-daemon.fish
    end

    # Drop new plain terminals straight into the tmux session picker
    # (inside tmux `tm` is a no-op, so new tmux windows are unaffected)
    tm
end
