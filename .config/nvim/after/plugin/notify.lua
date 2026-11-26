-- vim.notify replacement (used to be Snacks.notifier): plain message-area
-- output, no floats. Warnings/errors are tagged so they are visible in
-- :messages and highlighted.
vim.notify = function(msg, level, opts)
    level = level or vim.log.levels.INFO
    local group = ({ [vim.log.levels.ERROR] = "ErrorMsg", [vim.log.levels.WARN] = "WarningMsg" })[level]
        or "None"
    vim.api.nvim_echo({ { msg, group } }, true, { err = level >= vim.log.levels.ERROR })
end
