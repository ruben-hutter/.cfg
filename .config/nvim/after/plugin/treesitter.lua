-- nvim-treesitter (main) no longer ships configs.setup; highlighting, folds
-- and indent are started per buffer with the core API.
local langs = require("buba.ts_langs")

vim.api.nvim_create_autocmd("FileType", {
  pattern = langs,
  callback = function()
    -- built-in highlighting (was `highlight.enable`)
    vim.treesitter.start()
    -- folding
    vim.wo.foldmethod = "expr"
    vim.wo.foldexpr = "v:lua.vim.treesitter.foldexpr()"
    -- indentation, provided by nvim-treesitter
    vim.bo.indentexpr = "v:lua.require'nvim-treesitter'.indentexpr()"
  end,
})
