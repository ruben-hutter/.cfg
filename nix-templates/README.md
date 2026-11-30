# Per-language dev-shell starter templates for new projects.
#
# House style (matches newer project flakes: SaisonTeller, LiveTogether):
# - hand-rolled forAllSystems via nixpkgs.lib.genAttrs (no flake-utils)
# - nixpkgs nixos-unstable by default; pin to nixos-XX.YY if a project
#   needs stability instead of freshness
# - each template ships a .envrc (`use flake`) for direnv
#
# No flake.lock is committed in template dirs: `nix flake init` resolves
# the lock fresh in the new project.

# Usage
# -----

# New project:
#   mkdir myproj && cd myproj && git init
#   nix flake init -t ~/nix-templates#python
#   direnv allow   # or: nix develop

# On machines where .cfg isn't cloned yet (after pushing):
#   nix flake init -t 'github:ruben-hutter/.cfg?dir=nix-templates#python'
