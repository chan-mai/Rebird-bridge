{
  lib,
  dockerTools,
  writeText,
  makeFontsConf,
  dejavu_fonts,
  noto-fonts-cjk-sans,
  forbiddenRequisites,
  nodejs-runtime,
  bridge,
  web,
  playwright-browsers,
}:
let
  uid = "65532";

  # 依存パッケージだけを含めたscratchベースのイメージ
  buildImage =
    {
      name,
      entrypoint,
      env,
      dataDir ? null,
      ports ? [ ],
    }:
    let
      envList = lib.mapAttrsToList (key: value: "${key}=${value}") ({ HOME = "/tmp"; } // env);
    in
    {
      image = dockerTools.streamLayeredImage {
        inherit name;
        tag = "latest";
        fakeRootCommands = ''
          mkdir -p tmp
          chmod 1777 tmp
        ''
        + lib.optionalString (dataDir != null) ''
          mkdir -p .${dataDir}
          chown ${uid}:${uid} .${dataDir}
          chmod 700 .${dataDir}
        '';
        config = {
          Entrypoint = entrypoint;
          User = "${uid}:${uid}";
          Env = envList;
          Volumes = lib.optionalAttrs (dataDir != null) { ${dataDir} = { }; };
          ExposedPorts = lib.genAttrs (map (port: "${toString port}/tcp") ports) (_: { });
          Labels = {
            "org.opencontainers.image.source" = "https://github.com/chan-mai/Rebird-bridge";
            "org.opencontainers.image.licenses" = "AGPL-3.0-only";
          };
        };
      };

      # イメージへ含まれるstore pathにシェルとcoreutilsがないことを検査
      check = (writeText "${name}-closure" (lib.concatLines (entrypoint ++ envList))).overrideAttrs {
        disallowedRequisites = forbiddenRequisites;
      };
    };

  bridgeImage = buildImage {
    name = "rebird-bridge";
    entrypoint = [
      (lib.getExe nodejs-runtime)
      "${bridge}/dist/main.js"
    ];
    dataDir = "/data";
    env = {
      REBIRD_DATA_DIR = "/data";
      PLAYWRIGHT_BROWSERS_PATH = "${playwright-browsers}";
      FONTCONFIG_FILE = "${makeFontsConf {
        fontDirectories = [
          dejavu_fonts
          noto-fonts-cjk-sans
        ];
      }}";
    };
  };

  webImage = buildImage {
    name = "rebird-web";
    entrypoint = [
      (lib.getExe nodejs-runtime)
      "${web}/server/index.mjs"
    ];
    # 公開範囲はポートのバインド設定で制御
    env = {
      NITRO_HOST = "0.0.0.0";
      NITRO_PORT = "3000";
    };
    ports = [ 3000 ];
  };
in
{
  bridge-image = bridgeImage.image;
  bridge-image-closure = bridgeImage.check;
  web-image = webImage.image;
  web-image-closure = webImage.check;
}
