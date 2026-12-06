{ pkgs, modules, din, deckmon, ngit }:

# The computer's name: `din` renames it through din-hostname, without a
# password, as Settings → About does (electron/hostname.mts), and the name
# lasts across a restart: the kernel's, hostnamed's, and Avahi's.
# `nix build ./os#checks.x86_64-linux.hostname`.
pkgs.testers.runNixOSTest {
  name = "dinos-hostname";
  node.specialArgs = { inherit din deckmon ngit; };
  nodes.machine = {
    imports = modules;
    systemd.services.din-shell.enable = pkgs.lib.mkForce false;
    virtualisation.memorySize = 2048;
  };

  testScript = ''
    import json
    import re
    import shlex

    def as_din(command):
        return machine.succeed("su - din -c " + shlex.quote(command))

    def names():
        status = json.loads(as_din("hostnamectl --json=short"))
        return machine.succeed("hostname").strip(), status["StaticHostname"], status["PrettyHostname"]

    def announces(name):
        # avahi-resolve exits 0 even when it finds nothing, so look at what it says.
        machine.wait_until_succeeds(
            "busctl call org.freedesktop.Avahi / org.freedesktop.Avahi.Server GetHostNameFqdn"
            f" | grep -qxF 's \"{name}.local\"'",
            timeout=60,
        )
        machine.wait_until_succeeds(f"${pkgs.avahi}/bin/avahi-resolve -4 -n {name}.local | grep -q '^{name}[.]local\\s'", timeout=60)

    pretty = "Din's Laptop"

    machine.wait_for_unit("multi-user.target")

    with subtest("a new system is called dinos"):
        assert names() == ("dinos", "dinos", None), names()
        assert machine.succeed("cat /var/lib/din/name/hostname").strip() == "dinos"
        announces("dinos")

    with subtest("din can't rename it with hostnamectl, which asks for a password"):
        machine.fail("su - din -c 'hostnamectl --no-ask-password hostname elsewhere'")

    with subtest("din renames it through din-hostname, without a password"):
        found = re.search(r"/nix/store/[^\s,]+/bin/din-hostname", machine.succeed("cat /etc/sudoers"))
        assert found, "sudo doesn't let din run din-hostname"
        helper = found.group(0)
        as_din(f"sudo -n {helper} set dins-laptop {shlex.quote(pretty)}")
        assert names() == ("dins-laptop", "dins-laptop", pretty), names()
        # What Din reads for Quick Share and Bluetooth login.
        assert "PRETTY_HOSTNAME=" in as_din("cat /etc/machine-info")
        announces("dins-laptop")

    with subtest("the name lasts across a restart"):
        machine.shutdown()
        machine.start()
        machine.wait_for_unit("multi-user.target")
        assert names() == ("dins-laptop", "dins-laptop", pretty), names()
        assert machine.succeed("cat /var/lib/din/name/hostname").strip() == "dins-laptop"
        announces("dins-laptop")
  '';
}
