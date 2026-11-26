return {
	{'williamboman/mason.nvim', opts = {}},
	{'williamboman/mason-lspconfig.nvim', opts = {
		-- default is true (mason enables everything it installed, incl. names
		-- that are not lsp/ configs); servers are enabled explicitly below
		automatic_enable = false,
		ensure_installed = {
			-- ghcup's GHC; HLS is installed via ghcup instead
			'bashls',        -- bash
			'pyright',       -- python
			'rust_analyzer', -- rust
			'clangd',        -- c / c++
			'gopls',         -- go
			'lua_ls',        -- lua
			'ts_ls',         -- javascript / typescript
			'html',          -- html
			'cssls',         -- css
			'tinymist',      -- typst (was configured before)
			'nil_ls',        -- nix
		},
	}},

	{
		'neovim/nvim-lspconfig',
		config = function()
			-- nvim-cmp completion capabilities for every server
			vim.lsp.config('*', {
				capabilities = require('cmp_nvim_lsp').default_capabilities(),
			})

			-- ghcup's HLS is ABI-matched with ghcup's GHC (mason's HLS is NOT -
			-- different bindists). Use the versioned binary directly: the wrapper
			-- would resolve haskell-language-server-9.10.3 from PATH, where
			-- mason's incompatible one shadows ghcup's inside nvim.
			vim.lsp.config('hls', {
				cmd = { vim.fn.expand('~/.ghcup/bin/haskell-language-server-9.10.3'), '--lsp' },
				-- formattingProvider needs the formatter binary on PATH
				-- (~/.local/bin/fourmolu). Project-level fourmolu.yaml overrides style.
				settings = {
					haskell = { formattingProvider = 'fourmolu' },
				},
			})

			-- clangd/gopls ship filetypes that no ftplugin or syntax file in the
			-- runtime defines (c.doxygen, cpp.doxygen, gotmpl) -> keep the real ones
			vim.lsp.config('clangd', { filetypes = { 'c', 'cpp', 'objc', 'objcpp', 'cuda' } })
			vim.lsp.config('gopls', { filetypes = { 'go', 'gomod', 'gowork' } })

			-- make lua_ls aware of the `vim` global
			vim.lsp.config('lua_ls', {
				settings = {
					Lua = { diagnostics = { globals = { 'vim' } } },
				},
			})

			-- dartls: dart comes from the nix flake on PATH inside LiveTogether
			-- (direnv `use flake`), NOT from mason — mason's dart packaging is
			-- unreliable. lspconfig's dartls resolves `dart` from PATH.
			-- jdtls is configured by nvim-java; enabled here
			-- (keymaps live in after/plugin/lsp.lua)
			vim.lsp.enable({
				'hls', 'jdtls', 'bashls', 'pyright', 'rust_analyzer',
				'clangd', 'gopls', 'lua_ls', 'ts_ls', 'html', 'cssls',
				'tinymist', 'fish_lsp', 'nil_ls', 'ada_ls',
			})

			-- only enable the dart server when the flake actually provides dart,
			-- otherwise `:checkhealth vim.lsp` warns about a missing executable
			if vim.fn.executable('dart') == 1 then
				vim.lsp.enable('dartls')
			end

			-- agda_ls (`als`) comes from the week_11 Agda flake (direnv), not
			-- mason. nvim-agda does the interactive goal workflow; als adds
			-- hover/completion/definitions. als fires a server->client
			-- semanticTokens request on attach that nvim has no handler for;
			-- register a no-op both globally and per-client to keep :messages
			-- clean (highlighting comes from nvim-agda anyway)
			vim.lsp.handlers['textDocument/semanticTokens/full'] = function() end
			vim.lsp.config('agda_ls', {
				handlers = {
					['textDocument/semanticTokens/full'] = function() end,
				},
			})
			if vim.fn.executable('als') == 1 then
				vim.lsp.enable('agda_ls')
			end
		end,
	},
}
