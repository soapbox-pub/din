# Lifecycle: launching, ready, closing, hangs

> **Status: in place.** On the desktop's side the window manager still
> opens a window with launch params; `DinAppFrame` turns them into the
> launch's `targetURL` and files, and answers its close requests through the
> desktop's close guards (`src/lib/closeGuards.ts`).

## Launching

A window opens, the desktop creates its webview at the manifest's
`start_url`, the port handshake runs ([../security-model.md](../security-model.md)),
and the app's code starts with everything in place. Launches are the
web's Launch Handling: `launchQueue`'s consumer hears this window's launch,
then each launch after it.

```ts
await din.ready;  // window.din is Din's; ready resolves after the desktop's hello
launchQueue.setConsumer(({ targetURL, files }) => {
  const params = new URL(targetURL).searchParams;   // the launch parameters
  for (const handle of files) open(handle);          // the files it was opened with
});
```

| | |
|---|---|
| `targetURL` | The app's own URL (`din://<id>/`, wherever the page is served from), at the shortcut's `url` when a manifest shortcut launched it, with the launch parameters in its query |
| `files` | The launch's files, already granted ([files.md](files.md)) |
| `din.app.opener` | The app that opened it with `window.open` or `din.app.launch`, by id, as the desktop saw it; null when the user or the desktop did. An app can't claim to be another, so it's what an app trusts a request by (the Assistant's intents). It's the launch the consumer is hearing's |

The launch parameters are the query of the URL another app opened
(`window.open(appLink(id, params))`), or what the desktop passed (`{ width, height }` for Paint's File > New): a string as itself,
anything else as JSON, and a string that would read as JSON (`"2024"`,
`"true"`) quoted. `decodeLaunchParams(targetURL)` in `src/shared/launch.ts`
reads them back as they were. A manifest shortcut's `url` carries its own
(`"/?new"`), and its `din.params` are added to them. Paths an app puts in
a launch's params are dropped: files travel as handles. On the
desktop's side, though, Files and the rest still open apps with
`{ path }` or `{ paths }` params, which `DinAppFrame` turns into granted
handles for the launch's files (and leaves out of the query).

Launches that come before there's a consumer wait for it. Every launch is
heard, with no files too. `startApp` waits for the window's own launch
before the app first renders, so `windowLaunch()` from
`src/shared/launch.ts` has it at once (its `params` decoded), as
`windowLaunchFile()` and `windowLaunchFiles()` from
`src/shared/fileHandles.ts` have its files, to start with the document;
`onLaunch(cb)` and `useOnLaunch(cb)` (and `useLaunchFiles(cb)`,
`onLaunchFiles(cb)` for those with files) hear the launches after it.
They're the page's one consumer: an app uses them or `launchQueue`
itself, not both.

### Single-instance apps

With `"launch_handler": { "client_mode": "focus-existing" }` in the
manifest, launching a running app focuses its window and gives
`launchQueue`'s consumer the new launch there, instead of opening a new
window. The app's own `window.open(appLink(null, params))` still opens
another window of it, for what doesn't belong in a dialog (its settings, an
import, a form), named by a `window` launch parameter (`{ window: 'settings' }`):
only launches from elsewhere go to the window it has, the one without one.

### Child windows

Opened as a popup (`window.open(url, '_blank', 'popup')`, the web's way of
asking for one, or `din.app.launch(url, files, { popup: true })`), the new
window of the app's own is a **child window** of the one that opened it, as
a macOS app's panels are: it opens centered over it, on its workspace and
floating, paints above it whichever of the two was focused last, is
minimized, shown again and moved to another workspace with it, and closes
when it does (each asked first, as on its own). It's still the app's window,
under its tile in the Dock, and it isn't brought back with the session.
`openChildWindow(params, size)` and `launchChildWindow` in
`src/shared/childWindows.ts` open one, `childChannel(name)` carries what the
windows tell each other, and `PanelWindow` (`src/shared/panelWindow.tsx`)
lays it out. The desktop's own windows do the same with
`useWindowActions().open(id, params, { parent: windowId })`.

```ts
useOnLaunch(({ params }) => {
  if (params.show === 'mini') showMini();   // the Mini Player shortcut's url is "/?show=mini"
});
onLaunchFiles((files) => files.forEach(enqueue));
```

This replaces today's `actionAt` timestamps on dock action params.

### Restoring after a restart

Din keeps the windows open on file, on this device, and reopens them when
it starts again (Settings → Windows, `din settings set windows.reopen`):
after Restart Din, an update, a crash, logging out or a reboot. Each
window comes back on its monitor and workspace, at its size, maximized,
tiled or minimized as it was, with the launch params it was opened with
(less a shortcut, which would run again). Native Linux apps are started
again, and their windows go back where they were as they map.

Din can be stopped without warning (a crash, the power going), so
there's no moment to save at quit. The desktop saves the windows a
moment after each change (2 s at the most, however busy) and has the
save put on the disk at once, not left for Chromium to commit when it
likes; Restart Din, restarting and turning off the computer have it save
once more before Din stops. Apps don't hear of any of this: what they
saved is what comes back. An app that wants to come back as it was saves what it shows as that
changes, as the window's Navigation API state, and reads it back from
there; the runtime passes it on to the desktop, and puts it back before
the window's launch reaches `launchQueue`:

```ts
navigation.updateCurrentEntry({ state: { folder: current.path, view } });   // JSON, up to 512 KB; null forgets it
const saved = navigation.currentEntry.getState();                           // undefined in a new window
```

A reopened window's entry always has state, null if it saved none, so
`getState() !== undefined` tells it from a new window; one-shot launch
parameters (an intent, a recording action) were carried out the first
time. `saveState`, `restoredState()` and `wasReopened()` in
`src/shared/launch.ts` do the same, as of the window's launch. **Reopen**
after a crash brings the saved state back too.

The Terminal saves its tabs and panes with each one's folder (its shells
start fresh there), and the Web Browser its tabs.

A window that brings Din down mustn't keep it down:

- If Din stops within two minutes of reopening windows, twice in a row,
  the next start leaves them closed.
- `touch ~/.config/din/skip-restore` (from a text console, Ctrl+Alt+F2)
  has the next start leave them closed; in a browser, `?norestore` does.

Each way, a notification offers to reopen them (`din windows reopen`).

## `ready`

Until the app calls `din.app.ready()`, its window shows a splash in the
manifest's `background_color` with its icon, as installed nsites' windows
do today. Call it once the first useful frame is drawn (the document is
loaded, the canvas sized). `window.din` calls it on `load` if the app hasn't,
so a simple app needn't think about it.

## Opening other things

```ts
window.open('din://paint/?width=800&height=600');   // a new window, or the running one
window.open(appLink('paint', { width: 800, height: 600 }));   // the same, from src/shared/launch.ts
window.open(appLink(null));                          // a new window of this app (its own URL)
await din.app.launch(appLink(null), [handle]);      // the same, handed files for its launchQueue
await din.app.openFiles([handle]);                   // whichever app the desktop has for it
await din.app.openWithApps(handle);                  // the installed apps for its type (fs)
await din.app.openFiles([handle], app.id);           // in one of those
window.open('https://example.com');                  // as links open anywhere on the desktop
await navigator.getInstalledRelatedApps();          // the related apps installed (and, the Assistant, switched on)
```

An app's URL is `din://<id>/` with the launch parameters in its query, as
the opened app's `targetURL` has them; any URL of the app's own origin
opens a new window of it. `window.open` can't carry file handles, so
`din.app.launch(url, files)` takes the same URLs and hands the files on.

What an app can open is limited (`src/lib/appLaunchPolicy.ts`), since the
app opening it may be anyone's. Another app (built-in, from a folder, or
run by the `din` command) opens with the params given, except the ones only
the desktop sets: `frameless`, `dockAs`, `xid`, a browser window's
`restoreSession` and `adoptTab`, `shareNonce`, `path`, `paths`,
`readOnlyPaths`, `opener` and `actionAt`. An installed web app or nsite
opens with none. Of the desktop's own windows, only a new Web Browser
window (`private`), Settings (`section`, `add`, `nonce`), System Monitor,
Screenshot and, with `assistant`, AI Provider (`provider`, `at`) open, with
just those params; the rest (pop-ups, DevTools, the userscript installer,
Connect an App, the file picker, printing, native windows, the Installer)
are the desktop's alone, and `din.app.launch` rejects with
`NotAllowedError`. So an app opened by another reads its params as it would
a link's: a request it does on its own say, never one it takes on trust.

Whether another app is there to open is the web's
`navigator.getInstalledRelatedApps()`, which answers only for the apps the
manifest lists in `related_applications`, each by its manifest's URL:

```json
"related_applications": [{ "platform": "webapp", "url": "din://assistant/manifest.webmanifest" }]
```

Those installed (and, the Assistant, set up and switched on) come back as
listed. `canOpenApp('assistant')` in `src/shared/launch.ts` asks for one.

The web's `window.open(url)` opens a link into an installed app that owns
the site, `mailto:` in Mail, `nostr:` in its viewer, `bitcoin:` in the
app chosen for them, `monero:` and other schemes' links in the
app that opens them (or Open With, which says when none does), and anything else in
the Web Browser, a `blossom:` link (BUD-10) among them, which shows its file,
a `did:` link, which shows what the identifier's document says, and a `bitcoin:`
link with no app chosen, which shows the address (or `bitcoin:tx:<txid>`,
the transaction) and offers the apps that pay it. Like a `noopener` open, it returns no window; `_self`,
`_parent` and `_top` navigate the app's own page.

An app's windows reach each other: a `BroadcastChannel` carries messages
between them, reaching every window of the app (each app is an origin of
its own) and nothing else, so a message for one names it by its
`din.window.id`, and which others are open they say there when asked (as
`useDinTabTransfer` does, for "Move to window"); and a
`SharedWorker` keeps state they share for as long as one of them is open
(Files' undo history, a torn-off tab waiting for its new window):
`sessionGet` and `sessionSet` in `src/shared/appSession.ts`.

`openFiles` runs a Windows program (`.exe`) through Wine, and an AppImage,
instead of opening it (an AppImage that isn't installed, and that the user
hasn't chosen to open as it is, shows a window with Install and Open
instead), for an app with the `fs` permission; any other gets a
`DinPermissionError`, so an app that can write a folder can't make a
program there and run it. Opening a file in an installed app (a Linux
app, a Windows program), which reaches whatever the user can, takes `fs`
too: `openWithApps` lists them for a file's type, Windows programs' own
types first, for an Open With menu, and `openFiles(files, app)` opens in
one. For an app with `fs`, a kind of file Din has no app of its own for
opens in the first of them (a Windows program's project file in the
program), and in Preview where there's none.

Apps can't open hidden system apps (the Installer) or pass files they
don't hold.

## Closing

Every way a window closes (its close button, Super+Q, the Dock's Quit)
fires the app's `beforeunload`, if it listens for one
([window.md](window.md#closing)). The desktop then destroys the webview,
which ends the process. Logging out, restarting Din and shutting down
don't ask: Din stops with the windows open, and reopens them when it
starts again (see [Restoring after a restart](#restoring-after-a-restart)).

Quitting an app (Dock > Quit) closes each of its windows in turn and
stops at the first that's kept open.

## Hangs and crashes

Each app window is its own renderer process, so a stuck app stalls only
itself. The desktop treats it as not responding when either:

- main reports its webContents `unresponsive` (`dinos.apps.onUnresponsive`).
  Chromium only notices once input waits on the stuck page, about 16 s
  after it in the spike, so this alone is slow; or
- a request the desktop sent (a close request) goes unanswered for 5 s.

Its window then says "Paint isn't responding" over the app and offers
**Wait** or **Force Quit**. Force quit has main kill the renderer process
(`dinos.apps.kill`), and `render-process-gone` follows within about
100 ms. A window whose renderer is gone, killed or crashed, shows "Paint
stopped" with **Reopen**, which reloads the webview: a new process, the
same webContents, a fresh port, and the same launch.
