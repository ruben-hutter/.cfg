return {
	"ThePrimeagen/harpoon",
	branch = "harpoon2",
	dependencies = { "nvim-lua/plenary.nvim" },
	opts = {},
	keys = {
		{ "<leader>a", function() require("harpoon"):list():add() end, desc = "Harpoon: add file" },
		{ "<A-e>", function() require("harpoon").ui:toggle_quick_menu(require("harpoon"):list(), { border = "rounded" }) end, desc = "Harpoon: toggle quick menu" },
		{ "<A-h>", function() require("harpoon"):list():select(1) end, desc = "Harpoon: file 1" },
		{ "<A-j>", function() require("harpoon"):list():select(2) end, desc = "Harpoon: file 2" },
		{ "<A-k>", function() require("harpoon"):list():select(3) end, desc = "Harpoon: file 3" },
		{ "<A-l>", function() require("harpoon"):list():select(4) end, desc = "Harpoon: file 4" },
	},
}
