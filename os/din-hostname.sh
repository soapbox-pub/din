# din-hostname: the privileged half of Settings → About → Name.
#
# The computer's name is systemd-hostnamed's, which asks polkit for an
# administrator's password before changing it. So Din runs this through sudo
# from electron/hostname.mts, as it runs din-time, and it runs hostnamectl as
# root. Reading the name needs no privileges.
#
#   din-hostname set <network-name> <name>
#       Call the computer <name> ("Din's Laptop": what nearby devices are
#       shown), and <network-name> (dins-laptop: the hostname, and
#       <network-name>.local over mDNS) on the network.
#
# hostnamed keeps both in /var/lib/din/name (configuration.nix), so they
# last across restarts.

die() {
  echo "$*" >&2
  exit 1
}

set_name() {
  local host=$1 name=$2
  [[ $host =~ ^[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?$ ]] || die "Not a network name: $host"
  # Din allows 63 characters; at four bytes each that's 252, whether bash
  # counts characters or bytes under sudo's locale.
  [[ -n $name && ${#name} -le 252 && $name != *[[:cntrl:]]* ]] || die "Not a name: $name"
  # After --, a name starting with - is a name, not an option of hostnamectl's
  # (run as root: -H would have it ssh to another machine).
  hostnamectl hostname --static -- "$host"
  hostnamectl hostname --pretty -- "$name"
  # Avahi announces the name it started with until it's told another.
  avahi-set-host-name "$host" || echo "Couldn't give the network the new name until the next restart." >&2
}

case "${1:-}" in
  set)
    [[ $# == 3 ]] || die "usage: din-hostname set <network-name> <name>"
    set_name "$2" "$3"
    ;;
  *) die "usage: din-hostname set <network-name> <name>" ;;
esac
