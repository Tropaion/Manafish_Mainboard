{
  nixConfig = {
    extra-substituters = [
      "https://cache.nixos.org"
      "https://nix-community.cachix.org"
      "https://nixos-raspberrypi.cachix.org"
    ];
    extra-trusted-public-keys = [
      "cache.nixos.org-1:6NCHdD59X431o0gWypbMrAURkbJ16ZPMQFGspcDShjY="
      "nix-community.cachix.org-1:mB9FSh9qf2dCimDSUo8Zy7bkq5CX+/rkCWyvRCYg3Fs="
      "nixos-raspberrypi.cachix.org-1:4iMO9LXa8BqhU+Rpg6LQKiGa2lsNh/j2oiYLNOQ5sPI="
    ];
  };

  inputs = {
    # Rev-pinned so flake.lock can't drift on local nix commands. Renovate's
    # nix manager bumps this string, gated by minimumReleaseAge in
    # .github/renovate.json so nixos-raspberrypi.cachix.org has time to
    # populate aarch64 substitutes before we move.
    nixos-raspberrypi.url = "github:nvmd/nixos-raspberrypi/1b9ac7d374d1cd5e6e09593f399979b7f99d454d";
    nixpkgs.follows = "nixos-raspberrypi/nixpkgs";
    impermanence = {
      url = "github:nix-community/impermanence";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    treefmt-nix = {
      url = "github:numtide/treefmt-nix";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    ms5837-src = {
      url = "github:bluerobotics/ms5837-python";
      flake = false;
    };
    numpydantic-src = {
      url = "github:p2p-ld/numpydantic";
      flake = false;
    };
    mcu-firmware = {
      url = "https://github.com/Tropaion/Manafish_Mainboard/releases/download/firmware-v1.0.4-mb.2/mainboard-v1.0.4-mb.2.uf2";
      flake = false;
    };
    esc-firmware = {
      url = "https://github.com/manafishrov/esc-firmware/releases/download/v2.21.1/AM32_SKYSTARS_AM60_V2_F421_2.21.1.bin";
      flake = false;
    };
  };

  outputs = {
    self,
    nixpkgs,
    nixos-raspberrypi,
    impermanence,
    treefmt-nix,
    ...
  } @ inputs: let
    lockedInputs = (builtins.fromJSON (builtins.readFile ./flake.lock)).nodes;
    releaseVersionFromLock = inputName: let
      url = lockedInputs.${inputName}.locked.url or "";
      # Mainboard MCU releases are tagged firmware-vX.Y.Z-mb.N.
      matched = builtins.match ".*/download/(firmware-)?(v[^/]+)/.*" url;
      version =
        if matched == null
        then ""
        else nixpkgs.lib.last matched;
      semver = builtins.match "v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)(-[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?(\\+[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?" version;
      rcLike = builtins.match ".*-[rR][cC].*" version != null;
      canonicalRc = builtins.match "v(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)\\.(0|[1-9][0-9]*)-rc\\.[1-9][0-9]*(\\+[0-9A-Za-z]+([.-][0-9A-Za-z]+)*)?" version;
    in
      if matched == null || semver == null || (rcLike && canonicalRc == null)
      then throw "${inputName} must be locked to a versioned GitHub release URL"
      else version;
    mcuFirmwareVersion = releaseVersionFromLock "mcu-firmware";
    escFirmwareVersion = releaseVersionFromLock "esc-firmware";
    supportedSystems = [
      "aarch64-linux"
      "x86_64-linux"
      "aarch64-darwin"
    ];

    version = self.shortRev or self.dirtyShortRev or "dev";

    forAllSystems = nixpkgs.lib.genAttrs supportedSystems;
  in {
    nixosConfigurations.cm5-mainboard = nixos-raspberrypi.lib.nixosSystem {
      specialArgs = {
        inherit inputs version nixos-raspberrypi mcuFirmwareVersion escFirmwareVersion;
      };
      modules = [
        nixos-raspberrypi.nixosModules.raspberry-pi-5.base
        nixos-raspberrypi.nixosModules.sd-image
        impermanence.nixosModules.impermanence
        {
          system.stateVersion = "25.11";
          # nixos-raspberrypi sets baseName, which names the file inside
          # result/sd-image/ (fileName would only name the store path).
          image.baseName = nixpkgs.lib.mkForce "manafish-cm5-mainboard-${version}";
          documentation = {
            enable = false;
            doc.enable = false;
            info.enable = false;
            man.enable = false;
            nixos.enable = false;
          };
        }
        {
          # Mainboard: markers in the system closure. The in-app update
          # (nix/update.nix) refuses a closure for another product or one
          # whose release differs from the request; software-release.yml
          # checks them against the tag. The release is the same
          # <version>-mb.<N> that image_version.py reports.
          system.systemBuilderCommands = let
            projectVersion = (builtins.fromTOML (builtins.readFile ./pyproject.toml)).project.version;
            mainboardRelease = nixpkgs.lib.trim (builtins.readFile ./src/rov_firmware/mainboard_release);
          in ''
            printf '%s' cm5-mainboard > $out/manafish-product
            printf '%s' ${nixpkgs.lib.escapeShellArg "${projectVersion}-mb.${mainboardRelease}"} > $out/manafish-image-version
          '';
        }
        ./nix/board.nix
        ./nix/camera.nix
        ./nix/sensors.nix
        ./nix/mcu.nix
        ./nix/networking.nix
        ./nix/firmware.nix
        ./nix/system.nix
        ./nix/impermanence.nix
      ];
    };

    packages = forAllSystems (_: {
      inherit (self.nixosConfigurations.cm5-mainboard.config.system.build) sdImage;
      default = self.nixosConfigurations.cm5-mainboard.config.system.build.sdImage;
    });

    checks = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
      cameraPkgs = self.nixosConfigurations.cm5-mainboard.pkgs;
      # The CM5 encodes H.264 with libx264 through libav (camera.nix).
      headlessFlags =
        ["-Denable_libav=enabled"]
        ++ map (backend: "-Denable_${backend}=disabled") [
          "drm"
          "egl"
          "wayland"
          "qt"
          "opencv"
        ];
      isHeadless = package: builtins.all (flag: builtins.elem flag package.mesonFlags) headlessFlags;
      # Checked on the rpi variant only: the top-level one's buildInputs don't evaluate.
      hasX264 = package: builtins.any (input: nixpkgs.lib.hasPrefix "ffmpeg" (input.pname or "") && builtins.elem "--enable-libx264" input.configureFlags) package.buildInputs;
    in {
      camera-headless = assert nixpkgs.lib.assertMsg
      (builtins.all isHeadless [cameraPkgs.rpicam-apps cameraPkgs.rpi.rpicam-apps] && hasX264 cameraPkgs.rpi.rpicam-apps)
      "Both rpicam-apps variants must keep every headless backend disabled with libav on, and the linked ffmpeg needs libx264";
        pkgs.runCommand "camera-headless" {} "touch $out";
    });

    formatter = forAllSystems (system:
      (treefmt-nix.lib.evalModule nixpkgs.legacyPackages.${system} {
        projectRootFile = "flake.nix";
        programs = {
          alejandra.enable = true;
          statix.enable = true;
          deadnix.enable = true;
        };
      })
      .config
      .build
      .wrapper);

    devShells = forAllSystems (system: let
      pkgs = nixpkgs.legacyPackages.${system};
    in {
      default = pkgs.mkShell {
        buildInputs = [
          pkgs.minisign
          pkgs.uv
          pkgs.python313
        ];
        env = {
          UV_PYTHON_DOWNLOADS = "never";
          UV_PYTHON = nixpkgs.lib.getExe pkgs.python313;
          LD_LIBRARY_PATH = nixpkgs.lib.makeLibraryPath [pkgs.stdenv.cc.cc.lib pkgs.zlib];
        };
        # uv installs ruff and ty (pinned in pyproject.toml) as prebuilt PyPI
        # wheels whose ELF interpreter is /lib64/ld-linux-x86-64.so.2, which
        # NixOS lacks. Patch the venv binaries to the nix loader so `uv run
        # ruff` / `uv run ty` work the same on NixOS as on every other OS — one
        # invocation path everywhere (local, pre-commit, CI). No-op off NixOS.
        shellHook = ''
          if [ -e /etc/NIXOS ] && [ -f pyproject.toml ]; then
            ${pkgs.lib.getExe pkgs.uv} sync --quiet
            _loader="${pkgs.stdenv.cc.libc}/lib/ld-linux-x86-64.so.2"
            for _bin in ruff ty; do
              _path=".venv/bin/$_bin"
              if [ -f "$_path" ] && \
                 [ "$(${pkgs.patchelf}/bin/patchelf --print-interpreter "$_path" 2>/dev/null)" != "$_loader" ]; then
                ${pkgs.patchelf}/bin/patchelf --set-interpreter "$_loader" "$_path" || true
              fi
            done
            unset _loader _bin _path
          fi
        '';
      };
    });
  };
}
