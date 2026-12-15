{ buildWorkspace }:
buildWorkspace {
  pname = "rebird-web";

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
