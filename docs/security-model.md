# Security model

> **Status: in place** for apps that have moved to `din://`
> ([migrating-builtin-apps.md](migrating-builtin-apps.md)). Apps still in
> the desktop's tree share its origin and all of its powers until they move.

## What we defend against

- **A compromised app.** A document app parses untrusted files (DOCX,
  PSD, DWG, skins, playlists), and the App Store renders strangers'
  listings, icons and cursor files. A bug there must not reach anything
  beyond the files the user gave that app, or for the App Store, beyond
  installing what's published at an address the desktop looks up itself.
- **A hung or crashing app.** One app's infinite loop or out-of-memory
  must not stop the desktop, or any other app.
- **A hostile web page or nsite.** Unchanged from today: it gets what a
  browser gives it, plus what Din's guest preloads add (`window.nostr`
  with prompts, napp APIs for installed nsites).
- **A hostile browser extension.** It gets what Chrome would give it for
  the permissions it was installed with, and no more
  (`electron/chrome-extensions*.mts`): who's calling is the calling
  frame's or worker's own `chrome-extension://` origin, never what the call
  says; cookies, a tab's address and title, and CSS in a page only for
  sites its host permissions (or activeTab) reach; tabs opened only where a
  link could go; more permissions only what its manifest lists as optional,
  and only when the user says yes. It can't close or hide the desktop's
  window, put a web page in its toolbar popup, or reach the desktop's
  toolbar calls, which answer only the desktop's own document. The Chrome
  Web Store's install API (`electron/chrome-web-store.mts`) answers only the
  store's own top document, by exact origin; what's installed is checked
  (every signature, and the id) and shown to the user from the package's
  own manifest, never the page's, as are updates that want more; and the
  store can remove only what it installed, once the user says so.

We don't defend against a compromised desktop. The desktop holds the
signer and `window.dinos`, so an XSS there is game over; the rules in
`AGENTS.md` (no `innerHTML` with untrusted data, the CSP, sanitized URLs)
still apply, and moving apps out shrinks what code runs there.

## Origins and sessions

| Who | Origin | Session (partition) | Preload | Process |
|---|---|---|---|---|
| The desktop | `app://din` | default | `preload.cjs` → `window.dinos` | the shell window's renderer |
| Built-in apps | `din://<id>` | `persist:din-apps` | `din-app-preload.cjs` → `window.din` over ports it keeps | one per app window |
| Apps the `din` command runs | `din://<origin>` | `persist:din-apps` | `din-app-preload.cjs` → `window.din` over ports it keeps | one per app window |
| Desktop widgets ([widgets.md](widgets.md)) | `widget://<id>` or `napplet://<hash>`, the widget itself in an opaque-origin srcdoc | `persist:widgets` | `widget-preload.cjs`: frames the widget, relays its messages; the page gets only `window.napplet` | one per widget |
| Browser tabs, installed web apps, nsites | their own | `persist:webbrowser` | nostr, napp, web push, … | one per site |
| Private and Tor tabs | their own | in-memory sessions | fewer | one per site |

- **Each scheme is served by its own handler.** `app:` serves the
  desktop's files (`dist/`) in the default session. `din:` exists only in
  the `persist:din-apps` session (`electron/din-apps.mts`): `din://<id>/`
  is `dist/src/apps/<id>/index.html`, other paths the app's own built
  files or the build's shared assets and public files, never the
  desktop's page. In development it proxies the Vite server instead.
- **Apps the `din` command runs** ([din-command.md](din-command.md)) are
  served from the folder (or dev server) named, never past it, at an
  origin no built-in app has. Their manifests aren't reviewed, so the
  desktop drops the members that reach past the app (storage and file
  migration) and asks the user before granting permissions or folders.
  **Apps from folders** (the App Store's "Add an App from a Folder…", the same
  page) are the same, at `din+file://<hash>/`, a scheme of their own in
  the apps' session that serves only folders the desktop opened; their
  permissions are allowed by adding them, and asked about again whenever
  the manifest asks for more.
- **Each built-in app is its own origin**, so its `localStorage`,
  IndexedDB and caches are its own. `din://paint` can't read
  `din://terminal`'s storage.
- **Built-in apps don't share a session with the web.** No cookies,
  extensions, ad blocking or permission grants in common with tabs.
- **Each app page has a strict CSP** in its `index.html` (`default-src
  'none'`, scripts from itself only). Apps that reach the network widen
  `connect-src` there, in review, or name the hosts in their manifest's
  `din.fetch` to read servers that send no CORS headers.
- **Built-in apps' guests are created only by `DinAppFrame`**, in their
  partition, and `will-attach-webview` refuses a `din-apps` guest whose
  `src` isn't `din://` (or `din+file://`).

## Who trusts whom

**Electron main trusts the desktop, and ports the desktop asked for.**
Every `window.dinos` handler checks `assertShellSender` (the shell's main
frame at `app://din`), as today. Apps never get an `ipcRenderer` channel
of their own; the app preload's only jobs are to receive ports and to
define `window.din` over them. The one
exception to "everything goes through the desktop" is `din.system`: for an
app with the `fs` or `pty` permission, the desktop asks main for a port
straight from that app to that bridge (below), so terminal output and file
reads cost what `window.fs` costs today and don't wait on the desktop's
main thread. Main records on each such port which app and which
permission it was made for, checks every call against that, and enforces
the bridge's own limits (no `~/.config/din`, no nostrd keys) itself. The
desktop decides who gets one and can have main close it.

**The desktop trusts an app only as far as its manifest's grants.**
`DinHost` keeps, per port: which app it is (from the origin main verified
when it made the port, not from anything the app says), which window, and
which permissions. Each request is checked against those.

**An app trusts nothing it hasn't been handed.** File handles, drag
tokens and launch files are capabilities: unguessable ids that the desktop
issued to that app's port. A handle forged or copied from another app
resolves to nothing. A handle is checked each time it's used: its path must
still resolve (links followed) where it did when it was granted, and never
into Din's own files, so an app that swaps a file it was handed for a link
reaches nothing through it. Main refuses Din's own files to bridge calls the
same way, and a folder holding them to calls that take a folder whole
(copying, moving, deleting, archiving); searches leave them out.

Unscoped `fs` and `pty` are the user's whole account: an app with either can
write the shell's startup files. Only apps that need it hold them.

**nostrd trusts Din's main process, and asks it about everything else.** On
DinOS the account keys are in nostrd, running as its own user
(`services.nostrd`, `os/configuration.nix`), so nothing the user runs can
read them. With `approverUnit = "din-shell.service"`, a program of the
user's that isn't Din (ngit in the Terminal, a script the Assistant runs) has
to be allowed before nostrd logs it in to an account, signs, encrypts or
decrypts for it, or changes the accounts. nostrd sends each request to its
approver, the one direct child of din-shell's compositor (Din's main
process, which nothing else the user runs can become, the same check sudo's
approvals make), which decides (`electron/nostrd-approval.mts`) and asks the
user from a notification (`ProgramSignerHost`), which opens a window showing
what would be signed. A program logs in as revised NIP-5F has it
(`get_public_key`): the window lets the user pick which of their accounts to
give it and which of the permissions it asked for to grant, and nostrd
refuses, unasked, any request naming an account it isn't logged in to. The
name, web page and picture a program gives for itself are shown as its own
words; what Din goes by is what it reads.
It knows who's asking: nostrd gives it the caller's pid (from the socket's
peer credentials) and start time, and it reads the program from `/proc`, so
a program can be allowed always, for one kind of event or for everything it
signs, encrypts and decrypts (never logging in, spending or changing the
accounts, which are asked every time). What a login was granted holds only
while the program it was given to uses it (nostrd names each login with a
`client_id`, and Din ties it to the program): another program with its
secret is asked, and told whose login it's using. What's allowed always, and
those ties, are kept in nostrd, where only the approver can read or write
them; Settings → Connected apps lists what's allowed always, and `din nostr
programs` and `program-forget` do the same. Din's own helpers, and Din
Drive's mount doing what a drive does, aren't asked: Din Drive is logged in
to the account Din set its drive up for. With no Din running (a text
console, SSH), every such request is declined. It doesn't stop a program of
the user's that starts one that's allowed and traces it, which is why the
prompt shows the whole command.

**Ankh accounts are kept the same way** ([window-ankh.md](window-ankh.md)):
by nostrd where it runs, and elsewhere by main, sealed with the login
keyring, or not at all where there's none. The desktop's page asks for
signatures and never has a key, so a script injected into it could sign while
it runs, but not take the account.

### How a port is made

1. The webview starts loading `din://paint/`. Its preload asks main for a
   port (`ipcRenderer.invoke`).
2. Main checks the sender: the main frame, a webview whose host is the
   shell window, in the `persist:din-apps` session, and takes the app id
   from the host of `senderFrame.origin` (`din://paint`).
3. Main makes a `MessageChannelMain`, sends one end to the desktop with
   `{ webContentsId, appId }` and the other to the app's preload.
4. The desktop matches the webContents id to the window it created, and
   answers with a `hello` carrying the window state, theme and grants.
5. For each `din.system` bridge the app was granted, the desktop calls
   `dinos.apps.grant(webContentsId, permission)`; main makes a second
   channel, sends one end to the app's preload and keeps the other, bound
   to that app and permission.

The preload keeps the ports. It hands the `window.din` runtime
(`src/sdk/runtime.ts`, run in the page's world with
`contextBridge.executeInMainWorld`) only functions over them (send a
message, hear messages), and exposes no global of its own, so page script
never holds a raw `MessagePort` it could transfer elsewhere. The runtime
has no more power than the page: it's the page's own code that Din
supplies, and everything it asks still goes through the desktop's checks. The app can't
choose its id, can't get a second port, and can't reach another app's
port. A reload repeats the handshake (the webContents id survives it and
the preload reconnects, as the spike showed) and invalidates the old
port's handles.

**In main, compare scheme and host, never origin strings.** Node's
`new URL('din://x').origin` is `'null'` for every custom scheme, so an
origin comparison treats `din://paint` and `app://din` as equal; the
spike's first navigation check let an app through to the desktop that
way. `senderFrame.origin` itself is correct (`din://paint`).

## Permissions

An app's manifest lists what it needs beyond the basics
([din/permissions.md](din/permissions.md)). Built-in apps' manifests are
part of Din's source, so the grant is reviewed in code review, not
prompted for. When nsites get `window.din`, the same list becomes what the
user approves at install.

Document apps (Paint, Word Processor, …) ask for nothing: they reach only
the files the user picks, drops on them, or opens them with. That's the
main gain over today, where every app could read the whole home folder.

## Navigation and content

- An app's webview is pinned to its origin, checked by scheme and host in
  `will-frame-navigate` (which sees top-level and subframe navigations).
  Navigations elsewhere open in the Web Browser, as installed nsites' do
  today. Frames of other `din://` apps are blocked the same way; they
  wouldn't get `window.din` anyway, since the preload only connects the
  main frame.
- `window.open` and links are denied as pop-ups; http(s) and nsite URLs
  open in the Web Browser instead. Apps open URLs with the web's `window.open`.
- Opening an app (`window.open(appLink(…))`, `din.app.launch`) goes
  through `src/lib/appLaunchPolicy.ts`: other apps open with their params
  minus the window manager's and the desktop's own (`frameless`, `xid`, a
  browser's `restoreSession` and `adoptTab`, …); only a few of the desktop's
  windows open at all, each with the params it lists. The desktop's windows
  that grant something (Connect an App, the userscript installer, DevTools,
  pop-ups, the file picker) are the desktop's alone to open
  ([din/lifecycle.md](din/lifecycle.md#opening-other-things)).
- The apps' session grants only clipboard, fullscreen and pointer lock;
  every other permission request is refused without a prompt.
- Apps can't frame `app://` and can't fetch it: the apps' session has no
  `app:` handler at all. `din:` is CORS-enabled, for the sandboxed frames
  below, but `electron/din-apps.mts` answers a cross-origin request only
  from an opaque origin (`Origin: null`), and only with Din's built files,
  which every app loads from its own origin anyway; another app's origin
  gets no CORS header, so one `din://` app can't read another's files, and
  an app the `din` command runs from a folder is never answered so.

## Strangers' files

A file built to exploit a bug in an image, video, font or PDF decoder (as
libwebp's was in 2023) gets whatever the process that decodes it holds. So
nothing with powers decodes a picture, a video, a PDF or a 3D model that
isn't Din's own:

- **Main** never decodes one (no `nativeImage.createFromBuffer`,
  `createFromPath` or `createFromDataURL` on what came from elsewhere).
  `electron/image-decoder.mts` does it in a hidden, sandboxed window with no
  Node, in an in-memory session that cancels every request but its own
  page, `blob:` pictures and the videos it's handed, and refuses every
  permission. It sends back a width, a height and that many pixels, which
  main checks and makes a NativeImage of with `createFromBitmap`, so what's
  shown is a PNG or JPEG Din encoded: programs' icons, senders' pictures and
  BIMI logos, MMS pictures, web pages' notification icons and favicons, box
  art, extensions' toolbar icons, the boot screen's wallpaper.
- **Thumbnails and small pictures** of files come the same way:
  `din-file:` URLs take `?thumb=<px>` (`decodedImageUrl()` in
  `src/lib/fs.ts`) and `?icon`, and Mail's picture attachments
  `mail.attachmentPreview`. The desktop, Files, the file picker, the share
  sheet and the Assistant show those PNGs, never the file.
- **Sound Chromium can't decode** (a film's AC-3 or E-AC-3), another
  soundtrack, and subtitles are converted by FFmpeg for a player that asks
  (`?media`, `?transcode=<seconds>`, `?subtitle=<id>` on `din-file:`
  URLs, `electron/media-transcode.mts`), run in the archive tools'
  bubblewrap sandbox: no network, nothing of home but the one file it
  reads, read-only, its memory capped. It writes to a pipe, and a stream's
  is killed when the player stops reading it. A video's URL also reaches
  the subtitle files beside it that carry its name (`Film.en.srt`), as
  WebVTT and nothing else: an app handed only the video can read those.
  The frame draws their cues from the WebVTT parser's own DOM
  (`getCueAsHTML`), never markup from the file.
- **Full previews** (Files' Quick Look, Preview, the Assistant's file pane)
  are drawn in `src/frames/file-viewer`, a page of Din's build that the app
  frames from its own origin with `sandbox="allow-scripts"`
  (`src/shared/IsolatedFileView.tsx`): an opaque origin, which Chromium
  gives a process of its own, with no `window.din` and a CSP that loads
  only Din's scripts and the file. A picture, a video or a song streams
  from its `din-file:` URL; a PDF's or a model's bytes are handed over. The
  frame posts back only keys it didn't use.
- **An email** is drawn in a frame of the same kind (`sandbox="allow-scripts"`,
  never `allow-same-origin`), whose one script, `public/mail-message-frame.js`,
  tells Mail its height and its link clicks.
- **Archives** are listed for a preview only with the archive tools in
  bubblewrap's sandbox; where it can't run, the listing is refused.

What's left decodes in a process with powers: the desktop's pictures from
the web (Nostr avatars, media artwork from pages, `img-src https:`), the
cursor-theme preview (Files, Preview), and media an app plays as its job
(Media Player).

## Hangs and crashes

Every app window has its own renderer process, a second window of the
same app included; while one app spun in `while(true){}`, the desktop and
the other apps ran at full speed. The desktop notices a hung one two
ways: main's `unresponsive` event on its webContents (the `<webview>`
element gets none), and an unanswered request on its port (a close
request, for instance). Either offers "Wait / Force quit"; force quit has
main kill the renderer process, and the window
shows a "stopped" state with Reopen ([din/lifecycle.md](din/lifecycle.md)).
