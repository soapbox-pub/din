{ pkgs, modules, din, deckmon, ngit }:

# The screen's compositor while the lock screen has the display: the
# Assistant's web pages open and close without using up its files, a program
# that restarts there runs, and unlocking lights the screen again with a
# working keyboard. `nix build ./os#checks.x86_64-linux.locked-restart`; the
# result has a screenshot from after unlocking. The pages here are drawn
# without a GPU, so they show the compositor's files in general, not the ones
# Mesa keeps for GPU buffers on Intel's xe driver: that needs the hardware.
let
  # Stands in for Din: a full-screen window, and pages rendered offscreen as
  # electron/agent-web.mts opens them, while /tmp/open-pages exists.
  app = pkgs.writeTextDir "main.js" ''
    const { app, BrowserWindow } = require('electron');
    const fs = require('node:fs');
    const page = (body) => 'data:text/html,' + encodeURIComponent(body);
    let opened = 0;
    app.on('window-all-closed', () => {});
    app.whenReady().then(async () => {
      const win = new BrowserWindow({ fullscreen: true, frame: false });
      win.webContents.on('before-input-event', (_event, input) => {
        if (input.type === 'keyDown') fs.appendFileSync('/tmp/keys', input.key + '\n');
      });
      await win.loadURL(page('<body style="background:#0a0"><script>let n=0;setInterval(()=>{document.title=n++;document.body.textContent=n},200);var frames_=0;const f=()=>{frames_++;requestAnimationFrame(f)};f()</script>'));
      setInterval(async () => {
        const frames = await win.webContents.executeJavaScript('frames_');
        fs.writeFileSync('/tmp/frames.new', String(frames));
        fs.renameSync('/tmp/frames.new', '/tmp/frames');
      }, 200);
      fs.writeFileSync('/tmp/up', String(process.pid));
      for (;;) {
        await new Promise((done) => setTimeout(done, 100));
        if (!fs.existsSync('/tmp/open-pages')) continue;
        const child = new BrowserWindow({ show: false, width: 1280, height: 800, webPreferences: { offscreen: true, sandbox: true } });
        await child.loadURL(page('<h1>A page</h1>')).catch(() => {});
        child.destroy();
        fs.writeFileSync('/tmp/opened', String(++opened));
      }
    });
  '';
  # Notes the open files limit it's given, which Chromium raises for itself.
  launch = pkgs.writeShellScript "launch" ''
    ulimit -Sn > /tmp/child-limit
    exec "$@"
  '';
in
pkgs.testers.runNixOSTest {
  name = "dinos-locked-restart";
  node.specialArgs = { inherit din deckmon ngit; };
  nodes.machine = {
    imports = modules;
    systemd.services.din-shell.enable = pkgs.lib.mkForce false;
    fonts.packages = [ pkgs.inter ];
    virtualisation.memorySize = 4096;
    virtualisation.cores = 4;
    virtualisation.resolution = { x = 1280; y = 800; };
  };

  testScript = { nodes, ... }: ''
    closure = "${pkgs.closureInfo { rootPaths = [ (dirOf (dirOf nodes.machine.systemd.services.din-shell.serviceConfig.ExecStart)) ]; }}"

    machine.wait_for_unit("multi-user.target")
    machine.wait_until_succeeds("test -e /dev/dri/card0")
    machine.succeed("udevadm settle")
    machine.succeed("${pkgs.python3}/bin/python3 -c 'import fcntl, os; fcntl.ioctl(os.open(\"/dev/tty1\", os.O_RDWR), 0x4B3A, 0)'")
    machine.succeed("echo 'din:hunter22' | chpasswd")

    def store_path(pattern):
        # From the launcher Din itself is started by.
        return machine.succeed(
            f"grep -E -- '{pattern}' {closure}/store-paths | head -1"
        ).strip()

    compositor = store_path("-din-compositor-[0-9.]+$") + "/bin/din-compositor"
    electron = store_path("-electron-hardened-") + "/bin/electron"

    def start(unit):
        machine.succeed("rm -f /tmp/up")
        machine.succeed(
            f"systemd-run --unit={unit} --uid=din -p PAMName=din-shell -p TTYPath=/dev/tty1"
            " -p StandardInput=tty-fail -p StandardOutput=journal -p StandardError=journal"
            f" {compositor} session -- ${launch} {electron} --ozone-platform=wayland --disable-gpu"
            " --enable-unsafe-swiftshader ${app}/main.js"
        )

    def pid():
        return machine.succeed("pgrep -f 'din-compositor session' | head -1").strip()

    def said():
        return machine.succeed(f"journalctl -b _PID={pid()} --no-pager -o cat | tail -30")

    def files():
        return int(machine.succeed(f"ls /proc/{pid()}/fd | wc -l"))

    def opened():
        return int(machine.succeed("cat /tmp/opened 2>/dev/null || echo 0"))

    def frames():
        """How many frames Din's window draws in five seconds."""
        before = int(machine.succeed("cat /tmp/frames"))
        machine.sleep(5)
        return int(machine.succeed("cat /tmp/frames")) - before

    def open_pages(count):
        until = opened() + count
        machine.succeed("touch /tmp/open-pages")
        machine.wait_until_succeeds(f"[ $(cat /tmp/opened) -ge {until} ]", timeout=300)
        machine.succeed("rm /tmp/open-pages")
        machine.sleep(3)

    def unlock():
        machine.send_chars("hunter22\n")
        machine.wait_until_fails("systemctl is-active din-lock")

    with subtest("it runs, with room for every file it needs"):
        start("screen")
        machine.wait_until_succeeds("test -e /tmp/up", timeout=120)
        print(said())
        open_pages(10)
        before = files()
        open_pages(40)
        print(f"unlocked: {before} files, then {files()} after 40 pages")
        print(machine.succeed(f"grep 'open files' /proc/{pid()}/limits"))

    with subtest("what it starts has the usual limit"):
        given = machine.succeed("cat /tmp/child-limit").strip()
        assert given == "1024", given

    with subtest("pages opened behind the lock screen don't use up its files"):
        machine.succeed("systemctl start din-lock")
        machine.sleep(3)
        before = files()
        open_pages(60)
        after = files()
        print(f"locked: {before} files, then {after} after 60 pages")
        print(machine.succeed(f"ls -l /proc/{pid()}/fd | sed 's/.*-> //; s/[0-9]\\+/N/g' | sort | uniq -c | sort -rn | head"))
        limit = machine.succeed(f"awk '/open files/ {{print $4}}' /proc/{pid()}/limits").strip()
        assert int(limit) > 1024, limit
        assert after - before < 20, f"{before} files, then {after}"

    with subtest("one that starts behind the lock screen runs"):
        machine.succeed(f"kill -9 {pid()}")
        machine.wait_until_fails("pgrep -x electron", timeout=60)
        start("again")
        machine.wait_until_succeeds("test -e /tmp/up", timeout=120)
        print(said())
        open_pages(5)
        locked = frames()
        print(f"locked: {locked} frames in 5 s")
        assert 0 < locked <= 15, locked

    with subtest("and lights the screen once unlocked"):
        unlock()
        machine.wait_until_succeeds(f"journalctl -b _PID={pid()} -o cat | grep 'is on'", timeout=30)
        machine.sleep(3)
        print(said())
        machine.screenshot("unlocked")
        unlocked = frames()
        print(f"unlocked: {unlocked} frames in 5 s")
        assert unlocked > 2 * locked, f"{locked} locked, {unlocked} unlocked"
        machine.send_chars("k")
        machine.wait_until_succeeds("grep -x k /tmp/keys", timeout=20)
  '';
}
