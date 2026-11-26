-- Agda interactive development, à la the Emacs/VS Code agda-mode the course
-- book assumes. Pure Lua, talks to `agda` on PATH directly (no socat etc.);
-- `agda`/`als` come from the week_11 nix flake via direnv, so nvim must be
-- started (or :e'd) with that environment active.
--
-- Keys (LocalLeader = "," in this config):
--   ,l  load/typecheck          ,,  goal type + context
--   ,d  infer type              ,n  compute normal form
--   ,r  refine                  ,c  case split
--   ,a  auto search             ,s  solve constraints
--   ,f  next goal               ,b  previous goal
--   ,e  edit goal in window     ,q  close popup
--   A number before the key picks the normalisation level: ,5, ,1n, ...
-- Insert mode: <LocalLeader> is the Unicode input method (,to →, ,bN ℕ,
-- ,ga α); which-key shows the continuations.
-- CTRL-] / CTRL-T jump to/from definitions after a load.
return {
	{
		'ashinkarov/nvim-agda',
		ft = { 'agda' },
	},
}
