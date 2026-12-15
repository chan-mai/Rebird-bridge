{ buildWorkspace, cacert }:
buildWorkspace {
  pname = "rebird-web";

  # @nuxt/fontsのGoogle Fonts取得にネットワークが必要, sandbox = relaxedでビルド
  __noChroot = true;
  env.NODE_EXTRA_CA_CERTS = "${cacert}/etc/ssl/certs/ca-bundle.crt";

  buildPhase = ''
    runHook preBuild
    pnpm --filter @rebird/contracts build
    pnpm --filter @rebird/web build
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    cp -R apps/web/.output $out
    runHook postInstall
  '';
}
