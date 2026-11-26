-- Languages treesitter is enabled (and parsers installed) for.
-- Single source of truth: buba.plugins.treesitter installs these, the FileType
-- autocmd in after/plugin/treesitter.lua starts highlighting for them.
-- `norg` is not in nvim-treesitter's manifest: built from
-- https://github.com/nvim-neorg/tree-sitter-norg into site/parser/norg.so;
-- :TSUpdate does not manage it.
return {
	"c", "lua", "vim", "vimdoc", "query", "markdown", "markdown_inline", "regex", "latex",
	-- languages actually used
	"haskell", "python", "bash", "nix", "json", "yaml", "toml",
	"typescript", "tsx", "javascript", "html", "css", "scss", "vue", "svelte", "typst", "norg",
	"agda", -- week_11; nvim-agda adds Agda's semantic highlighting on top
}
