local lazypath = vim.fn.stdpath("data") .. "/lazy/lazy.nvim"
if not vim.uv.fs_stat(lazypath) then
	vim.fn.system({
		"git",
		"clone",
		"--filter=blob:none",
		"https://github.com/folke/lazy.nvim.git",
		"--branch=stable", -- latest stable release
		lazypath,
	})
end
vim.opt.rtp:prepend(lazypath)

-- no plugin here builds from a rockspec; Fedora's luarocks targets lua 5.4
-- while lazy's check insists on a 5.1 interpreter, so skip that section.
require("lazy").setup("buba.plugins", {
	rocks = { enabled = false },
})
