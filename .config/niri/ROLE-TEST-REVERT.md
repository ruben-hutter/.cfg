# Output-role local build — ops notes

> Supersedes the 2026-11-06 test-phase revert list. Status 2026-11-21: the
> test phase is over. `role` is now PR branch `feat/output-roles` @ `4ab8aa07`
> (pushed to the fork, PR pending). The local build stays the system niri
> until the PR is merged.

## 1. System niri → local PR build

- `/usr/local/bin/niri` is a symlink into the local build (overrides the
  Fedora RPM at `/usr/bin/niri`; `/usr/local/bin` comes first in PATH, so
  `niri.service` and login shells pick it up).
- **Target (after the repoint below):**
  `~/repos/niri/output-roles/target/release/niri` — the exact PR code
  (`v26.04-292-g4ab8aa07`).
- **Still pointing (until repoint) at:** `~/repos/niri/main/target/release/niri`
  — an older roles build (`v26.04-275-g34af2c4f`) from before the squash.
  ⚠️ The `main` worktree now tracks upstream (no roles). Do **not**
  `cargo build --release` in `main/` before repointing — it would replace
  the symlinked binary with a roles-less niri.

Repoint (one-time):

```bash
sudo rm /usr/local/bin/niri
sudo ln -s /home/ruben/repos/niri/output-roles/target/release/niri /usr/local/bin/niri
```

- Takes effect at next login/reboot. Verify: `niri --version` →
  `26.04 (v26.04-292-g4ab8aa07)`.
- After PR-feedback changes: `cargo build --release` in
  `~/repos/niri/output-roles` — updates the symlinked binary in place
  (effective next login).
- **Final revert** (after the PR merges, or if abandoned): `sudo rm
  /usr/local/bin/niri` and log out/in — the RPM is untouched as fallback.

## 2. place — removed 2026-11-21

- The tool is gone, no archive kept: `~/.config/niri/place/` (sources,
  `place.json` setup table) and `~/.local/state/place/` (strip state,
  logs) deleted; the disabled autostart line was removed from
  `conf/autostart.kdl`. Workspace arrangement now relies on the role
  anchoring in the PR build.

## 3. Role entries in `conf/output.kdl`

- The seven `role N // role-test 2026-11-06` lines are still active and
  meant to stay — the PR build supports them. If the PR is ultimately
  rejected: keep running the local build, or delete those lines and do
  the final revert from section 1.
