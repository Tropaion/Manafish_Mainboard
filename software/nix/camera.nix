{
  pkgs,
  lib,
  ...
}: let
  jq = lib.getExe pkgs.jq;
  systemctl = lib.getExe' pkgs.systemd "systemctl";
  rpicamApps = pkgs.rpi.rpicam-apps;

  # The firmware sends photo requests here (see rov_firmware/photo.py).
  # systemd creates the directory for go2rtc, which starts the camera.
  photoSocketDirectory = "manafish-camera";

  # rpicam-vid's streaming plus full-resolution photos on request, built
  # against the same rpicam-apps library the stock apps use.
  camerad = pkgs.stdenv.mkDerivation {
    pname = "manafish-camerad";
    version = "1.0.0";
    src = ../camera;
    nativeBuildInputs = [pkgs.pkg-config];
    buildInputs = [rpicamApps pkgs.rpi.libcamera pkgs.boost];
    buildPhase = ''
      runHook preBuild
      $CXX -std=c++20 -O2 -Wall -Wextra -Wno-unused-parameter -faligned-new \
        -D_FILE_OFFSET_BITS=64 \
        -I${rpicamApps}/include/rpicam-apps \
        $(pkg-config --cflags libcamera) \
        manafish_camerad.cpp -o manafish-camerad \
        -L${rpicamApps}/lib -lrpicam_app \
        $(pkg-config --libs libcamera) -lboost_program_options -pthread
      runHook postBuild
    '';
    installPhase = ''
      runHook preInstall
      install -Dm755 manafish-camerad $out/bin/manafish-camerad
      runHook postInstall
    '';
    meta.mainProgram = "manafish-camerad";
  };
  # The CM5 (BCM2712) has no H.264 encoder. rpicam-vid's `--codec h264`, and
  # manafish-camerad's, which uses the same encoder classes, falls back to
  # libx264 through libav there, so libav must stay enabled. Link the cached
  # ffmpeg-headless that go2rtc already ships: it has libx264, and the default
  # ffmpeg pulls in SDL and PipeWire and has to be compiled.
  headlessRpicamApps = package:
    (package.override {
      withLibavEncoder = true;
      ffmpeg = pkgs.ffmpeg-headless;
      withDrmPreview = false;
      withQtPreview = false;
      withEglPreview = false;
      withWaylandPreview = false;
      withOpenCVPostProc = false;
    }).overrideAttrs (_: {
      # Upstream moved the v1.13.0 tag in October to code that needs a newer
      # libcamera. Pin the original v1.13.0 commit that nixos-raspberrypi's
      # hash was taken from, so a fresh download still matches it.
      src = pkgs.fetchFromGitHub {
        owner = "raspberrypi";
        repo = "rpicam-apps";
        rev = "6fcb0a3810715d05f01e06acb5f8e18e7d3a29cd";
        hash = "sha256-JX/hPyDQ7SwhmDxb3PlzzaKaa2z4MBfwlxbIL5UrHwE=";
      };
    });

  # libpisp treats a library with a RUNPATH (every Nix build) as uninstalled
  # and looks for its config in the build tree, so libcamera fails on the CM5
  # (nvmd/nixos-raspberrypi#48). Fixing libpisp would rebuild libcamera.
  libpispConfig = "${pkgs.rpi.libpisp}/share/libpisp/backend_default_config.json";

  # The camera settings live in the ROV config, which the firmware persists as
  # user `pi` with mode 0600. go2rtc therefore runs as `pi` (see below) so this
  # wrapper can read the file. Every value is validated with a safe fallback, so
  # a missing, unreadable, or corrupt config can never stop the stream from
  # starting.
  configPath = "/home/pi/firmware/src/rov_firmware/config.json";

  cameraStream = pkgs.writeShellScript "manafish-camera-stream" ''
    set -u

    CONFIG="${configPath}"

    # Read a single camera field. Always succeeds; prints empty on any error so
    # the caller falls back to its default.
    get() {
      ${jq} -r "$1 // empty" "$CONFIG" 2>/dev/null || true
    }

    # clamp_int VALUE MIN MAX DEFAULT -> integer within [MIN, MAX]
    clamp_int() {
      case "$1" in
        "" | *[!0-9]*)
          value=$4
          ;;
        *) value=$1 ;;
      esac
      [ "$value" -lt "$2" ] && value=$2
      [ "$value" -gt "$3" ] && value=$3
      printf '%s' "$value"
    }

    # clamp_num VALUE MIN MAX DEFAULT -> decimal within [MIN, MAX]. jq handles
    # syntax and bounds together so a corrupt-but-valid JSON config cannot pass
    # malformed values such as "1.2.3" or unsafe values to rpicam-vid.
    clamp_num() {
      ${jq} -nr \
        --arg value "$1" \
        --argjson low "$2" \
        --argjson high "$3" \
        --argjson fallback "$4" \
        '($value | tonumber? // $fallback) as $parsed
        | if $parsed < $low then $low
          elif $parsed > $high then $high
          else $parsed
          end'
    }

    # enum_or VALUE DEFAULT ALLOWED... -> VALUE if allowed, else DEFAULT.
    enum_or() {
      value=$1
      fallback=$2
      shift 2
      for allowed in "$@"; do
        if [ "$value" = "$allowed" ]; then
          printf '%s' "$value"
          return
        fi
      done
      printf '%s' "$fallback"
    }

    # go2rtc passes the camera index. rpicam-apps numbers only the cameras
    # it finds, sorted by libcamera id: with both fitted, CAM/DISP0 (J5,
    # camera 1) is 0 and CAM/DISP1 (J11, camera 2) is 1. Without camera 1,
    # camera 2 becomes 0. Both cameras use the same settings.
    CAMERA=$(enum_or "''${1-}" 0 0 1)

    # Keep the app's 1920x1080 output limit: the CM5 encodes in software, so
    # larger frames only cost CPU time the MCU link needs.
    WIDTH=$(clamp_int "$(get .camera.width)" 160 1920 1280)
    HEIGHT=$(clamp_int "$(get .camera.height)" 160 1080 960)
    # H.264 and the camera scaler require complete chroma pairs. The Python
    # model already enforces this, but repeat it here for manually edited or
    # otherwise corrupted persisted configuration.
    WIDTH=$(( WIDTH - WIDTH % 2 ))
    HEIGHT=$(( HEIGHT - HEIGHT % 2 ))
    CROP_FOV=$(get .camera.cropFov)

    # Repeat the firmware model's resolution-aware limit here because go2rtc
    # starts without trusting the persisted JSON. This combines the selected
    # sensor mode ceiling with H.264 level 4's 245,760 macroblocks/second.
    SENSOR_MAX_FRAMERATE=40
    if [ "$CROP_FOV" = "true" ] && [ "$WIDTH" -le 1332 ] && [ "$HEIGHT" -le 990 ]; then
      SENSOR_MAX_FRAMERATE=120
    fi
    MACROBLOCKS_PER_FRAME=$(( ((WIDTH + 15) / 16) * ((HEIGHT + 15) / 16) ))
    ENCODER_MAX_FRAMERATE=$(( 245760 / MACROBLOCKS_PER_FRAME ))
    MAX_FRAMERATE=$SENSOR_MAX_FRAMERATE
    if [ "$ENCODER_MAX_FRAMERATE" -lt "$MAX_FRAMERATE" ]; then
      MAX_FRAMERATE=$ENCODER_MAX_FRAMERATE
    fi
    FRAMERATE=$(clamp_int "$(get .camera.framerate)" 1 "$MAX_FRAMERATE" 30)
    BITRATE=$(clamp_int "$(get .camera.bitrate)" 1000000 25000000 4500000)
    KEYFRAME_INTERVAL=$(clamp_int "$(get .camera.keyframeInterval)" 1 300 30)
    ROTATION=$(enum_or "$(get .camera.rotation)" 0 0 180)
    PROFILE=$(enum_or "$(get .camera.profile)" baseline baseline main high)
    LEVEL=$(enum_or "$(get .camera.level)" 4.2 4 4.1 4.2)
    AWB=$(enum_or "$(get .camera.awb)" auto \
      auto incandescent tungsten fluorescent indoor daylight cloudy)
    DENOISE=$(enum_or "$(get .camera.denoise)" off \
      auto off cdn_off cdn_fast cdn_hq)
    EV=$(clamp_num "$(get .camera.exposureValue)" -8 8 0)
    BRIGHTNESS=$(clamp_num "$(get .camera.brightness)" -1 1 0)
    CONTRAST=$(clamp_num "$(get .camera.contrast)" 0 15 1)
    SATURATION=$(clamp_num "$(get .camera.saturation)" 0 15 1)
    SHARPNESS=$(clamp_num "$(get .camera.sharpness)" 0 15 1)
    HFLIP=$(get .camera.hflip)
    VFLIP=$(get .camera.vflip)

    # Full-FOV mode (2028x1520, SRGGB12) reads the whole sensor and scales
    # down to WIDTHxHEIGHT; the crop mode (1332x990, SRGGB10) instead reads a
    # ~2/3 crop of the sensor for a higher framerate ceiling. The crop mode is
    # only used when it's actually big enough to produce WIDTHxHEIGHT. On the
    # CM5's PiSP, libcamera turns the packed (P) raw request into its
    # compressed raw format.
    if [ "$CROP_FOV" = "true" ] && [ "$WIDTH" -le 1332 ] && [ "$HEIGHT" -le 990 ]; then
      MODE="1332:990:10:P"
    else
      MODE="2028:1520:12:P"
    fi

    # Writing libav's output to stdout needs `--libav-format h264`;
    # `--low-latency` picks x264's ultrafast/zerolatency presets.
    set -- \
      -t 0 -n --inline \
      --camera "$CAMERA" \
      --mode "$MODE" \
      --width "$WIDTH" --height "$HEIGHT" --framerate "$FRAMERATE" \
      --codec h264 --libav-format h264 --low-latency \
      --profile "$PROFILE" --level "$LEVEL" \
      -b "$BITRATE" -g "$KEYFRAME_INTERVAL" \
      --rotation "$ROTATION" \
      --awb "$AWB" --ev "$EV" \
      --brightness "$BRIGHTNESS" --contrast "$CONTRAST" \
      --saturation "$SATURATION" --sharpness "$SHARPNESS" \
      --denoise "$DENOISE"

    if [ "$HFLIP" = "true" ]; then set -- "$@" --hflip; fi
    if [ "$VFLIP" = "true" ]; then set -- "$@" --vflip; fi

    # go2rtc keeps only the first 512 bytes of stderr for its error message.
    # Drop libcamera's start-up INFO lines so rpicam-vid's own error fits.
    export LIBCAMERA_LOG_LEVELS='*:WARN'

    # Mainboard: one photo socket per camera, because camerad replaces any
    # socket file at its path. Numbered like rov_firmware/photo.py: photo-1.sock
    # is camera 1 (index 0, stream cam), photo-2.sock camera 2 (stream cam2).
    set -- --photo-socket "/run/${photoSocketDirectory}/photo-$((CAMERA + 1)).sock" "$@"
    exec ${lib.getExe camerad} "$@" -o -
  '';

  # Applied by the firmware after a camera config change. Restarts the stream so
  # the wrapper above re-reads the config. `--no-block` keeps the firmware's
  # websocket loop responsive while systemd restarts the unit.
  cameraApply = pkgs.writeShellScriptBin "manafish-camera" ''
    exec ${systemctl} restart --no-block go2rtc.service
  '';
in {
  nixpkgs.overlays = [
    (_: prev: {
      rpicam-apps = headlessRpicamApps prev.rpicam-apps;
      rpi = prev.rpi.extend (_: rpiPrev: {
        rpicam-apps = headlessRpicamApps rpiPrev.rpicam-apps;
      });
    })
  ];

  environment.systemPackages = with pkgs; [
    rpi.libcamera
    rpi.rpicam-apps
    cameraApply
  ];
  # Every unit (go2rtc and its rpicam-vid), and shells, SSH and sudo via PAM.
  systemd.globalEnvironment.LIBPISP_BE_CONFIG_FILE = libpispConfig;
  environment.sessionVariables.LIBPISP_BE_CONFIG_FILE = libpispConfig;
  # A libpisp update that moves the file fails the build, not the cameras.
  system.checks = [(pkgs.runCommand "libpisp-config" {} "test -f ${libpispConfig} && touch $out")];

  # Allow `pi` to restart only go2rtc.service without a password, so camera
  # setting changes can be applied at runtime without a rebuild.
  security.polkit = {
    enable = true;
    extraConfig = ''
      polkit.addRule(function (action, subject) {
        if (
          action.id == "org.freedesktop.systemd1.manage-units" &&
          action.lookup("unit") == "go2rtc.service" &&
          subject.user == "pi"
        ) {
          return polkit.Result.YES;
        }
      });
    '';
  };

  # Run go2rtc as `pi` so the stream wrapper can read the 0600 ROV config file
  # (owner match). The `video` group grants access to the camera devices.
  systemd.services.go2rtc = {
    # The setup unit restores the persisted config while deploying a new image.
    # Do not construct the camera command until that file is in place.
    after = ["manafish-setup.service"];
    requires = ["manafish-setup.service"];
    serviceConfig = {
      DynamicUser = lib.mkForce false;
      User = lib.mkForce "pi";
      Group = lib.mkForce "video";
      ProtectHome = lib.mkForce false;
      # Owned by `pi`, so only the firmware can ask the camera for photos.
      RuntimeDirectory = photoSocketDirectory;
      RuntimeDirectoryMode = "0700";
    };
  };

  # Camera config changes are applied by the firmware service at runtime.
  systemd.services.manafish-firmware.path = [cameraApply];

  services.go2rtc = {
    enable = true;
    settings = {
      # Camera and encoder parameters are generated at launch from the ROV
      # config by manafish-camera-stream, so they can be changed from the app
      # without rebuilding the firmware image. go2rtc starts an exec source
      # when the first client connects and stops it after the last one
      # leaves, so each camera only encodes while someone watches it.
      streams = {
        cam = "exec:${cameraStream} 0";
        cam2 = "exec:${cameraStream} 1";
      };
      api = {
        listen = ":1984";
        origin = "*";
      };
      webrtc.listen = ":8555";
      # The app's object detection reads the camera from rtsp://<rov>:8554/cam.
      rtsp.listen = ":8554";
      rtmp.listen = "";
    };
  };
}
