# din-ssh: the privileged half of Settings → Firewall → Remote Login.
#
# The SSH server is a system service, and starting and stopping one takes
# root. So Din runs this through sudo from electron/firewall.mts.
#
#   din-ssh on|off
#       Start the SSH server and have it start at boot, or stop it and keep
#       it stopped. Sessions already logged in stay.

# NixOS's read-only /etc can't enable a unit, so sshd is off unless this
# file is there: its unit has a condition on it (configuration.nix).
ON_FILE=/var/lib/din/ssh-on
SSHD=sshd.service

die() {
  echo "$*" >&2
  exit 1
}

[[ $# == 1 ]] || die "usage: din-ssh on|off"
case $1 in
  on)
    mkdir -p "$(dirname "$ON_FILE")"
    touch "$ON_FILE"
    systemctl start "$SSHD"
    ;;
  off)
    rm -f "$ON_FILE"
    systemctl stop "$SSHD"
    ;;
  *) die "usage: din-ssh on|off" ;;
esac
