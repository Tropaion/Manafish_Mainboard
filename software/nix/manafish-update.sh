#!/usr/bin/env bash
# Mainboard: the root side of the in-app CM5 software update (wiki 6.8).
#
#   manafish-update install    verify, import and boot the staged closure
#   manafish-update rollback   boot the generation before the booted one
#   manafish-update info       write the rollback target to generations.json
#
# nix/update.nix runs install and rollback as oneshot units that pi may start
# (polkit), info at boot, and fixes MANAFISH_UPDATE_KEY (the image's minisign
# key) and MANAFISH_UPDATE_ROOT (empty). The tests run it against fakes under
# a temporary root.
#
# The firmware service (user pi) staged closure.zst, its .minisig and
# request.json. Nothing in them is trusted until minisign has checked the
# archive against the built-in key: the signed trusted comment names the
# release file, so the version in request.json must match it, and the store
# path must come out of that archive. pi can change its files at any time, so
# the script first copies them into a directory only root can write and reads
# nothing else. Each phase becomes the unit's status text; a failure writes
# its reason to /run/manafish-update/error (the ERR trap names the step), and
# the firmware service reads it once the unit has failed. Right before the
# reboot, /run/manafish-update/rebooting names the action instead.
#
# Generations count from the one that booted (/run/booted-system), not from
# the one the profile points to: the two differ after a power cut during an
# install or after the operator booted an older generation by hand, and the
# booted one is the only generation known to work.
set -Eeuo pipefail

root=${MANAFISH_UPDATE_ROOT:-}
key=${MANAFISH_UPDATE_KEY:?MANAFISH_UPDATE_KEY must name the minisign public key}
product=cm5-mainboard
staging=$root/home/pi/.local/share/manafish/update
# Root-only, on the same eMMC filesystem as /nix.
work=$root/persistent/manafish-update
run_dir=$root/run/manafish-update
profile=$root/nix/var/nix/profiles/system
booted_system=$root/run/booted-system
version_pattern='^[0-9]+\.[0-9]+\.[0-9]+(-rc\.[0-9]+)?-mb\.[0-9]+$'
action=${1:-}
phase=starting
current=
booted=
previous=
numbers=()

enter() { # <phase>
  phase=$1
  # Without NOTIFY_SOCKET (outside the unit) there is nobody to tell.
  systemd-notify --status="$phase" || true
  echo "manafish-update $action: $phase"
}

fail() { # <error>
  trap - ERR TERM
  rm -rf "$work" || true
  if [[ $action == install && $phase =~ ^(importing|installing)$ ]]; then
    # An import that stopped leaves unrooted store paths behind; the ROV has
    # nothing else unrooted worth keeping, and gc never touches generations.
    nix-store --gc >/dev/null || echo "nix-store --gc failed" >&2
  fi
  printf '%s\n' "$1" >"$run_dir/error" || true
  info || echo "Writing generations.json failed" >&2
  echo "manafish-update $action failed: $1" >&2
  exit 1
}

# Sets $numbers (every generation), $current (the profile's), $booted (the
# highest one that holds /run/booted-system, else $current) and $previous (the
# highest one below $booted, the rollback target). It never fails: info runs
# it from fail().
scan() {
  local link number running target
  current='' booted='' previous='' numbers=()
  link=$(readlink "$profile") || link=
  if [[ ${link##*/} =~ ^system-([0-9]+)-link$ ]]; then
    current=${BASH_REMATCH[1]}
  fi
  running=$(readlink -e "$booted_system") || running=
  for link in "$profile"-*-link; do
    [[ -L $link && ${link##*/} =~ ^system-([0-9]+)-link$ ]] || continue
    number=${BASH_REMATCH[1]}
    numbers+=("$number")
    target=$(readlink -e "$link") || continue
    if [[ -n $running && $target == "$running" ]] && ((number > ${booted:-0})); then
      booted=$number
    fi
  done
  booted=${booted:-$current}
  for number in "${numbers[@]}"; do
    if ((number < ${booted:-0} && number > ${previous:-0})); then
      previous=$number
    fi
  done
}

info() {
  local version=''
  scan
  if [[ -n $previous ]]; then
    version=$(cat "$profile-$previous-link/manafish-image-version" 2>/dev/null) || version=
    [[ $version =~ $version_pattern ]] || version=
  fi
  mkdir -p "$run_dir"
  jq -n --arg available "${previous:+true}" --arg version "$version" \
    '{rollbackAvailable: ($available == "true"),
      previousImageVersion: (if $version == "" then null else $version end)}' \
    >"$run_dir/generations.json.tmp"
  mv -f "$run_dir/generations.json.tmp" "$run_dir/generations.json"
}

boot_entry() { # <generation>: make it the boot default again
  nix-env -p "$profile" --switch-generation "$1"
  "$(readlink -f "$profile")/bin/switch-to-configuration" boot
}

reboot_now() {
  enter rebooting
  # The reboot stops this unit: neither that stop nor its exit is a failure.
  trap - ERR TERM
  sync
  # systemd forgets a oneshot that ended well, status text included, so this
  # marker tells the firmware service the unit ended in the reboot.
  printf '%s\n' "$action" >"$run_dir/rebooting"
  if ! systemctl reboot; then
    rm -f "$run_dir/rebooting"
    fail "The reboot could not be started; the ROV boots the selected system at its next start"
  fi
}

install() {
  local request=$work/request.json archive=$work/closure.zst
  local signature=$work/closure.zst.minisig imported=$work/imported
  local version store_path comment old new number field signed='' name
  local -a fields newer=() stale=()

  enter verifying
  for name in request.json closure.zst.minisig closure.zst; do
    [[ -f $staging/$name ]] || fail "No staged update was found"
  done
  rm -rf "$work"
  mkdir -m 0700 "$work"
  # -P copies a symlink as a symlink, which the check below refuses.
  cp -P -- "$staging/request.json" "$staging/closure.zst.minisig" "$staging/closure.zst" "$work/"
  for name in request.json closure.zst.minisig closure.zst; do
    [[ -f $work/$name && ! -L $work/$name ]] || fail "A staged file is not a regular file"
  done
  # Frees the space the import needs.
  rm -f "$staging/closure.zst"

  version=$(jq -r .version "$request")
  store_path=$(jq -r .storePath "$request")
  [[ $version =~ $version_pattern ]] || fail "Invalid version $version"
  [[ $store_path =~ ^/nix/store/[0-9a-z]{32}-nixos-system-[^/]+$ ]] ||
    fail "Invalid store path $store_path"
  comment=$(minisign -V -Q -p "$key" -m "$archive" -x "$signature") ||
    fail "The archive's signature is not valid for this ROV's release key"
  # minisign -S writes "timestamp:<t>\tfile:<name>\thashed".
  IFS=$'\t' read -ra fields <<<"$comment"
  for field in "${fields[@]}"; do
    if [[ $field == "file:$product-$version.closure.zst" ]]; then
      signed=1
    fi
  done
  [[ -n $signed ]] || fail "The signature is for another file: $comment"

  enter importing
  zstd -dc "$archive" | nix-store --import >"$imported"
  grep -qxF "$store_path" "$imported" || fail "The archive does not contain $store_path"
  [[ $(cat "$root$store_path/manafish-product") == "$product" ]] ||
    fail "The archive is not a $product system"
  [[ $(cat "$root$store_path/manafish-image-version") == "$version" ]] ||
    fail "The archive's system is not version $version"

  enter installing
  scan
  [[ -n $booted ]] || fail "The system profile has no generation"
  old=$booted
  if ((current != old)); then
    nix-env -p "$profile" --switch-generation "$old"
  fi
  # Generations above the booted one (an interrupted install, or one that did
  # not boot) would take the number the next install and rollback expect.
  for number in "${numbers[@]}"; do
    if ((number > old)); then
      newer+=("$number")
    fi
  done
  if ((${#newer[@]})); then
    nix-env -p "$profile" --delete-generations "${newer[@]}"
  fi
  nix-env -p "$profile" --set "$store_path"
  scan
  new=$current
  if ! "$root$store_path/bin/switch-to-configuration" boot; then
    boot_entry "$old"
    nix-env -p "$profile" --delete-generations "$new"
    fail "The new system could not be made the boot default; the ROV keeps its current system"
  fi

  # The system is installed: cleanup failures must not stop the reboot.
  rm -rf "$work" || echo "Deleting $work failed" >&2
  rm -f "$staging/closure.zst.minisig" "$staging/request.json" || true
  # Keep the new generation and the booted one, for a rollback. Their store
  # paths go after the reboot (manafish-update-gc.service, at idle priority).
  for number in "${numbers[@]}"; do
    if ((number != new && number != old)); then
      stale+=("$number")
    fi
  done
  if ((${#stale[@]})); then
    nix-env -p "$profile" --delete-generations "${stale[@]}" ||
      echo "Deleting old generations failed" >&2
  fi
  reboot_now
}

rollback() {
  local old
  enter installing
  scan
  [[ -n $previous ]] || fail "There is no generation before the running one"
  old=$booted
  nix-env -p "$profile" --switch-generation "$previous"
  if ! "$(readlink -f "$profile")/bin/switch-to-configuration" boot; then
    boot_entry "$old"
    fail "The previous system could not be made the boot default; the ROV keeps its current system"
  fi
  reboot_now
}

case $action in
  install | rollback)
    trap 'fail "The $phase step failed: $BASH_COMMAND"' ERR
    # systemd stops the unit after its TimeoutStartSec (nix/update.nix).
    trap 'fail "The update was stopped during the $phase step"' TERM
    mkdir -p "$run_dir"
    rm -f "$run_dir/error" "$run_dir/rebooting"
    if [[ $action == install ]]; then install; else rollback; fi
    ;;
  info) info ;;
  *)
    echo "Usage: manafish-update install|rollback|info" >&2
    exit 2
    ;;
esac
