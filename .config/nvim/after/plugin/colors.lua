local function color_my_pencils(color)
    color = color or "catppuccin-mocha"
    vim.cmd.colorscheme(color)

    -- Transparent background everywhere (focused + unfocused windows).
    -- nvim_set_hl replaces the whole definition, so merge the existing one:
    -- dropping fg breaks anything that reads it (e.g. Snacks.util.color()).
    local function transparent(group)
        local hl = vim.api.nvim_get_hl(0, { name = group, link = false })
        hl.default = nil
        hl.bg = nil
        hl.ctermbg = nil
        vim.api.nvim_set_hl(0, group, vim.tbl_extend("force", hl, { bg = "none" }))
    end

    for _, group in ipairs({ "Normal", "NormalNC", "NormalFloat", "LineNr", "SignColumn" }) do
        transparent(group)
    end
end

color_my_pencils()
