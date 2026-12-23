-- buba.pi: send the current selection from Neovim to a running pi session.
--
-- Requires the pi extension ~/.pi/agent/extensions/nvim-bridge.ts, which
-- listens on a per-project Unix socket:
--   $XDG_RUNTIME_DIR/pi-bridge/nvim-<sha256(realpath(cwd))[:16]>.sock
-- Start `pi` in the project root, select code in visual mode, hit <leader>i…
-- Keymaps live in lua/buba/remap.lua.
--
-- Actions:
--   explain   selection + fixed "explain this" prompt
--   refactor  prompts for an optional note ("how I want it refactored"),
--             then sends selection + note (empty input = plain refactor)
--   ask       floating multi-line prompt inside nvim — a real vim buffer:
--               Esc drops to normal mode, dd/cw/v… all work for editing
--               <C-s> (insert) or <C-s>/<CR> (normal/visual)  send it to pi
--               <C-e>  move prompt into pi's editor unsent (keep editing there)
--               <Esc> (from normal mode)  exit without sending
--   draft     paste the selection into pi's editor without sending

local M = {}

local uv = vim.uv

-- vim.fs.realpath only exists on newer nvim; uv.fs_realpath works everywhere.
local function realpath(p)
	if not p then
		return p
	end
	local ok, res = pcall(uv.fs_realpath, p)
	return (ok and res) or p
end

local MAX_WHOLE_FILE_LINES = 400

local function bridge_dir()
	local xdg = os.getenv("XDG_RUNTIME_DIR")
	if xdg and xdg ~= "" then
		return xdg .. "/pi-bridge"
	end
	return ("/tmp/pi-bridge-%d"):format(uv.os_getuid())
end

local function socket_path()
	local cwd = uv.cwd()
	local real = realpath(cwd)
	return ("%s/nvim-%s.sock"):format(bridge_dir(), vim.fn.sha256(real):sub(1, 16))
end

-- Returns code, start_line, end_line, note
-- Visual keymaps exit visual mode (<Esc>) before calling send, so the '< '>
-- marks are committed and visualmode() reflects the selection that just ended.
local function get_selection(visual)
	if visual then
		local vmode = vim.fn.visualmode()
		if vmode == "" then
			return nil, nil, nil, "no selection found"
		end
		local s = vim.fn.getpos("'<")
		local e = vim.fn.getpos("'>")
		local sl, sc, el, ec = s[2], s[3], e[2], e[3]

		if sl > el then
			sl, el = el, sl
			sc, ec = ec, sc
		end
		if vmode == "\22" and sc > ec then
			sc, ec = ec, sc
		end

		local last_line = vim.api.nvim_buf_get_lines(0, el - 1, el, false)[1] or ""
		local end_col = math.min(ec, #last_line)
		if vmode == "V" then
			sc = 1
			end_col = #last_line
		end

		local lines = vim.api.nvim_buf_get_text(0, sl - 1, sc - 1, el - 1, end_col, {})
		return table.concat(lines, "\n"), sl, el, nil
	end

	-- Normal mode: send the whole buffer (truncated by the extension if huge).
	local lines = vim.api.nvim_buf_get_lines(0, 0, -1, false)
	local n = #lines
	if n == 0 then
		return nil, nil, nil, "buffer is empty"
	end
	local code = table.concat(lines, "\n")
	local note = nil
	if n > MAX_WHOLE_FILE_LINES then
		code = table.concat(vim.list_slice(lines, 1, MAX_WHOLE_FILE_LINES), "\n")
		note = ("whole buffer sent, truncated to first %d of %d lines"):format(MAX_WHOLE_FILE_LINES, n)
	else
		note = "whole buffer sent"
	end
	return code, 1, n, note
end

-- Capture the selection (or whole buffer) at keypress time, before any prompt
-- UI opens and possibly disturbs marks/cursor.
local function capture(visual)
	local code, sl, el, note = get_selection(visual)
	if not code then
		vim.notify("pi: " .. (note or "nothing to send"), vim.log.levels.WARN, { title = "pi" })
		return nil
	end
	return { code = code, start = sl, ["end"] = el, note = note }
end

local function build_payload(action, instruction, sel)
	local file = vim.api.nvim_buf_get_name(0)
	local payload = {
		action = action,
		file = file ~= "" and file or nil,
		start = sel.start,
		["end"] = sel["end"],
		lang = vim.bo.filetype ~= "" and vim.bo.filetype or nil,
		code = sel.code,
		instruction = instruction,
		projectRoot = (realpath(uv.cwd()) or uv.cwd()),
	}

	local notes = {}
	if sel.note then
		table.insert(notes, sel.note)
	end
	if vim.bo.modified and file ~= "" then
		table.insert(notes, "buffer has unsaved changes; the code block reflects the current buffer state")
	end
	if #notes > 0 then
		payload.note = table.concat(notes, "; ")
	end

	return vim.json.encode(payload)
end

-- Connect to the bridge socket, send payload + "\n", wait for the JSON ack.
local function send_over_socket(payload, on_ack)
	local sock = socket_path()
	local client = assert(uv.new_pipe(false))
	local timer = assert(uv.new_timer())
	local buf = ""
	local done = false

	local function finish(msg, level)
		if done then
			return
		end
		done = true
		timer:stop()
		timer:close()
		pcall(function()
			client:read_stop()
			client:close()
		end)
		vim.schedule(function()
			vim.notify(msg, level, { title = "pi" })
		end)
	end

	timer:start(3000, 0, function()
		finish("timed out waiting for the pi bridge ack", vim.log.levels.WARN)
	end)

	client:connect(sock, function(err)
		if err then
			finish(
				"no pi session found for this project — start `pi` in the project root (" .. tostring(err) .. ")",
				vim.log.levels.WARN
			)
			return
		end

		client:read_start(function(rerr, chunk)
			if rerr then
				finish("bridge read error: " .. rerr, vim.log.levels.ERROR)
				return
			end
			if not chunk then
				finish("bridge closed without an ack", vim.log.levels.ERROR)
				return
			end
			buf = buf .. chunk
			local ok, ack = pcall(vim.json.decode, buf)
			if ok and type(ack) == "table" then
				on_ack(ack, finish)
			end
		end)

		client:write(payload .. "\n", function(werr)
			if werr then
				finish("bridge write error: " .. werr, vim.log.levels.ERROR)
			end
		end)
	end)
end

local function send_payload(action, instruction, sel)
	send_over_socket(build_payload(action, instruction, sel), function(ack, finish)
		if not ack.ok then
			finish("bridge error: " .. tostring(ack.error), vim.log.levels.ERROR)
			return
		end
		if ack.delivered == "editor" then
			finish("selection pasted into pi's editor — finish your prompt and submit", vim.log.levels.INFO)
		elseif ack.queued then
			finish("sent to pi (agent busy — queued as follow-up)", vim.log.levels.INFO)
		else
			finish("sent to pi", vim.log.levels.INFO)
		end
	end)
end

-- Floating multi-line prompt for ask. on_done(choice, text) fires once with
-- choice "send" | "draft" | nil (cancelled) and the typed text.
local function prompt_window(on_done)
	local buf = vim.api.nvim_create_buf(false, true)
	vim.bo[buf].buftype = "nofile"
	vim.bo[buf].bufhidden = "wipe"
	vim.bo[buf].swapfile = false
	vim.bo[buf].formatoptions = ""

	local width = math.max(40, math.floor(math.min(vim.o.columns * 0.7, 100)))
	local height = math.max(5, math.floor(math.min(vim.o.lines * 0.3, 12)))

	local win = vim.api.nvim_open_win(buf, true, {
		relative = "editor",
		width = width,
		height = height,
		row = math.floor((vim.o.lines - height) / 2) - 1,
		col = math.floor((vim.o.columns - width) / 2),
		style = "minimal",
		border = "rounded",
		title = " pi: <C-s>/<CR> send · <C-e> edit in pi · <Esc> exit ",
		title_pos = "center",
	})

	local done = false
	local choice, text = nil, nil

	local function current_text()
		local lines = vim.api.nvim_buf_get_lines(buf, 0, -1, false)
		while #lines > 0 and vim.trim(lines[#lines]) == "" do
			table.remove(lines)
		end
		local joined = table.concat(lines, "\n")
		return joined ~= "" and joined or nil
	end

	local function finish(c)
		if done then
			return
		end
		done = true
		choice = c
		text = current_text()
		pcall(vim.cmd.stopinsert)
		if vim.api.nvim_win_is_valid(win) then
			vim.api.nvim_win_close(win, true)
		end
		vim.schedule(function()
			on_done(choice, text)
		end)
	end

	local function need_text()
		if not current_text() then
			vim.notify("pi: nothing typed yet — <C-s> sends, <C-e> moves to pi, <Esc> (normal mode) exits", vim.log.levels.WARN, { title = "pi" })
			return true
		end
		return false
	end

	local modes = { "i", "n", "v" }
	vim.keymap.set(modes, "<C-s>", function()
		if need_text() then
			return
		end
		finish("send")
	end, { buffer = buf })
	vim.keymap.set(modes, "<C-e>", function()
		if need_text() then
			return
		end
		finish("draft")
	end, { buffer = buf })
	-- Esc in normal mode closes the prompt without sending. In insert/visual
	-- mode <Esc> keeps its default behaviour (→ normal mode) so the prompt can
	-- be edited vim-style: Esc → normal, v → visual, dd/cw/p, …
	vim.keymap.set("n", "<Esc>", function()
		finish(nil)
	end, { buffer = buf })
	vim.keymap.set({ "n", "v" }, "<CR>", function()
		if need_text() then
			return
		end
		finish("send")
	end, { buffer = buf })

	-- Cancel if the window is closed by any other means (:q, <C-w>q, …).
	vim.api.nvim_create_autocmd("WinClosed", {
		pattern = tostring(win),
		once = true,
		callback = function()
			finish(nil)
		end,
	})

	vim.cmd.startinsert()
end

function M.explain(visual)
	local sel = capture(visual)
	if not sel then
		return
	end
	send_payload("explain", nil, sel)
end

function M.refactor(visual)
	local sel = capture(visual)
	if not sel then
		return
	end
	vim.ui.input({ prompt = "Refactor note (empty = just refactor): " }, function(value)
		if value == nil then
			return -- cancelled
		end
		send_payload("refactor", value ~= "" and value or nil, sel)
	end)
end

function M.ask(visual)
	local sel = capture(visual)
	if not sel then
		return
	end
	prompt_window(function(chosen, typed)
		if chosen == "send" then
			send_payload("custom", typed, sel)
		elseif chosen == "draft" then
			-- Hand-off: selection + everything typed so far lands in pi's
			-- editor, unsent, so the prompt can be finished there.
			send_payload("draft", typed, sel)
		end
	end)
end

function M.draft(visual)
	local sel = capture(visual)
	if not sel then
		return
	end
	send_payload("draft", nil, sel)
end

return M
