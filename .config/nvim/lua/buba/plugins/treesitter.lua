local M = {
	"nvim-treesitter/nvim-treesitter",
	branch = "master", -- frozen legacy API; main breaks configs.setup
	build = function()
		require("nvim-treesitter.install").update({ with_sync = true })()
	end,
}

return { M }
