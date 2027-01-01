{ pkgs, modules, din, deckmon, ngit }:

let
  # Din's end of din-askpass (electron/askpass.mts): answers each connection
  # with the next reply named, and writes down the command sudo was running
  # and the conversation it came from.
  askpassStub = pkgs.writeText "askpass-stub.py" ''
    import json, socket, sys
    server = socket.socket(socket.AF_UNIX)
    server.bind(sys.argv[1])
    server.listen()
    for answer in sys.argv[2:]:
        conn, _ = server.accept()
        request = json.loads(conn.makefile().readline())
        with open(f"/proc/{request['pid']}/cmdline") as cmdline, open(sys.argv[1] + ".asked", "a") as asked:
            asked.write(f"{request['session']} {cmdline.read().replace(chr(0), ' ').strip()}\n")
        conn.sendall((json.dumps({"password": answer} if answer != "-" else {}) + "\n").encode())
        conn.close()
  '';

  # Din's main process answering approvals (electron/askpass.mts): answers
  # each request with the next answer named, and writes down what it was
  # asked.
  approveStub = pkgs.writeText "approve-stub.py" ''
    import json, os, socket, sys
    if os.path.exists(sys.argv[1]):
        os.remove(sys.argv[1])
    server = socket.socket(socket.AF_UNIX)
    server.bind(sys.argv[1])
    server.listen()
    for answer in sys.argv[2:]:
        conn, _ = server.accept()
        request = json.loads(conn.makefile().readline())
        with open(sys.argv[1] + ".asked", "a") as asked:
            asked.write(f"{request.get('approve')} {request['session']} {request.get('tty')}\n")
        conn.sendall((json.dumps({"answer": answer}) + "\n").encode())
        conn.close()
  '';
  # din-shell's compositor, which starts Din's main process as its one child.
  compositorStub = pkgs.writeText "compositor-stub.py" ''
    import subprocess, sys
    subprocess.run(sys.argv[1:])
  '';

  # An Assistant's server, for "Allow for this conversation": run by a bash
  # called opencode, it runs sudo as the agent would, each step waiting on
  # the test, and writes down how each sudo went.
  agentScript = pkgs.writeShellScript "agent" ''
    export PATH=/run/wrappers/bin:/run/current-system/sw/bin
    wait_for() { while [ ! -e "$1" ]; do sleep 0.1; done; }
    run() { OPENCODE_SESSION_ID=$1 setsid -w sudo -k true </dev/null >/dev/null 2>&1; echo $? > /tmp/oc/$2; }
    OPENCODE_SESSION_ID=ses_test2 SUDO_ASKPASS=${slowPass} DISPLAY=:x setsid -w sudo -k true </dev/null >/dev/null 2>&1
    echo $? > /tmp/oc/asked
    run ses_test2 again
    run ses_other other
    wait_for /tmp/oc/revoked
    run ses_test2 after
  '';
  # Answers once the test has granted the conversation, saying which sudo asked.
  slowPass = pkgs.writeShellScript "slow-pass" ''
    export PATH=/run/current-system/sw/bin
    echo $PPID > /tmp/oc/sudo.pid
    while [ ! -e /tmp/oc/granted ]; do sleep 0.1; done
    echo hunter22
  '';
in

# The computer's accounts and password: nostrd holds the Nostr keys as its
# own user, Din's user reaches it through the link in its home, sudo asks
# exactly when `din` has a password - Din to approve, and only Din, else for
# the password - and the disk passphrase systemd
# leaves in root's keyring unlocks nostrd, the login keyring and GPG keys at
# boot.
# `nix build ./os#checks.x86_64-linux.accounts`
pkgs.testers.runNixOSTest {
  name = "dinos-accounts";
  node.specialArgs = { inherit din deckmon ngit; };
  nodes.machine = {
    imports = modules;
    # Din itself isn't under test, and has no GPU here: din-shell runs a
    # stand-in for its compositor and Din's main process, started by the test
    # with the answers it gives in /tmp/answers.
    systemd.services.din-shell = pkgs.lib.mkForce {
      unitConfig.ConditionPathExists = "/tmp/answers";
      serviceConfig.User = "din";
      script = "exec ${pkgs.python3}/bin/python3 ${compositorStub} ${pkgs.python3}/bin/python3 ${approveStub} /run/user/1000/din-askpass.sock $(cat /tmp/answers)";
    };
    users.users.stranger.isNormalUser = true;
    environment.systemPackages = [ pkgs.keyutils pkgs.cryptsetup pkgs.libsecret ];
    virtualisation.memorySize = 2048;
    environment.etc."test-agent".source = agentScript;
    # In the system, so the VM's garbage collection leaves it be.
    environment.etc."test-askpass-stub".source = askpassStub;
  };

  testScript = ''
    machine.wait_for_unit("nostrd.service")
    machine.wait_for_unit("din-sudo.service")
    machine.wait_for_unit("systemd-tmpfiles-setup.service")

    import shlex

    def as_din(command):
        return machine.succeed("su - din -c " + shlex.quote(command))

    with subtest("din reaches nostrd at the usual NIP-5F path"):
        machine.succeed("test -L /home/din/.local/share/nostr/signer.sock")
        as_din("test -S ~/.local/share/nostr/signer.sock")

    # root is trusted: nobody is asked.
    nostrd = "nostrd call --socket /run/nostrd/signer.sock "

    with subtest("nostrd signs, and not for din with no Din to ask"):
        pubkey = machine.succeed(nostrd + "generate_account").strip().strip('"')
        assert len(pubkey) == 64, pubkey
        sign = "sign_event '{\"kind\":1,\"content\":\"hi\",\"tags\":[],\"created_at\":1700000000}' " + pubkey
        machine.succeed(nostrd + sign + " | grep -q sig")
        machine.fail("su - din -c " + shlex.quote("nostrd call " + sign))

    with subtest("other users are turned away"):
        machine.fail("su - stranger -c 'nostrd call --socket /run/nostrd/signer.sock status'")

    with subtest("din can't read the store"):
        machine.fail("su - din -c 'cat /var/lib/nostrd/store.json'")

    with subtest("nostrd keeps Ankh accounts, which din can't read"):
        machine.succeed(nostrd + "ankh_generate_account | grep -q did:key:")
        machine.succeed(nostrd + "ankh_status | grep -q did:key:")
        machine.fail("su - din -c 'nostrd call ankh_status'")
        machine.succeed("test -s /var/lib/nostrd/ankh.json")
        machine.fail("grep -q ankh-secret: /var/lib/nostrd/ankh.json")
        machine.fail("su - din -c 'cat /var/lib/nostrd/ankh.json'")

    with subtest("without a password, sudo doesn't ask"):
        machine.succeed("test -f /run/din/sudoers.d/no-password")
        as_din("sudo -n true")

    with subtest("with a password, sudo asks, except for Din's helpers"):
        machine.succeed("echo 'din:hunter22' | chpasswd")
        machine.succeed("systemctl restart din-sudo")
        machine.succeed("test ! -e /run/din/sudoers.d/no-password")
        machine.fail("su - din -c 'sudo -n true'")
        helper = machine.succeed("grep -o '/nix/store/[^,]*din-keyboard' /etc/sudoers").strip()
        machine.succeed(f"su - din -c 'sudo -n {helper} 2>&1 | grep -q usage'")

    with subtest("the disk passphrase in root's keyring unlocks nostrd"):
        machine.succeed("printf 'hunter22\\n' | " + nostrd + "--stdin set_password")
        as_din("nostrd call lock")
        as_din("nostrd call status | grep -q '\"locked\": true'")
        machine.succeed("keyctl add user cryptsetup hunter22 @u")
        machine.succeed("systemctl restart nostrd-unlock")
        as_din("nostrd call status | grep -q '\"locked\": false'")
        machine.fail("keyctl search @u user cryptsetup")

    with subtest("a wrong passphrase leaves it locked"):
        as_din("nostrd call lock")
        machine.succeed("keyctl add user cryptsetup wrong @u")
        machine.succeed("systemctl restart nostrd-unlock")
        as_din("nostrd call status | grep -q '\"locked\": true'")

    with subtest("typos at the boot screen don't keep it locked"):
        # systemd caches every passphrase typed, NUL-separated; the last opened the disk.
        machine.succeed("printf 'hunter2\\0hunter22' | keyctl padd user cryptsetup @u")
        machine.succeed("systemctl restart nostrd-unlock")
        as_din("nostrd call status | grep -q '\"locked\": false'")

    session = "export XDG_RUNTIME_DIR=/run/user/1000 DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/1000/bus; "
    lookup = session + "timeout 10 secret-tool lookup test 1"

    def restart_keyring_with(passphrase):
        machine.succeed("pkill -u din -f gnome-keyring-daemon")
        machine.wait_until_fails("pgrep -u din -f gnome-keyring-daemon")
        machine.succeed(f"printf '{passphrase}' | keyctl padd user cryptsetup @u")
        machine.succeed("systemctl restart din-keyring-unlock")
        machine.succeed("keyctl unlink $(keyctl search @u user cryptsetup) @u")

    with subtest("without a password, the keyring has none"):
        machine.wait_until_succeeds("test -f /home/din/.local/share/keyrings/login.keyring", timeout=30)
        as_din(session + "printf s3cret | secret-tool store --label=test test 1")
        assert as_din(lookup) == "s3cret"

    with subtest("the disk passphrase unlocks the keyring"):
        as_din(session + "printf '\\nhunter22\\n' | din-keyring change")
        restart_keyring_with("hunter22")
        assert as_din(lookup) == "s3cret"

    with subtest("a wrong one leaves it locked"):
        restart_keyring_with("wrong")
        machine.fail("su - din -c " + shlex.quote(lookup))
        as_din(session + "printf hunter22 | din-keyring unlock")
        assert as_din(lookup) == "s3cret"

    with subtest("typos at the boot screen don't count, and don't re-key it"):
        # systemd caches every passphrase typed, NUL-separated; the last opened the disk.
        restart_keyring_with("hunter2\\0hunter222\\0hunter22")
        assert as_din(lookup) == "s3cret"
        restart_keyring_with("hunter22")
        assert as_din(lookup) == "s3cret"

    vault_key = session + "timeout 10 secret-tool lookup application din din-secret passwords-new-key file /home/din/.local/share/din/Passwords.kdbx"

    def first_boot_keyring():
        machine.succeed("pkill -u din -f gnome-keyring-daemon")
        machine.wait_until_fails("pgrep -u din -f gnome-keyring-daemon")
        machine.succeed("rm /home/din/.local/share/keyrings/login.keyring")
        machine.succeed("printf hunter22 | keyctl padd user cryptsetup @u")
        # The subtests above restarted it often enough for systemd's limit.
        machine.succeed("systemctl reset-failed din-keyring-unlock")
        machine.succeed("systemctl restart din-keyring-unlock")
        machine.succeed("keyctl unlink $(keyctl search @u user cryptsetup) @u")

    with subtest("the keyring the first boot makes leaves Passwords its vault's key"):
        first_boot_keyring()
        import base64, json
        key = json.loads(as_din(vault_key))
        assert len(base64.b64decode(key["salt"])) == 32, key
        assert len(base64.b64decode(key["key"])) == 32, key

    with subtest("not when there's a vault already"):
        as_din("mkdir -p ~/.local/share/din && touch ~/.local/share/din/Passwords.kdbx")
        first_boot_keyring()
        machine.fail("su - din -c " + shlex.quote(vault_key))
        as_din("rm ~/.local/share/din/Passwords.kdbx")

    def gpg_sign(key, passphrase=None):
        mode = f"--pinentry-mode loopback --passphrase {passphrase}" if passphrase else "--pinentry-mode error"
        return session + f"gpg --batch --no-autostart {mode} --local-user {key} --sign --output /dev/null --yes /dev/null"

    with subtest("the disk passphrase unlocks GPG keys that have it, and no others"):
        as_din(session + "gpg --batch --pinentry-mode loopback --passphrase hunter22 --quick-gen-key mine@test ed25519 sign never")
        as_din(session + "gpg --batch --pinentry-mode loopback --passphrase other123 --quick-gen-key other@test ed25519 sign never")
        machine.succeed("printf 'hunter2\\0hunter22' | keyctl padd user cryptsetup @u")
        machine.succeed("systemctl restart din-gpg-unlock")
        machine.succeed("keyctl unlink $(keyctl search @u user cryptsetup) @u")
        as_din(gpg_sign("mine@test"))
        machine.fail("su - din -c " + shlex.quote(gpg_sign("other@test")))
        # Long past gpg-agent's default max-cache-ttl, two hours, it's unlocked
        # still.
        machine.succeed("date -s '+10 years'")
        as_din(gpg_sign("mine@test"))

    password = machine.succeed("grep -o '/nix/store/[^ ,]*-din-password/bin/din-password' /etc/sudoers | head -1").strip()
    script = machine.succeed(f"grep -o '/nix/store/[^ ]*din-password.py' {password}").strip()

    with subtest("sudo stops asking given the password, and asks again"):
        assert as_din(f"sudo -n {password} sudo status").strip() == "approve"
        machine.fail(f"su - din -c \"printf 'nope\\n' | sudo -n {password} sudo skip\"")
        machine.fail("su - din -c 'sudo -n true'")
        as_din(f"printf 'hunter22\\n' | sudo -n {password} sudo skip")
        assert as_din(f"sudo -n {password} sudo status").strip() == "skip"
        as_din("sudo -n true")
        as_din(f"sudo -n {password} sudo password")
        assert as_din(f"sudo -n {password} sudo status").strip() == "password"
        machine.fail("su - din -c 'sudo -n true'")

    with subtest("asking to approve instead of for the password takes the password"):
        machine.fail(f"su - din -c \"printf 'nope\\n' | sudo -n {password} sudo approve\"")
        assert as_din(f"sudo -n {password} sudo status").strip() == "password"
        as_din(f"printf 'hunter22\\n' | sudo -n {password} sudo approve")
        assert as_din(f"sudo -n {password} sudo status").strip() == "approve"
        as_din(f"printf 'hunter22\\n' | sudo -n {password} sudo skip")
        as_din(f"sudo -n {password} sudo approve </dev/null")
        assert as_din(f"sudo -n {password} sudo status").strip() == "approve"

    sock = "/run/user/1000/din-askpass.sock"
    run_sudo = "OPENCODE_SESSION_ID=ses_test9 setsid -w sudo -k true </dev/null"

    with subtest("Din approves sudo with a click"):
        machine.succeed("echo allow deny > /tmp/answers", "systemctl start din-shell")
        machine.wait_until_succeeds(f"test -S {sock}")
        as_din(run_sudo)
        machine.fail("su - din -c " + shlex.quote(run_sudo))
        assert machine.succeed(f"cat {sock}.asked").split("\n")[:2] == ["True ses_test9 False"] * 2
        machine.wait_until_fails("systemctl is-active din-shell")

    with subtest("nothing else can approve it"):
        machine.succeed(f"rm -f {sock}.asked")
        machine.succeed(f"su - din -c '${pkgs.python3}/bin/python3 ${approveStub} {sock} allow >/dev/null 2>&1 &'")
        machine.wait_until_succeeds(f"test -S {sock}")
        machine.fail("su - din -c " + shlex.quote(run_sudo))
        # Asked for the password at most, by the askpass helper, never to approve.
        machine.fail(f"grep -s True {sock}.asked")
        machine.succeed(f"pkill -u din -f approve-stub || true; rm -f {sock}")

    with subtest("asking for the password, sudo doesn't ask Din"):
        as_din(f"sudo -n {password} sudo password")
        machine.succeed("echo allow > /tmp/answers", "systemctl start din-shell")
        machine.wait_until_succeeds(f"test -S {sock}")
        machine.fail("su - din -c " + shlex.quote(run_sudo))
        machine.fail(f"grep -s True {sock}.asked")
        machine.succeed("systemctl stop din-shell")
        machine.succeed(f"rm -f {sock}")
        as_din(f"printf 'hunter22\\n' | sudo -n {password} sudo approve")

    with subtest("without a terminal, sudo asks Din"):
        as_din("mkdir -m 700 /tmp/rt")
        machine.succeed("su - din -c '${pkgs.python3}/bin/python3 ${askpassStub} /tmp/rt/din-askpass.sock hunter22 - >/dev/null 2>&1 &'")
        machine.wait_until_succeeds("test -S /tmp/rt/din-askpass.sock")
        no_tty = "XDG_RUNTIME_DIR=/tmp/rt DISPLAY=:din-none OPENCODE_SESSION_ID=ses_test1 setsid -w sudo -k true </dev/null"
        as_din(no_tty)
        machine.fail("su - din -c " + shlex.quote(no_tty))
        asked_session, command = machine.succeed("cat /tmp/rt/din-askpass.sock.asked").split("\n")[0].split(" ", 1)
        assert asked_session == "ses_test1", asked_session
        assert command.split(" ", 1)[0].endswith("sudo") and command.endswith(" -k true"), command

    with subtest("a conversation allowed once isn't asked again, and only it"):
        as_din("mkdir -m 700 /tmp/oc && cp ${pkgs.bash}/bin/bash /tmp/oc/opencode")
        machine.succeed("systemd-run --uid=din --unit=agent /tmp/oc/opencode /etc/test-agent")
        machine.wait_until_succeeds("test -s /tmp/oc/sudo.pid")
        sudo_pid = machine.succeed("cat /tmp/oc/sudo.pid").strip()
        machine.fail(f"su - din -c \"printf 'nope\\n{sudo_pid}\\n' | sudo -n {password} sudo grant\"")
        as_din(f"printf 'hunter22\\n{sudo_pid}\\n' | sudo -n {password} sudo grant")
        as_din("touch /tmp/oc/granted")
        machine.wait_until_succeeds("test -s /tmp/oc/other")
        assert machine.succeed("cat /tmp/oc/asked").strip() == "0"
        assert machine.succeed("cat /tmp/oc/again").strip() == "0"
        assert machine.succeed("cat /tmp/oc/other").strip() != "0"
        # Outside its server, the conversation's id is no good.
        machine.fail("su - din -c 'OPENCODE_SESSION_ID=ses_test2 setsid -w sudo -k true </dev/null'")
        as_din(f"printf 'ses_test2\\n' | sudo -n {password} sudo revoke")
        as_din("touch /tmp/oc/revoked")
        machine.wait_until_succeeds("test -s /tmp/oc/after")
        assert machine.succeed("cat /tmp/oc/after").strip() != "0"

    with subtest("changing the password needs the old one"):
        machine.fail(f"su - din -c \"printf 'nope\\nbattery-staple\\n' | sudo -n {password} change\"")
        machine.fail(f"su - din -c \"printf 'hunter22\\nshort\\n' | sudo -n {password} change\"")

    with subtest("it changes sudo's, nostrd's, the keyring's and the GPG key's together"):
        as_din(f"printf 'hunter22\\nbattery-staple\\n' | sudo -n {password} change")
        as_din("echo battery-staple | sudo -S -k true")
        machine.fail("su - din -c 'echo hunter22 | sudo -S -k true'")
        as_din("printf 'battery-staple\\n' | nostrd call --stdin verify_password | grep -q true")
        as_din(session + "printf battery-staple | din-keyring unlock")
        machine.fail("su - din -c " + shlex.quote(session + "printf hunter22 | din-keyring unlock"))
        as_din(gpg_sign("mine@test"))
        as_din(session + "gpgconf --reload gpg-agent")
        machine.fail("su - din -c " + shlex.quote(gpg_sign("mine@test", "hunter22")))
        as_din(gpg_sign("mine@test", "battery-staple"))
        as_din(gpg_sign("other@test", "other123"))

    with subtest("and the disk's"):
        machine.succeed(
            "truncate -s 64M /tmp/disk",
            "printf hunter22 | cryptsetup luksFormat --batch-mode --pbkdf pbkdf2 --pbkdf-force-iterations 1000 /tmp/disk -",
            f"${pkgs.python3}/bin/python3 -c \"import importlib.util as u; s = u.spec_from_file_location('p', '{script}'); m = u.module_from_spec(s); s.loader.exec_module(m); m.change_disk('/tmp/disk', 'hunter22', 'battery-staple')\"",
            "printf battery-staple | cryptsetup open --test-passphrase --key-file=- /tmp/disk",
        )
        machine.fail("printf hunter22 | cryptsetup open --test-passphrase --key-file=- /tmp/disk")

    with subtest("the store survives a restart, locked"):
        machine.succeed("systemctl restart nostrd")
        machine.wait_until_succeeds("su - din -c 'nostrd call status' | grep -q '\"locked\": true'")
        machine.succeed(nostrd + f"get_public_key | grep -q {pubkey}")
  '';
}
