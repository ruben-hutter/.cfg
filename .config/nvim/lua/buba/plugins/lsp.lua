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

			-- als advertises semanticTokensProvider but does not implement the
			-- plain textDocument/semanticTokens/full request (it warns on its
			-- own stdout). nvim-agda owns Agda highlighting anyway, so delete
			-- the provider capability — the sanctioned opt-out; the capability
			-- activation in Client:on_attach runs after us (vim.schedule).
			local grp = vim.api.nvim_create_augroup('buba.lsp.agda_ls', { clear = true })
			vim.api.nvim_create_autocmd('LspAttach', {
				group = grp,
				callback = function(args)
					local client = vim.lsp.get_client_by_id(args.data.client_id)
					if client and client.name == 'agda_ls' then
						-- als advertises (advertised + dynamic-registered) the
						-- semanticTokens capability but never implements the plain
						-- textDocument/semanticTokens/full request — it logs
						-- "no handler for:" to its own stdout on every request.
						-- nvim-agda owns Agda highlighting, so force the builtin
						-- highlighter off for this client; the scheduled capability
						-- activation in Client:on_attach then skips it entirely.
						client.capabilities.semanticTokensProvider = nil
						local sm = client.supports_method
						client.supports_method = function(cl, method, bufnr)
							if method:find('^textDocument/semanticTokens') or method:find('^workspace/semanticTokens') then
								return false
							end
							return sm(cl, method, bufnr)
						end
					end
				end,
			})

			-- agda_ls (`als`) comes from the week_11 Agda flake (direnv), not
			-- mason. nvim-agda does the interactive goal workflow; als adds
			-- hover/completion/definitions.
			if vim.fn.executable('als') == 1 then
				vim.lsp.enable('agda_ls')
			end
		end,
	},
}
