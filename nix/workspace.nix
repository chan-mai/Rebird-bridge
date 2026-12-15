# pnpm workspaceをビルドする共通のderivation
{
  stdenv,
  nodejs,
  pnpm,
  pnpmConfigHook,
  autoPatchelfHook,
  src,
  pnpmDeps,
}:
args:
stdenv.mkDerivation (
  {
    version = "0.0.0";
    inherit src pnpmDeps;

    nativeBuildInputs = [
      nodejs
      pnpm
      pnpmConfigHook
      autoPatchelfHook
    ];
    buildInputs = [ stdenv.cc.cc.lib ];

    # tsrsの実行ファイルだけを対象
    dontAutoPatchelf = true;
    preBuild = ''
      autoPatchelf node_modules/.pnpm/@tsrs+linux-x64-gnu@*/
    '';

    dontPatchShebangs = true;
  }
  // args
)
