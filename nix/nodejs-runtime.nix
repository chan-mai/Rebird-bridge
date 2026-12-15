# node実行ファイルと依存ライブラリだけを含むNode.js
{
  stdenv,
  removeReferencesTo,
  nodejs,
  keepPaths,
  forbiddenRequisites,
}:
stdenv.mkDerivation {
  pname = "nodejs-runtime";
  inherit (nodejs) version;

  dontUnpack = true;
  nativeBuildInputs = [ removeReferencesTo ];
  inherit keepPaths;

  installPhase = ''
    runHook preInstall
    install -Dm755 ${nodejs}/bin/node $out/bin/node
    source ${./bundle-libs.sh}
    bundleLibs $out/bin/node
    runHook postInstall
  '';

  dontStrip = true;
  disallowedRequisites = forbiddenRequisites;
  meta.mainProgram = "node";
}
