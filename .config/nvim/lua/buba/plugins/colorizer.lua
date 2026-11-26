return {
    -- maintained fork of norcalli/nvim-colorizer.lua (archived 2024-05)
    "catgoose/nvim-colorizer.lua",
    event = 'BufReadPre',
    opts = {
        -- css parser preset (names, hex, rgb, hsl, oklch, css_var); structured
        -- `options` API replaces the legacy setup(opts, user_opts) signature
        options = { parsers = { css = true } },
    },
}
