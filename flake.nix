{
  description = "zeabur-oss shared CI and release";

  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";
    # Bun's own release binaries; Nixpkgs is behind, and bun fmt and bun check are newer.
    nix-bun = {
      url = "github:zeabur-oss/nix-bun";
      inputs.nixpkgs.follows = "nixpkgs";
    };
  };

  outputs =
    {
      self,
      nixpkgs,
      nix-bun,
    }:
    let
      systems = [
        "x86_64-linux"
        "aarch64-linux"
        "aarch64-darwin"
      ];
      forAll =
        f:
        nixpkgs.lib.genAttrs systems (
          system:
          f (
            import nixpkgs {
              inherit system;
              overlays = [
                nix-bun.overlays.default
                # arbitre's own release. The nixpkgs build has a test that needs the network, so the
                # Linux package is not in the binary cache and does not build. Drop this when it is.
                (
                  final: prev:
                  let
                    version = "3.1.0";
                    archive =
                      {
                        x86_64-linux = {
                          platform = "linux_amd64";
                          hash = "sha256-FY/GI2baNM80YeK2BspkAmxiu8HIWy5Ll9MaZO2aE+k=";
                        };
                        aarch64-linux = {
                          platform = "linux_arm64";
                          hash = "sha256-4K2qSRxAWR5iIMJ8MFEkvPnd6NDI39kmSWWpLnuJMVY=";
                        };
                        aarch64-darwin = {
                          platform = "darwin_arm64";
                          hash = "sha256-kwRZ2Y4wBsXR2zdYlxl18IDS5JYAQVpIyFbZXwI/UuQ=";
                        };
                      }
                      .${system};
                  in
                  {
                    arbitre = final.stdenvNoCC.mkDerivation {
                      pname = "arbitre";
                      inherit version;
                      src = final.fetchurl {
                        url = "https://github.com/jdx/arbitre/releases/download/v${version}/arbitre_${version}_${archive.platform}.tar.gz";
                        inherit (archive) hash;
                      };
                      sourceRoot = ".";
                      dontFixup = true;
                      installPhase = "install -Dm755 arbitre $out/bin/arbitre";
                    };
                  }
                )
              ];
            }
          )
        );
    in
    {
      devShells = forAll (pkgs: rec {
        # What every zeabur-oss repository's shell has: the release tools that @zeabur-oss/release
        # calls, knope for change files and release pull requests, and the linters of the shared CI.
        # A repository's shell adds its own with
        # `inputsFrom = [ inputs.oss.devShells.${system}.base ];`.
        base = pkgs.mkShell {
          packages = with pkgs; [
            bun
            crane
            cosign
            gh
            kubernetes-helm
            arbitre
            shellcheck
            jq
            ripgrep
            yq-go
            nixfmt
            knope
          ];
        };
        # The pre-commit hook checks formatting (scripts/hooks/pre-commit). Only this repository's
        # shell sets it; the repositories that use `base` are not affected.
        default = pkgs.mkShell {
          inputsFrom = [ base ];
          shellHook = ''
            git rev-parse --git-dir >/dev/null 2>&1 && git config core.hooksPath scripts/hooks
          '';
        };
      });

    };
}
