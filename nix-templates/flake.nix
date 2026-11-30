# Dev-shell templates for new projects.
# No inputs here => no flake.lock needed at the root.
#
#   nix flake init -t ~/nix-templates#python
{
  outputs = { self }: {
    templates = {
      python = {
        path = ./python;
        description = "Python 3.12 + uv + ruff dev shell";
      };
      node = {
        path = ./node;
        description = "Node.js 22 + git + just dev shell";
      };
      rust = {
        path = ./rust;
        description = "Rust stable + clippy + rust-analyzer dev shell";
      };
    };
  };
}
