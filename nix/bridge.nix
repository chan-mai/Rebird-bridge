{ buildWorkspace }:
buildWorkspace {
  pname = "rebird-bridge";

  buildPhase = ''
    runHook preBuild
    pnpm --filter @rebird/contracts build
    pnpm --filter @rebird/bridge build
    pnpm --filter @rebird/bridge deploy --prod --offline --ignore-scripts "$TMPDIR/deploy"
    runHook postBuild
  '';

  installPhase = ''
    runHook preInstall
    mkdir -p $out
    cp -R "$TMPDIR/deploy"/{dist,drizzle,package.json,node_modules} $out/
    # 実行時に使わないbin shim
    find $out/node_modules -type d -name .bin -prune -exec rm -rf {} +
    runHook postInstall
  '';
}
