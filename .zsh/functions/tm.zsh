# tmux session picker — no-op inside tmux (new tmux windows call this too)
tm() {
    [[ -n $TMUX ]] || "$HOME/scripts/tmux_session_manager.py" "$@"
}
