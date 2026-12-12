# The `din` command

> **Status: in place.** On DinOS `din` is on every shell's PATH; elsewhere,
> run `node electron/din-cli.mts` against a running Din.

`din` does from a shell what a user does on Din's desktop: change its
settings, join a Wi-Fi network, set the volume, open apps and files, move
windows, add widgets, update DinOS. It's how the Assistant, or a script,
does for the user what they'd otherwise click through.

```sh
din help                          # the areas
din wifi                          # an area's commands
din help wifi connect             # a command's arguments
din settings list                 # every preference, with its value
din settings set windows.tiling on
din shortcuts bind apps-menu Super+D
din sound volume 40
din wifi connect "Home" --password hunter2
din windows list --json           # structured output, for scripts
din open ~/notes.txt https://example.com nostr:npub1… blossom:<sha256>.pdf
```

Every command is `din <area> <command> [arguments]`; an area with one
command of its own runs it bare (`din open …`, `din lock`). Arguments are
positional or `--name value`; a switch takes `on` or `off` (also
`true`/`false`, `yes`/`no`), and a flag `--name` or `--no-name`. Relative
paths are the shell's.

Output is text for people, and with `--json` the answer's data as JSON.
Exit codes: 0 done, 1 failed, 2 used wrongly (an unknown area or command,
a missing or bad argument).

## Areas

`din help` lists them, with what each does:

| Area | What it covers |
| --- | --- |
| `settings` | Din's own preferences by key (`appearance.theme`, `dock.size`, `windows.tiling`, `datetime.clock-format`, `notifications.do-not-disturb`…), like `gsettings` |
| `cursors`, `icons`, `skins` | Cursor themes, icon themes and Media Player skins: list, use (a skin opens the Media Player wearing it), publish to Nostr (asks on screen first), find in the App Store (`store`), install one by its address, remove one Din installed |
| `apps` | List, open, install (websites, nsites), remove; the App Store's Linux apps, NIP-82 apps on Nostr with a Flatpak or an AppImage for this computer: list (`linux`), install or update one (`install-linux`, asks on screen first; `--as appimage` or `--as flatpak` picks the way, as the App Store's Get as … does), remove one (`remove-linux`); `apps run` runs your own and `apps add-folder` puts its folder in the launcher (below) |
| `windows`, `workspace` | List, focus, close, minimize, maximize, tile, move, resize, and send windows to a workspace. `windows scratchpad <window>` moves a window to the shared scratchpad. While windows tile, `windows float`, `pseudo`, `zoom`, `split` and `grow <window> <dx> <dy>` do what Super+T, P, Alt+F, J and −/= do; `windows fullscreen` (`--tiled`: inside its tile) is Super+F (Super+Ctrl+F); `windows pin` keeps one on every workspace and `windows pop` pops it out (Super+O). `workspace send <direction>` moves the workspace on screen to the monitor beside it, and `workspace monitor` focuses the next monitor (Ctrl+Alt+Tab). `workspace scratchpad` shows or hides it over the current workspace. `windows reopen` reopens windows a failed start left closed. |
| `shortcuts` | List, bind, clear, or reset Super shortcuts for tiling, windows, workspaces, and App Search |
| `widgets` | List, add Din's own, remove, resize; `widgets add-folder` adds your own (below) |
| `desktop-icons` | What's in ~/Desktop: list, open, add a shortcut to an app or copy files in, new folder, rename, move to the Trash, arrange ([desktop-icons.md](desktop-icons.md)) |
| `notifications` | List, send, click, dismiss, clear; hide or show an app's Dock badge |
| `browser` | The Web Browser: its bookmarks, as the star, the bookmarks bar and `about:bookmarks` have them (list, add, make folders, edit, move, remove, import and export `bookmarks.html` files, show the bar under every page), the Nostr comments on a page, as its comments pane has them (`comments`), and commenting on one, which opens the page with the comment in the pane's composer for you to post (`comment`), the tabs making sound and muting or unmuting one, as the speaker on a tab does (`audio`, `mute`), its site data: delete one site's cookies and storage, as its site info does, and site limits: list the sites the user limited with their time today, and pause, allow some minutes a day on, block, or lift the limit on a site (`site-limits`, `site-limit`) |
| `web` | The Assistant's own browser ([below](#the-assistants-browser-din-web)): web pages opened out of sight and worked in as a person would (`open`, `snapshot`, `text`, `screenshot`, `click`, `type`, `select`, `press`, `scroll`, `wait`, `goto`, `back`, `forward`, `reload`, `downloads`, `close`), each in a profile (`--profile you`, the Web Browser's session; `private`, the default; `tor`; or a lasting one of its own, `profiles`, `remove-profile` asks on screen first); `show` shows one live in a window, and `hand-off` gives it to the user for what's theirs to do (`--wait` until they hand it back) |
| `extensions` | The Web Browser's extensions: list, load one from a folder (asks on screen first), install one from a `.crx` file (shows what it can do and asks first), reload, publish to Nostr (asks on screen first), find on `about:extensions` (`store`), install one by its address (shows what it can do and asks first, as Get does), remove |
| `open`, `screenshot`, `lock` | Open files, folders and links as the desktop does; save or record the screen; lock it |
| `files` | List GnuPG signing keys (`din files signing-keys`), sign a file (`din files sign report.pdf --key FINGERPRINT`, asks on screen first), or verify a detached signature (`din files verify report.pdf report.pdf.sig`). Verification exits successfully only for a valid signature from a trusted key. |
| `share` | Share files, text or a link as the Web Browser's Share and Files' Share… do: show the share sheet and say where it went, or share straight to an app with `--to` (`din share report.pdf --to mail`), or a page's video as the file (`din share --url https://youtu.be/… --as video --to armada`); `share targets` lists the apps that take it ([din/sharing.md](din/sharing.md)) |
| `wifi`, `bluetooth`, `vpn`, `tor` | Networks and devices, as Settings and the menu bar's menus do; `tor setup` gets a Tor of Din's own where the system has none (asks on screen first) |
| `firewall` | The ports other devices may connect to, as Settings → Firewall (DinOS, or firewalld elsewhere): the firewall's status and the ports let in, letting one or a range in (asks on screen first), shutting it again, with firewalld letting in Din's own features' ports (`din firewall features`, asks first), and on DinOS turning Remote Login, the SSH server (keys only), on and off (`din firewall remote-login on|off`, asks before turning it on) |
| `phone` | Phones in Settings → Phone and their texts, as Messages has them: list phones and conversations, read one, send a text, mark read, connect or disconnect a phone, whether it can send files here, add one paired in Bluetooth or forget one |
| `mail` | Mail's accounts, their mailboxes and messages as Mail lists and opens them (`din mail messages`, newest first: a mailbox's, the unread or flagged ones, an inbox tab's, or what a search finds; `din mail read <number>`, which leaves it unread), saving a message's attachments as files as Mail's Save Attachment does (`din mail save-attachments <number> [names or numbers…] [--to <folder>]`, to ~/Downloads by default, a taken name getting a number), sending a message and replying to one as Mail's compose window does, with the account's signature, attachments and a quote of what's answered (`din mail send --to … --subject … --text …`, `din mail reply <number> --text …`, `--all` for everyone; both send at once, since whoever runs them was asked to, or with `--compose` open the message filled in in Mail's compose window for the user to finish and send), marking a mailbox (the inbox by default) all read (asks on screen first), whether senders' pictures are looked up, each account's labels (Gmail's own, or IMAP keywords elsewhere): list, make, rename or recolor, and delete them (asks on screen first), which inbox tabs are shown and whether only Primary's new mail notifies, the senders moved to a tab and moving one, and the mailing lists in their inboxes as Mail's Subscriptions shows them: list them (most mail first, how each is left, whether its sender checks out, ones still mailing after unsubscribing), unsubscribe from some (asks on screen first), optionally moving their mail to the Trash |
| `calendar` | Calendar's calendars, kept on this computer as .ics files, and the public Nostr calendar (NIP-52): what's coming up, adding an event (to Nostr only with `--calendar nostr`, which asks on screen first, optionally inviting people), answering an invitation, deleting an event (asks on screen first), making, renaming, recolouring and deleting calendars, showing and hiding the Nostr calendar, and opening Calendar on a day |
| `contacts` | The address book Contacts keeps on this computer: list (or search) people, show someone's card, add and edit them, delete one (asks on screen first), groups (list, put someone in or out, rename, delete), import a .vcf file (merging people already there), export everyone, a group or one person to one, and open Contacts on someone |
| `wallet` | The signed-in account's onchain bitcoin, at its Nostr key's Taproot address, as the Wallet app has it: the address, the balance, the transactions, and opening Wallet's Send filled in (`din wallet send npub1… 25000sats`), where Din's prompt shows where the money goes and asks before signing, or its Receive, and where `bitcoin:` links open (`din wallet links`, `din wallet link-default ditto`) |
| `links` | Where `bitcoin:`, `monero:` and other schemes' links open: the apps that say they open each (`din links list`), and the one each opens in without asking, as Open With's Always and Settings → Nostr & Storage → Other links have it (`din links default monero ditto`; no app to ask again) |
| `sound`, `display`, `brightness`, `keyboard`, `printers`, `power`, `datetime` | Settings' Devices and System sections |
| `grammar` | Checking grammar as you type in every text field, as Settings → Keyboard has it: on or off, style suggestions, the English to check against, the rules (list them, turn one off as a right-click's Turn Off This Rule does, or back on), forgetting the issues ignored, and checking some text (`grammar check`) |
| `disks` | Home disk space and the devices in Files: `list`, `mount`, `unlock` with a passphrase, and `eject`. For fixed disks, `eject` unmounts only the selected volume |
| `network` | How fast the computer is receiving and sending, as System Monitor's Network graph shows it, and every program's open connections to other computers with the bytes each has carried, as its Network view's Connections list has them |
| `drive` | Din Drive, the encrypted drive at ~/Drive, as Settings → Drive shows it: whether it's set up and in sync, setting it up (finding the account's drive or creating one), and its trash: list, restore, and empty it (asking on screen first) |
| `studio` | Studio: its projects in ~/Videos/Studio (list, show, start, rename) and their takes and clips (list, arrange: in or left out, order, the part to use, a note; bring files in as clips), recording into one (start, stop, mark a highlight or a retake), transcribing a take again, and going live (asks on screen first) or ending the stream |
| `camera` | Camera: the photos and videos in ~/Pictures/Camera (list), its effects (list), and taking a photo or four as one picture, or recording a video (start, stop), with an effect and with or without the countdown, printing where it was saved |
| `vms` | Virtual machines: list them, install Windows, macOS, Ubuntu or Fedora on a new one (downloaded and set up by itself, as the Virtual Machines app's gallery does), start and stop them, change their memory, processors and graphics, forward ports to them, take, restore and delete snapshots, move one to the Trash (restoring, deleting and removing ask on screen first); and see and drive one as a person at its window would (`shot`, `key`, `type`, `click`, `move`, `drag`, `scroll`), or over SSH with Din's key for it (`ssh`; below) |
| `screen` | The Assistant's own screen, out of the user's sight and hearing, for the programs it tests: `run` puts a program there (`--hidden`) or on the user's screen (`--visible`), one or the other always said; and it's seen and driven as a person would (`shot`, `windows`, `key`, `type`, `click`, `move`, `drag`, `scroll`, `focus`, `close`), resized (`size`), its silent sound recorded (`record-audio`) and turned off (`stop`) (below) |
| `servers` | Servers: apps that keep running on this computer, run by rootless Podman under the user's systemd, starting with the computer and reachable from this computer only: compose files published on Nostr (NIP-82 apps with a compose file asset), Umbrel apps from app stores, or a compose file of your own. Search the apps on Nostr (by Din's publishers, you and who you follow; an `npub1…` for all of a publisher's) and in the stores (`search`, `app`), install one (`install naddr1…`, `install immich`, `--copy` for another copy), run a compose file of your own where it is (`add ~/Projects/my-relay/compose.yaml`; the file, not its folder), publish one on Nostr as a server app (`publish ~/Projects/my-relay/compose.yaml --version 1.0.0`, asks on screen first), list and show them (their address, sign-in, settings, where they came from and updates waiting), set a compose file's settings (`setting hello GREETING Hi --start`), update one (its publisher's newer release or the store's new version, `--replace-changes` over local edits; or its images pulled again), detach one from its store or publisher, start, stop and restart them, their logs and what they use, rename one or start it with the computer or not (`set`), approve what one asks for beyond its own folder (asks on screen first), open its page, remove one (asks on screen first), and the app stores themselves (`stores`, `add-store` an https:// or nostr:// address, `remove-store`, `refresh`) |
| `games` | Games in `~/roms`: the systems and games, play one full screen (where it was left, or from the start), quit it, favorites, start one over |
| `torrents` | Torrents: the transfers (`din torrents list`, `show`), adding a magnet link or .torrent file (`add … --to ~/Videos`), pausing, resuming, checking, moving and removing them (`remove … --trash` asks on screen first), Turtle speed, and its settings (`din torrents set download-limit 500`) |
| `flasher` | USB Flasher: the USB drives and memory cards plugged in, and erasing one and writing a disk image (an ISO or .img, compressed or not) or DinOS to it (`din flasher write dinos /dev/sdb`, asks on screen first), checked and ejected; stopping it |
| `speak` | Din's voice (the Speech optional feature), the one the assistant reads its replies in: say text aloud, waiting its turn behind whatever's being said (`din speak "Build finished"`, `--voice`, `--markdown` to read it as the Assistant reads replies), stop speaking, and list the voices |
| `assistant` | OpenCode, the agent behind the Assistant, as Settings → Assistant: its status, checking for and installing a newer release (restarting its server, which stops what the agent is doing), restarting it, Claude for it (`claude`, `connect-claude`: installing Claude Code, signing it in and connecting it; `claude-usage`: how much of the Claude plan's session and weekly limits is used), Shakespeare AI for it (`connect-shakespeare`: making a key for the signed-in account, asking on screen first, and connecting it), models on this computer through Ollama (`models`: the downloaded ones, the best one for this computer's GPU and memory, and the others; `download-model <name>`; `stop-model-download <name>`; `remove-model <name>`, asking on screen first), and its skills (`skills` lists them by folder with which are off; `add-skill-folder <folder>` and `remove-skill-folder <folder>` (asks on screen first) change where OpenCode looks for them; `enable-skill` and `disable-skill <id…>` turn them on and off), the terminal under a conversation (`terminal`, for the conversation that runs it or `--session`; `--hide`), and a project's page (`project [folder]`, the current folder's if left out, a worktree's being its repository's: shows it, as its heading in the conversation list and its name under a new tab's composer do, and prints OpenCode's statistics for it over `--days 30`, `90` or `all`: conversations, messages, steps, tokens, cost, days active and models; `--no-open` only prints them) |
| `nostr` | Who's signed in, the relay and Blossom server lists (published, as Settings does), and posting a highlight as the Web Browser's and the Assistant's "Highlight on Nostr" do (`din nostr highlight "…" --url https://… \| --source "Claude Opus 5.5"`: the composer shows it, and posts it only when you press Post) |
| `nsite` | Static websites on Nostr (nsites, NIP-5A): publish a folder as the account's root site or a named one (`din nsite publish dist --name docs`): every file in it, whatever its name (`_redirects`, `CNAME`), except dotfiles, `node_modules` and what a `.nsiteignore` leaves out, to the account's Blossom servers (only what each one lacks, with one signature for every 20 files), then the manifest with its aggregate hash, signed only once every file is on some server; `--title`, `--description`, `--source`, `--app` and `--tag` for its tags, `--fallback /index.html` for a single-page app, `--server` and `--relay` (repeatable) instead of the account's lists, which are never written, `--snapshot` to keep the version, `--dry-run`; nsyte's `.nsite/config.json` is read when there. Publishing a folder to a site the first time asks on screen; publishing it there again doesn't. An unchanged site isn't signed again, only sent to the relays again. Keep a published version at an address of its own (`snapshot`), list an account's sites (`list`), show one's files and tags (`show`), and delete one (`delete`, asks on screen first) |
| `features` | Optional features, as Settings → Optional Features: DinOS's, or on another Linux what Din's features need from the system's packages (installed with its package manager, the password asked in Din): list them, install one or all (saying how the download is getting on), remove one of DinOS's (asks on screen first) |
| `name` | The computer's name, as Settings → About has it: what nearby devices see (Quick Share, Bluetooth login) and the network name made from it (`din name set "Din's Laptop"` makes it `dins-laptop`) |
| `update`, `firmware` | DinOS updates and firmware, as Settings → About |
| `installer` | The Installer, on DinOS running from a USB stick: the disks it could go on, and installing on one (asks on screen first), by default setting it up for someone else (`--mode oem`); encrypting with a passphrase is only done in the Installer |

The system's own settings (the time zone, the keyboard layout) are their
areas' commands rather than `settings` keys, since they act on the system.

To view or change a project's skill preset, pass `--project <folder>` to
`din assistant skills`, `enable-skill`, or `disable-skill`. Din saves the
preset in the project's `.opencode/opencode.jsonc` or its existing
`.opencode/opencode.json`, so it also applies in a Terminal's `opencode`.

### What it asks first

Commands act at once, as the user's own clicks would, except where Din
asks the user anyway or the act can't be taken back: restarting or shutting
down (`din power restart|off`), restarting Din (`din update restart`),
installing firmware, installing DinOS (`din installer install`), deleting a site's data (`din browser clear-site-data`), allowing a site something (`din browser site-permission … allow`), changing or lifting a site's limit (`din browser site-limit`), deleting a folder of bookmarks (`din browser remove-bookmark`), replacing a file with exported bookmarks (`din browser export-bookmarks`), publishing a cursor theme,
icon theme, skin or extension (`din cursors|icons|skins|extensions publish`),
publishing a folder to a site it hasn't published to before, and deleting a site (`din nsite publish|delete`),
loading or installing an extension (`din extensions load|install`), sending a text
(`din phone send`, `din phone react`), marking a mailbox read (`din mail mark-read`), unsubscribing from mailing lists (`din mail unsubscribe`), deleting a mail label (`din mail label-delete`), removing an app's background schedule (`din background remove`), letting a port through the firewall (`din firewall allow`, `din firewall features`), turning on Remote Login (`din firewall remote-login on`), deleting a calendar event or calendar (`din calendar delete|delete-calendar`), publishing an event to the public Nostr calendar (`din calendar add --calendar nostr`), deleting a contact (`din contacts delete`), forgetting a phone with its messages (`din phone forget`) and removing an optional feature (`din features remove`) put the question on
screen and wait for the answer, and fail if the user says no. Sending a
message the user asked for doesn't ask again: `din mail send` and `din mail
reply` send at once, and `--compose` leaves it in Mail's own window instead,
where the user can change it and send it themselves. Giving trust
away, the password, what sudo asks for, and the signer's connected apps
aren't commands; the user changes those in Settings. `din update erase`
only opens Settings → About's Erase dialog, where the user types the
password to erase the computer.

## How it works

The commands live in the desktop, in `src/lib/commands/` (one file per
group of areas, collected in `index.ts`), and run there: each calls what
the desktop's own UI calls (the `src/lib/` bridges, the window manager's
actions, `AppContext`), so the command and the UI can't come apart, and
what a command changes shows on screen at once. Each declares its
arguments (`Param`), from which its help, its argument checking, and
structured arguments for tools all come.

`electron/din-cli.mts` is the client: it sends the command line and the
shell's working folder to `electron/din-launch.mts` over Din's socket
(`$DIN_SOCKET`, else `$XDG_RUNTIME_DIR/din.sock`; on Windows, untested, the
named pipe `\\.\pipe\din-<user>`), and prints the answer. Main hands it to
the desktop (`dinos.commands`, `dinos-command:run`), where `CommandHost`
runs it with the desktop as it is now and answers. One sent before
`CommandHost` listens (it mounts after Din's first frame, and again after a
reload) isn't lost: main holds every command the desktop hasn't taken, and
`CommandHost` asks for them as it starts listening (`dinos-command:pending`).
A command may take as
long as it needs (a confirmation, a firmware install); only the desktop's
taking it is timed, so a signed-out Din says so instead of hanging. A
long one says how it's getting on (`ctx.progress`, sent back as
`progress` lines before the answer): on a terminal the client keeps one
line on stderr up to date with a spinner, and elsewhere prints a line
each time what it's doing changes (`din update local` reports its build
steps this way).
`runStructured` runs a command from a path and an object of arguments
instead of a command line, for tools.

On DinOS the client runs on Din's own Electron as Node
(`ELECTRON_RUN_AS_NODE`), compiled to `din-cli.mjs` with the rest of
`electron/`, so it needs nothing else installed.

**Adding something a user can do adds its command.** A new setting, or a
new Settings section, without one fails `commands.test.ts`: every Settings
section names its area in `SECTION_AREAS` (or why it has none), and every
`AppConfig` field is a `settings` key or in `CONFIG_FIELDS_ELSEWHERE`.

## Driving a virtual machine: `din vms`

`din vms install <system>` sets up Windows, macOS, Ubuntu or Fedora by
itself. For any other system, `din vms create <file.iso>` makes a machine
as Virtual Machines' Other form does (the same defaults, guessed system
and name, from `src/lib/vms.ts`) and starts it from the disc; `disc`,
`eject`, `resize`, `reset` and `set`'s firmware and device flags do the
rest of what its Settings window does.

A running machine can be seen and driven as a person at its window would:
its screen and its keyboard and tablet, through QEMU's monitor (whatever
it runs, from its firmware's menus on).

```sh
din vms shot macOS                 # its screen as a PNG; prints where, and its size
din vms click macOS 640 400        # a point of that screenshot; --button right, --double
din vms type macOS 'hello world'   # its US keyboard: ASCII, \n is return
din vms key macOS cmd+space return # combinations in turn (cmd is a PC's Windows key)
din vms drag macOS 100 100 400 300
din vms scroll macOS 960 600 5     # notches: down positive, up negative
```

Machines Din installs macOS, Ubuntu or Fedora on can also be reached over
SSH: the installer makes a key for the machine, kept in its folder
(`~/VMs/<name>/ssh/`) and known to no one else, puts its public half in the
account's `authorized_keys` and turns the SSH server on (Remote Login, on a
Mac), and each start forwards a free port on 127.0.0.1 to the machine's 22.
`din vms ssh` signs in with it, from a terminal by running `ssh` itself
(the din client, like `din apps run`); elsewhere, or with `--json`, it gives
the command line.

```sh
din vms ssh macOS                        # a shell there
din vms ssh macOS -- xcodebuild -version # a command there (after --)
```

## Running your own app: `din apps run`

```sh
din apps run ./dist                      # a build: a folder with an index.html
din apps run .                           # a project: its dist/
din apps run --url http://localhost:5173 # a dev server, with its HMR
din apps run ./dist notes.txt            # and hand it files, as if dropped on it
din apps run ./dist --origin notes       # at din://notes/, keeping its storage
din apps run ./dist --detach             # leave it open and return
```

This runs a web app in a Din window at `din://<origin>/`, the way Din runs
its built-in apps: in the apps' session, with `window.din` defined before
the page's scripts run, so a plain `index.html` can call
`await din.ready; din.window.setChrome({ frame: 'custom' })` with no build step. It's for
developing apps outside Din's tree.

The window's console prints in the terminal (warnings and errors on
stderr), and the command lasts as long as the window: closing the window
ends it, and Ctrl-C closes the window. `--quiet` keeps the console out.
It runs in the client, streaming, rather than as a desktop command.

### Origins

Without `--origin` an app gets a new `din://tmp-<random>/` each run, whose
storage is cleared when its last window closes. `--origin <name>` gives it
`din://<name>/` and keeps its storage between runs. A name may not be a
built-in app's, nor one another app on the desktop uses, and only one
folder (or server) runs at a name at a time.

### What it may do

The app's manifest is found the way a browser finds it, from the
`<link rel="manifest">` in its `index.html` (a build hashes its name),
else `/manifest.webmanifest`. Din uses its name, icon, colors, window
size and frame, shortcuts, `launch_handler`, and asks for:

- `din.permissions` and `din.folders`: the window asks first, listing
  them, and offers **Open Without**, which runs the app as a plain web
  page. For a named origin the answer is remembered until the folder or
  the request changes.
- Never honored: `dockAs`, `hidden`, file and protocol handlers.

Files are served only from inside the folder named (symlinks out of it
don't count), and a folder holding Din's own profile is refused. A path
with no extension that isn't a file gets the app's `index.html`, for
client-side routers. With `--url`, every path goes to that server's
origin.

### How it works

One connection is one launch: the command sends a JSON line, and main
serves the app's files at its origin (`serveLaunched`, from
`din-apps.mts`'s `din:` handler), reads its manifest and icon, and hands
the launch to the desktop (`dinos.launch.onOpen`; one sent before the
desktop listens is held by main until it asks, `dinos.launch.pending`).
`src/lib/session/services/launch.ts` registers
the app (`src/lib/launchedApps.ts`) and opens its window, whose body is
`LaunchedAppFrame` asking about permissions in front of a `DinAppFrame`.
Main hears back when the window opened, when it closed, and when the app
has no windows left (`release`), which frees the origin and clears an
ephemeral one's storage.

## Your own widgets: `din widgets add-folder`

```sh
din widgets add-folder ./my-widget               # a folder with a napplet's index.html
din widgets add-folder ./my-widget --size large  # starting Large (or small, medium)
```

This puts a folder's widget on the desktop, as **Add Widgets… → From a
Folder** does, in the first free cells. A widget that asks for none of the
permissions the user is asked about (`identity`, `resource`, `storage`)
goes straight on; any other opens its permission screen, and the command
waits for the user to add it or not (Ctrl-C takes the screen back). It
says which, and fails if that folder's widget is already on the desktop:
it reloads by itself whenever a file in the folder changes, so there's no
need to add it again. (`din widgets add <id>` adds one of Din's own.)

Main checks the folder as it does an app's (an `index.html`, not Din's
profile) and hands the desktop `dinos-launch:widget`; `WidgetOffers`
(`src/components/desktop/widgets/`) opens the folder (`dinos.widgets.folder`),
reads its metadata and asks, then answers `asking`, `added` or `failed`.

## Apps from folders: `din+file://`

To keep an app you're working on in the launcher, add its folder in the
App Store instead, with the folder button in its title bar (Add an App
from a Folder…). The folder is served the same way
(inside it only, `index.html` for router paths, never one holding Din's
profile), at `din+file://<hash>/`, where the hash is the sha256 of its
path in base32: the same folder always gets the same origin, and its
storage. Its id on the desktop is `file-<hash>` (no `din://` app may
have one).

The App Store shows the app as its manifest describes it, and what it
asks for; **Add** allows that and opens it. A manifest that later asks for
more is asked about again, as a named origin's is. Whenever a file in the
folder changes (outside `.git` and `node_modules`), its windows load
again with the manifest read afresh, so `vite build --watch` into the
folder, or saving a plain `index.html`, shows up at once.

`din apps add-folder <folder>` does the same from the command line,
calling the same code (`addFileApp` in `src/lib/fileApps.ts`). A project
folder without an `index.html` is taken by its `dist/`, as `din apps run .`
takes it. An app whose manifest asks for permissions or folders is asked
about on screen first, listing them, and isn't added unless the user says
**Add**; one that asks for nothing is added at once, as a website is by
`din apps install`. A folder already in the launcher has its manifest read
again. `--open` opens it once it's there.

The list is this computer's, in the desktop's `localStorage`
(`din:file-apps`, with each manifest as last read). Main serves only
folders the desktop opened since it started (`dinos.apps.folder`,
`electron/din-file-apps.mts`), so the desktop opens each again when it
starts, and a window (`FileAppFrame`) does before it loads. Removing the
app (from the App Store or the Dock) stops serving its folder, and leaves
the files and the origin's storage alone.

## The Assistant's screen: `din screen`

A program the Assistant runs to test (a game it's making, an app it's
building) mustn't pop up in front of what the user is doing, or play
sounds at them. So it has a screen of its own (`electron/agent-screen.mts`):
a headless sway, drawing to no monitor, its own clock pacing what's on it
at 60 Hz with nobody watching and with the lid closed, with an Xwayland for
X11 programs and a PipeWire sink, "Assistant's screen", that plays
nowhere. Windows float there at the size they ask for. Sway runs in a
transient unit of the user's systemd (`din-assistant-screen`) in
`din-agent.slice`, from the Assistant's share of the computer, and lasts
through a restart of Din.

Every graphical program the Assistant starts goes through `din screen run`,
which has to be told where:

```sh
din screen run --hidden godot --path .     # the Assistant's screen: for testing
din screen run --visible godot --path .    # the user's screen and speakers: when they asked
```

Leaving both out is a usage error that says when to use which. The din
client runs the program itself (as it runs ssh for `din vms ssh`), with
this terminal, its output and exit code its own; the desktop gives only the
display and sound variables to set and clear. Its own flags come before the
program: the first word that isn't one starts it (a `--` may say so).
`--visible` gives Din's embedded display, as the Terminal's programs get,
and runs one of the Assistant's programs in `din-agent-visible.slice`,
inside its slice.

A program the Assistant starts any other way has no display
(`electron/assistant.mts`), and one that finds Din's own sockets can't open
a window on them: both compositors refuse a toplevel from a client in
`din-agent.slice` (the embedded one unless it's also in
`din-agent-visible.slice`) with a protocol error whose message, printed by
libwayland on the program's stderr, says to use `din screen run`
(`native/din-compositor/src/agent.rs`). It's a guard against accidents,
not a boundary: the Assistant runs as the user. X11 programs on the
embedded display's Xwayland aren't checked.

The screen is seen and driven as `din vms` drives a machine: its pixels
are the points the pointer commands take.

```sh
din screen shot                     # a PNG of it; prints where, and its size
din screen shot --window godot      # one window (by id or name)
din screen windows                  # id, app, title, size and place
din screen click 960 540            # --button right, --double
din screen key ctrl+s return f5     # combinations in turn, in the focused window
din screen type 'hello'             # any text; \n is return
din screen drag 100 100 400 300
din screen scroll 960 540 3         # notches: down positive, up negative
din screen focus godot              # to the front, for keys
din screen size 1280x720            # kept for the next time
din screen record-audio --seconds 5 # what played, as a WAV
din screen stop
```

Keys and text go through the virtual keyboard protocol
(`electron/virtual-keyboard.py`) with an ordinary US keymap and its usual
keycodes: wtype's keymap of its own each run, holding only the keys it
needs, reads as Escape, 1, 2… to an X11 program, which keeps the keymap it
started with. Text that isn't ASCII still goes through wtype, which Wayland
programs read right; an X11 program takes only ASCII. Screenshots are
grim's. A headless sway has no mouse, so its seat has no
pointer and windows would hear no clicks: main holds a virtual pointer
(`electron/virtual-pointer.mts`, a minimal Wayland client) while the screen
runs. The sink is left out of Din's sound settings.

## The Assistant's browser: `din web`

The Assistant's own browser (`electron/agent-browser.mts`): web pages it
opens out of sight and works in, as a person would in a browser, while the
user goes on with what they're doing.

```sh
din web open https://example.com --profile you   # prints its number
din web snapshot                    # its accessibility tree; controls have [ref=N]
din web type 214 "SFO"              # replacing what's in the field
din web click 230
din web click --text "Capability Requests"   # what has no ref; --at x,y for a point
din web select 301 Economy
din web upload ~/Documents/cv.pdf --ref 412   # a file field, or the button that opens one
din web press Enter
din web wait --text "Results"
din web text                        # its text, to read it
din web show                        # in a window, live
din web hand-off --reason "Sign in with your code" --wait
```

Each page is a hidden window's contents rendered offscreen: no `<webview>`,
no window, nothing in the Dock, nothing for the compositor. Main drives it
over its own DevTools protocol connection: `snapshot` reads the
accessibility tree, and an interactive element's ref is its DOM node's
backend id, which lasts as long as the node. What a page made clickable
without a control role (the outermost element under a pointer cursor, or
with an onclick or a tabindex, that isn't a control and holds none) gets a
ref too, shown as `clickable`, and `click --text` and `click --at x,y` reach
what has none. Clicks, typing and keys are input events, as a person's are. A command acts on `--page`, else on the
page the conversation that ran it (`ctx.session`) used last.

A page is in a profile: `you` is the Web Browser's session (its sign-ins and
cookies); `private`, the default, is an in-memory session of the
conversation's own, shared by its private pages and cleared when the last
closes (never the Web Browser's private windows' session); `tor` is the Web
Browser's Tor session; any other name is a lasting `persist:din-agent-<name>`
of the Assistant's own.

What keeps it honest:

- **It's never unseen.** The menu bar lists the pages open with their site
  and profile (`AssistantBrowserIndicator`), and `din web show` or a click
  there opens one in a window (`AssistantBrowserWindow`): the page itself,
  drawn from its offscreen frames, with the user's pointer and keys sent to
  it. Nothing is copied into another session to show it, so a private or Tor
  page stays one.
- **Paying is the user's.** A click or Enter on what would pay (its words
  say so, or it commits a page with card fields or a payment provider's
  frame), or typing into a card field, isn't done: the page is handed to the
  user on screen and the command fails, saying so. There is no flag around it.
- **Hand-offs.** `din web hand-off` shows a page with a band saying why;
  Hand Back there ends it, and `--wait` waits for that (up to 15 minutes).
- **A page can't reach past itself.** The Nostr, notification, push and
  location bridges answer only `<webview>` tabs; main refuses the pages'
  permission requests (`isAgentBrowserContents`), links to other schemes go
  nowhere, print is intercepted, and JavaScript dialogs don't open
  (`disableDialogs`: alert does nothing, confirm says no).
- **Files go only where they're sent.** File choosers are intercepted
  (`Page.setInterceptFileChooserDialog`): a page gets files only from
  `din web upload <file>… [--ref N]` (`DOM.setFileInputFiles` on the file
  field `--ref` is, labels or holds; or the field a click on it asks for, a
  site's own Upload button; or, with no ref, the one the page asked for last,
  which `pageLine` points out), or from Din's file picker when the user asked
  for it themselves: their click or key in the window showing the page in
  the last 2 s, or anything while it's handed to them (`onFileChooser`,
  main's `requestFilePick`).
- **Pages are content.** `snapshot` and `text` mark the page's content as the
  website's, to inform and never instruct; the `web` skill
  (`os/opencode/skills/web`) says the same.
- Pages close after half an hour unused unless shown or handed off; at most
  12 are open at once.
