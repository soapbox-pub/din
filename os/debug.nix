{ pkgs, lib, ... }:

# Remote access for debugging DinOS on real hardware: `nix build ./os#debug-image`.
# Never part of the shipped image. The system's sshd (configuration.nix)
# takes keys only, and none are baked in; here it lets root in too - the
# authorized key (and any WiFi profile) is added to the written stick, so
# nothing secret lands in the store or the repo. The machine
# announces itself as dinos.local. grim screenshots the screen; wtype and
# wlrctl type and click into it (all with WAYLAND_DISPLAY=din-shell, Din's
# compositor's socket).
{
  services.openssh.settings.PermitRootLogin = lib.mkForce "prohibit-password";
  # On from the first boot, whatever Settings → Firewall said before.
  systemd.tmpfiles.rules = [ "f /var/lib/din/ssh-on 0644 root root -" ];

  services.avahi = {
    enable = true;
    nssmdns4 = true;
    publish = {
      enable = true;
      addresses = true;
    };
  };

  environment.systemPackages = with pkgs; [ grim wtype wlrctl ];

  # The compositor offers wtype and wlrctl a virtual keyboard and pointer only
  # here: anywhere else, any process of din's could drive Din with them.
  systemd.services.din-shell.environment.DIN_COMPOSITOR_VIRTUAL_INPUT = "1";
}
