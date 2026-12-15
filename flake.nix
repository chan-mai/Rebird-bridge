{
  description = "Rebird Bridge";

  inputs.nixpkgs.url = "github:NixOS/nixpkgs/nixos-unstable";

  outputs =
    { nixpkgs, ... }:
    let
      system = "x86_64-linux";
      pkgs = nixpkgs.legacyPackages.${system};
      inherit (pkgs) lib;
      nodejs = pkgs.nodejs-slim_26;
      pnpm = pkgs.pnpm_12.override { nodejs-slim = nodejs; };
      src = lib.fileset.toSource {
        root = ./.;
        fileset = lib.fileset.unions [
          ./package.json
          ./pnpm-lock.yaml
          ./pnpm-workspace.yaml
          ./tsconfig.base.json
          ./tsconfig.json
          ./apps
          ./packages
        ];
      };
      pnpmDeps = pkgs.fetchPnpmDeps {
        pname = "rebird";
        inherit src pnpm;
        fetcherVersion = 5;
        hash = "sha256-SB/Yq37vaPRnvx3p/kP7wnZU3iW/nuG8rnOFC+wuZZE=";
      };
      callPackage = lib.callPackageWith (
        pkgs
        // {
          inherit
            nodejs
            pnpm
            src
            pnpmDeps
            ;
          # node, Chromium共通のため集約対象外
          keepPaths = toString [
            pkgs.stdenv.cc.libc
            pkgs.stdenv.cc.cc.lib
            pkgs.stdenv.cc.cc.libgcc
          ];
          forbiddenRequisites = with pkgs; [
            bashNonInteractive
            bashInteractive
            busybox
            coreutils
          ];
        }
      );
      buildWorkspace = callPackage ./nix/workspace.nix { };
      nodejs-runtime = callPackage ./nix/nodejs-runtime.nix { };
      playwright-browsers = callPackage ./nix/playwright-browsers.nix { };
      bridge = callPackage ./nix/bridge.nix { inherit buildWorkspace; };
      web = callPackage ./nix/web.nix { inherit buildWorkspace; };
      images = callPackage ./nix/images.nix {
        inherit
          bridge
          web
          nodejs-runtime
          playwright-browsers
          ;
      };
    in
    {
      packages.${system} = {
        inherit
          bridge
          web
          nodejs-runtime
          playwright-browsers
          ;
        inherit (images) bridge-image web-image;
      };
      checks.${system} = {
        inherit (images) bridge-image-closure web-image-closure;
      };
    };
}
