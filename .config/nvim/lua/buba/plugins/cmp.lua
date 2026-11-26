return {
	'hrsh7th/nvim-cmp',
	dependencies = { 'hrsh7th/cmp-nvim-lsp' },
	-- asked for on the first insert, so nothing is deferred here. `opts` is a
	-- function because `require('cmp')` is not available while the spec file
	-- is being read.
	opts = function()
		local cmp = require('cmp')
		local cmp_select = { behavior = cmp.SelectBehavior.Select }
		return {
			sources = {
				{ name = 'path' },
				{ name = 'nvim_lsp' },
			},
			mapping = cmp.mapping.preset.insert({
				['<C-p>'] = cmp.mapping.select_prev_item(cmp_select),
				['<C-n>'] = cmp.mapping.select_next_item(cmp_select),
				['<C-y>'] = cmp.mapping.confirm({ select = true }),
				['<C-Space>'] = cmp.mapping.complete(),
			}),
		}
	end,
}
