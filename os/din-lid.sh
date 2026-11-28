# din-lid: the privileged half of Settings → Battery & Power's "When the lid
# is closed".
#
# logind decides what closing the lid does. By default it sleeps (or, where
# os/configuration.nix's dinos-hibernation set it up, sleeps and then
# hibernates); docked, it does nothing. This chooses whether it keeps running
# instead, always or only while a charger is plugged in, for servers, the
# Assistant, downloads and virtual machines to carry on with the lid shut.
# The choice is kept in MODE_FILE and put in a logind drop-in after
# hibernation's (50-), so its keys win where it sets them and hibernation's
# stand where it doesn't: plugged-in leaves the battery's lid to sleep and
# hibernate as before. It's in /run, so the din-lid service writes it again
# at every boot.
#
# Din runs this through sudo from electron/lid.mts, and locks the screen
# itself when the lid closes and logind leaves the computer running.
#
#   din-lid set <sleep|plugged-in|keep-running>
#       Choose, and tell logind.
#   din-lid apply
#       Write the drop-in for what was chosen (at boot).

MODE_FILE=/var/lib/din/lid
DROPIN=/run/systemd/logind.conf.d/60-dinos-lid.conf

die() {
  echo "$*" >&2
  exit 1
}

usage() {
  die "usage: din-lid set <sleep|plugged-in|keep-running> | din-lid apply"
}

saved_mode() {
  local line
  [[ -r $MODE_FILE ]] || { echo sleep; return; }
  read -r line <"$MODE_FILE" || true
  case "${line#LID=}" in
    plugged-in | keep-running) echo "${line#LID=}" ;;
    *) echo sleep ;;
  esac
}

write_dropin() {
  case "$1" in
    sleep)
      rm -f "$DROPIN"
      ;;
    plugged-in)
      mkdir -p "$(dirname "$DROPIN")"
      printf '[Login]\nHandleLidSwitchExternalPower=ignore\n' >"$DROPIN"
      ;;
    keep-running)
      mkdir -p "$(dirname "$DROPIN")"
      printf '[Login]\nHandleLidSwitch=ignore\nHandleLidSwitchExternalPower=ignore\n' >"$DROPIN"
      ;;
  esac
}

# At boot the drop-in is written before logind starts, and it reads it then.
# Run by the din-lid service (`apply`), which is ordered before logind, the
# reload mustn't be waited for: its job waits for the service's own start to
# finish, so waiting for it hangs both for good. A system switch that starts
# the service with logind running did just that, and every job queued behind
# it, Din's start among them, waited too: a restart of Din left the screen
# black. `--no-block` leaves the reload queued to run once the start is done.
reload_logind() {
  systemctl is-active -q systemd-logind.service || return 0
  systemctl "$@" reload systemd-logind || systemctl kill -s HUP systemd-logind
}

set_mode() {
  [[ $# == 1 ]] || usage
  case "$1" in
    sleep | plugged-in | keep-running) ;;
    *) die "Not a lid setting: $1 (sleep, plugged-in or keep-running)" ;;
  esac

  mkdir -p "$(dirname "$MODE_FILE")"
  local tmp
  tmp=$(mktemp "$MODE_FILE.XXXXXX")
  echo "LID=$1" >"$tmp"
  chmod 644 "$tmp"
  mv "$tmp" "$MODE_FILE"

  write_dropin "$1"
  reload_logind
}

case "${1:-}" in
  set)
    shift
    set_mode "$@"
    ;;
  apply)
    write_dropin "$(saved_mode)"
    reload_logind --no-block
    ;;
  *) usage ;;
esac
