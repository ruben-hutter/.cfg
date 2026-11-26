-- master tracks the nvim 0.12 treesitter API (0.1.x still calls
-- nvim-treesitter.parsers.get_buf_lang / nvim-treesitter.locals, both gone
-- on the nvim-treesitter main branch)
local function t(name)
	return function()
		require('telescope.builtin')[name]()
	end
end

return {
	'nvim-telescope/telescope.nvim',
	dependencies = { 'nvim-lua/plenary.nvim' },
	keys = {
		{ '<leader>pf', t('find_files'), desc = 'Find files' },
		{ '<leader>pg', t('git_files'), desc = 'Git files' },
		{ '<leader>ps', t('grep_string'), desc = 'Grep string' },
		{ '<leader>pl', t('live_grep'), desc = 'Live grep' },
		{ '<leader>pb', t('buffers'), desc = 'Buffers' },
		{ '<leader>ph', t('help_tags'), desc = 'Help tags' },
		{ '<leader>pd', t('diagnostics'), desc = 'Document diagnostics' },
		{ '<leader>pr', t('lsp_references'), desc = 'LSP references' },
		{ '<leader>pt', t('treesitter'), desc = 'Treesitter' },
		{ '<leader>pm', t('man_pages'), desc = 'Man pages' },
		{ '<leader>pp', t('current_buffer_fuzzy_find'), desc = 'Current buffer fuzzy find' },
	},
}
