local M = {
	"nvim-treesitter/nvim-treesitter",
	-- main is the nvim 0.12 rewrite (master is frozen for 0.11 and its
	-- query directives break on 0.12: captures are lists now, so
	-- vim.treesitter.get_node_text() gets a table and dies in node:range).
	branch = "main",
	-- main does not support lazy-loading
	lazy = false,
	build = ":TSUpdate",
	config = function()
		-- replaces the old `ensure_installed`; async + no-op when installed.
		-- norg has no parser entry on main (grammar lives upstream), installed
		-- manually from the grammar, so filter it out of the install list.
		local available = require("nvim-treesitter.config").get_available()
		require("nvim-treesitter").install(vim.tbl_filter(function(lang)
			return available[lang] ~= nil
		end, require("buba.ts_langs")))
	end,
}

return { M }
