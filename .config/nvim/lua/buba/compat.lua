-- Compatibility shims for plugins still calling removed/deprecated nvim APIs.
-- Loaded first (before lazy + plugins), so plugins can keep calling the old
-- names; the implementations are the documented replacements.

-- vim.tbl_flatten: deprecated (warns on every call) and slated for removal.
-- Still called by nvim-dap, nvim-dap-ui, lualine, nvim-nio and plenary, so
-- keep the shim until those move to vim.iter(). Identical implementation.
if vim.tbl_flatten then
  vim.tbl_flatten = function(t)
    return vim.iter(t):flatten():totable()
  end
end
