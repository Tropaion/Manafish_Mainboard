# Mainboard: in-app CM5 software update over the tether (wiki 6.8).
#
# The firmware service (user pi, software_update.py) receives a signed release
# closure from the app into /home/pi/.local/share/manafish/update and starts
# manafish-update-install.service; manafish-update-rollback.service boots the
# previous generation. Both run nix/manafish-update.sh as root and report their
# phase as the unit's status text (systemd-notify, hence NotifyAccess=all), a
# failure in /run/manafish-update/error and the reboot in
# /run/manafish-update/rebooting (systemd drops a oneshot that exited 0 with
# its status text). The script copies the staged files
# into /persistent/manafish-update (root only) and trusts the archive only
# after minisign has checked that copy against update-signing.pub (the public
# key of the release workflow's SOFTWARE_SIGNING_KEY, the same as the app's
# SIGNING_PUBLIC_KEY).
{
  config,
  pkgs,
  ...
}: let
  manafishUpdate = pkgs.writeShellApplication {
    name = "manafish-update";
    # The system's own nix and systemd, the versions the daemon and PID 1 run.
    runtimeInputs = [
      pkgs.minisign
      pkgs.zstd
      pkgs.jq
      pkgs.coreutils
      pkgs.gnugrep
      config.nix.package
      config.systemd.package
    ];
    # Fixed here, so nothing in the unit environment can redirect the script.
    text =
      ''
        MANAFISH_UPDATE_KEY=${./update-signing.pub}
        MANAFISH_UPDATE_ROOT=
      ''
      + builtins.readFile ./manafish-update.sh;
  };
  units = {
    install = "manafish-update-install";
    rollback = "manafish-update-rollback";
    gc = "manafish-update-gc";
  };
  unit = action: {
    description = "Manafish software update (${action})";
    # Never part of a switch or a boot; only the firmware service starts them.
    restartIfChanged = false;
    stopIfChanged = false;
    serviceConfig = {
      Type = "oneshot";
      NotifyAccess = "all";
      ExecStart = "${manafishUpdate}/bin/manafish-update ${action}";
      # A oneshot has no start timeout by default. The script reports the stop
      # as failed; the firmware service keeps ESC power off until the unit ends.
      TimeoutStartSec = "1h";
    };
  };
in {
  systemd.services = {
    # A collection that runs while the closure is imported could take its
    # still unrooted paths.
    ${units.install} = unit "install" // {after = ["${units.gc}.service"];};
    ${units.rollback} = unit "rollback";
    # The rollback target for deviceInfo (/run/manafish-update/generations.json).
    manafish-update-info = {
      description = "Manafish software update (generations)";
      wantedBy = ["multi-user.target"];
      before = ["manafish-firmware.service"];
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${manafishUpdate}/bin/manafish-update info";
      };
    };
    # Frees the generations an install deleted, after the boot has finished.
    ${units.gc} = {
      description = "Manafish software update (store garbage collection)";
      wantedBy = ["multi-user.target"];
      after = ["multi-user.target"];
      restartIfChanged = false;
      serviceConfig = {
        Type = "oneshot";
        ExecStart = "${config.nix.package}/bin/nix-store --gc";
        Nice = 19;
        IOSchedulingClass = "idle";
      };
    };
  };

  # Let `pi` (the firmware service) start only the install and rollback units.
  security.polkit = {
    enable = true;
    extraConfig = ''
      polkit.addRule(function (action, subject) {
        if (
          action.id == "org.freedesktop.systemd1.manage-units" &&
          subject.user == "pi" &&
          (action.lookup("unit") == "${units.install}.service" ||
            action.lookup("unit") == "${units.rollback}.service") &&
          action.lookup("verb") == "start"
        ) {
          return polkit.Result.YES;
        }
      });
    '';
  };
}
