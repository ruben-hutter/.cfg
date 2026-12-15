-- adapt indent (shiftwidth/expandtab/tabstop) to the detected style of the
-- file being opened; on failure falls back to the defaults from set.lua
-- loaded eagerly: lazy-loading on BufReadPost races the plugin's own autocmd
-- registration, so the FIRST opened buffer skips detection (tiny plugin,
-- negligible startup cost)
return {
    "NMac427/guess-indent.nvim",
    lazy = false,
    opts = {},
}
