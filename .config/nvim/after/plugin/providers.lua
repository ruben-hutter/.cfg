-- Remote-plugin providers. Only node needs help: the host package lives in the
-- user prefix. Python/perl/ruby discovery is left to nvim (the user-site
-- pynvim install is found automatically), which avoids a subprocess at startup.
vim.g.node_host_prog = vim.fn.expand("~/.local/lib/node_modules/neovim/bin/cli.js")

-- Neovim::Ext (cpan) not installed and no usable perl executable is detected.
vim.g.loaded_perl_provider = 0
-- No plugin here uses the ruby rpc host.
vim.g.loaded_ruby_provider = 0
