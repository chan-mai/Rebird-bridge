{
  lib,
  stdenv,
  fetchzip,
  autoPatchelfHook,
  removeReferencesTo,
  keepPaths,
  forbiddenRequisites,
  alsa-lib,
  at-spi2-atk,
  atk,
  cairo,
  cups,
  dbus,
  expat,
  glib,
  libgbm,
  libxkbcommon,
  nspr,
  nss,
  pango,
  systemdLibs,
  libx11,
  libxcb,
  libxcomposite,
  libxdamage,
  libxext,
  libxfixes,
  libxrandr,
}:
let
  # playwright-coreのbrowsers.jsonに記載のrevisionとbrowserVersion
  revision = "1259";
  browserVersion = "160.0.8195.19";

  fetchBrowser =
    archive: hash:
    fetchzip {
      url = "https://cdn.playwright.dev/builds/cft/${browserVersion}/linux64/${archive}.zip";
      stripRoot = false;
      inherit hash;
    };

  chromium = fetchBrowser "chrome-linux64" "sha256-+l/ZOlpXtANCRyEwghOGFBnI7EOkqlpPGhRXfMtuP7k=";
  chromium-headless-shell = fetchBrowser "chrome-headless-shell-linux64" "sha256-lRkMpEapC7eRnq+o0PU9jK3HlVUTwuGasOhgQbNCxG4=";
in
stdenv.mkDerivation {
  pname = "playwright-browsers";
  version = browserVersion;

  dontUnpack = true;

  nativeBuildInputs = [
    autoPatchelfHook
    removeReferencesTo
  ];

  buildInputs = [
    alsa-lib
    at-spi2-atk
    atk
    cairo
    cups
    dbus
    expat
    glib
    libgbm
    libxkbcommon
    nspr
    nss
    pango
    systemdLibs
    libx11
    libxcb
    libxcomposite
    libxdamage
    libxext
    libxfixes
    libxrandr
    stdenv.cc.cc.lib
  ];

  inherit keepPaths;
  dontAutoPatchelf = true;
  dontPatchShebangs = true;
  dontStrip = true;

  installPhase = ''
    runHook preInstall

    mkdir -p $out/chromium-${revision} $out/chromium_headless_shell-${revision} $out/lib
    cp -R ${chromium}/chrome-linux64 $out/chromium-${revision}/
    cp -R ${chromium-headless-shell}/chrome-headless-shell-linux64 $out/chromium_headless_shell-${revision}/
    chmod -R u+w $out
    # 起動に使わないシェルスクリプト
    find $out -type f \( -name '*.sh' -o -name chrome-wrapper -o -name 'xdg-*' \) -delete

    autoPatchelf $out

    # dlopenで読み込まれるライブラリ
    cp -L ${lib.getLib systemdLibs}/lib/libudev.so.1 ${lib.getLib nss}/lib/lib{freebl3,freeblpriv3,nssckbi,nssdbm3,softokn3}.so $out/lib/
    chmod u+w $out/lib/*
    source ${./bundle-libs.sh}
    roots=($out/lib/*)
    while IFS= read -r -d "" file; do
      isELF "$file" && roots+=("$file")
    done < <(find $out/chromium-${revision} $out/chromium_headless_shell-${revision} -type f -print0)
    bundleLibs "''${roots[@]}"

    runHook postInstall
  '';

  disallowedRequisites = forbiddenRequisites;
}
