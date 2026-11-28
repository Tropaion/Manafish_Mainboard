#!/usr/bin/env bash
# Deploy a NixOS generation of software/ to the ROV over the Ethernet tether
# (wiki 7.8). Builds on this workstation (aarch64 through qemu binfmt), copies
# the closure and switches; the device keeps its
# /home/pi/firmware/src/rov_firmware/config.json.
set -euo pipefail

usage() {
  cat <<'EOF'
Usage: software/scripts/update-rov.sh [--rev REV | --rollback]

  --rev REV     commit to deploy (default: HEAD; a dirty software/ tree is
                refused unless --rev is given)
  --rollback    switch the ROV back to its previous generation
EOF
}

ip=10.10.10.10 # static on every Manafish image
host=pi@$ip
rev=
mode=switch
while (($#)); do
  case $1 in
    --rev) rev=${2:?--rev needs a commit}; shift 2 ;;
    --rollback) mode=rollback; shift ;;
    -h | --help) usage; exit 0 ;;
    *) usage >&2; exit 2 ;;
  esac
done

repo=$(git -C "$(dirname "${BASH_SOURCE[0]}")" rev-parse --show-toplevel)
if [[ -z $rev && $mode != rollback ]] && [[ -n $(git -C "$repo" status --porcelain -- software) ]]; then
  echo "software/ has uncommitted changes, which would not be deployed." >&2
  echo "Commit them first, or pass --rev HEAD to deploy the last commit anyway." >&2
  exit 1
fi
# set -e ends the script when the substitution exits.
rev=$(git -C "$repo" rev-parse --quiet --verify "${rev:-HEAD}^{commit}" ||
  { echo "Unknown commit: ${rev:-HEAD}" >&2; exit 1; })
flake="git+file://$repo?dir=software&rev=$rev"

# --no-reexec: otherwise nixos-rebuild-ng re-executes itself as the target's
# aarch64 nixos-rebuild (emulated); this pinned one is the same version.
rebuild() {
  nix shell --inputs-from "$flake" nixpkgs#nixos-rebuild-ng -c \
    nixos-rebuild "$@" --no-reexec --target-host "$host" --sudo --ask-sudo-password
}

if ! ping -c 1 -W 2 "$ip" >/dev/null 2>&1; then
  echo "The ROV does not answer at $ip." >&2
  echo "Check the tether cable and that the ROV is powered; it is static and" >&2
  echo "gives this PC an address by DHCP. Never plug it into a LAN." >&2
  exit 1
fi
if ! ssh -o BatchMode=yes -o ConnectTimeout=5 "$host" true; then
  echo "ssh to $host without a password failed (see above)." >&2
  echo "Permission denied: install your key once (device password: manafish):" >&2
  echo "  ssh-copy-id $host" >&2
  echo "Host key changed after a reflash: ssh-keygen -R $ip" >&2
  exit 1
fi

if [[ $mode == rollback ]]; then
  action="roll $host back to its previous generation"
else
  action="deploy ${rev:0:7} to $host"
fi
echo "This will $action."
echo "If manafish-firmware changes it restarts: the MCU is reset and ESC power"
echo "goes off (switch it on again in the app). Keep the thrusters clear."
read -rp "Continue? [y/N] " answer
[[ $answer == [yY] ]] || exit 1

if [[ $mode == rollback ]]; then
  rebuild switch --rollback
else
  rebuild switch --flake "$flake#cm5-mainboard" --accept-flake-config
fi
