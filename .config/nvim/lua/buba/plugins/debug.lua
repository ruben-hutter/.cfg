local function debugpy() return require('dap') end
local function widgets() return require('dap.ui.widgets') end

return {
	{
		"rcarriga/nvim-dap-ui",
		dependencies = {
			"mfussenegger/nvim-dap",
			"nvim-neotest/nvim-nio",
			"mfussenegger/nvim-dap-python",
		},
		-- every debug action is keyed, so the whole trio loads on first use
		keys = {
			{ '<leader>xt', function() require('dapui').toggle() end, desc = 'DAP: toggle UI' },
			{ '<leader>xc', function() debugpy().continue() end, desc = 'DAP: continue/start' },
			{ '<leader>xso', function() debugpy().step_over() end, desc = 'DAP: step over' },
			{ '<leader>xsi', function() debugpy().step_into() end, desc = 'DAP: step into' },
			{ '<leader>xsu', function() debugpy().step_out() end, desc = 'DAP: step out' },
			{ '<leader>b', function() debugpy().toggle_breakpoint() end, desc = 'DAP: toggle breakpoint' },
			{ '<leader>B', function() debugpy().set_breakpoint() end, desc = 'DAP: conditional breakpoint' },
			{
				'<leader>lp',
				function() debugpy().set_breakpoint(nil, nil, vim.fn.input('Log point message: ')) end,
				desc = 'DAP: set log point',
			},
			{ '<leader>xr', function() debugpy().repl.open() end, desc = 'DAP: open REPL' },
			{ '<leader>xl', function() debugpy().run_last() end, desc = 'DAP: run last' },
			{ '<leader>xh', function() widgets().hover() end, desc = 'DAP: hover', mode = { 'n', 'v' } },
			{ '<leader>xp', function() widgets().preview() end, desc = 'DAP: preview', mode = { 'n', 'v' } },
			{ '<leader>xf', function() widgets().centered_float(widgets().frames) end, desc = 'DAP: frames' },
			{ '<leader>xs', function() widgets().centered_float(widgets().scopes) end, desc = 'DAP: scopes' },
		},
		config = function()
			local dap, dapui = require("dap"), require("dapui")

			local debugpy_py = vim.fn.expand('~/.venv/debugpy/bin/python')
			local python_for_dap = vim.fn.executable(debugpy_py) == 1 and debugpy_py or 'python3'

			-- needs an interpreter with `debugpy` installed (~/.venv/debugpy
			-- provides it, `python3` otherwise); runs before configuration below
			require("dap-python").setup(python_for_dap)

			dap.configurations.python = {
				{
					type = 'python';
					request = 'launch';
					name = "Launch file";
					program = "${file}";
					pythonPath = function()
						if vim.fn.executable(debugpy_py) == 1 then
							return debugpy_py
						end
						return 'python3'
					end;
				},
			}

			dapui.setup()

			dap.listeners.before.attach.dapui_config = function() dapui.open() end
			dap.listeners.before.launch.dapui_config = function() dapui.open() end
			dap.listeners.before.event_terminated.dapui_config = function() dapui.close() end
			dap.listeners.before.event_exited.dapui_config = function() dapui.close() end
		end,
	},
}
