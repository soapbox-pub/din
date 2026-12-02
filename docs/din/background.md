# Working in the background

> **Status: in place** for apps on `din://` and `din+file://`, installed
> nsites, and installed web apps.

An app does work while none of its windows is open the web's way: a
service worker, woken by Din with the
[Periodic Background Sync](https://wicg.github.io/periodic-background-sync/)
API. A worker written for Chrome or Tenna runs unchanged.

```ts
// The page, once din is ready:
const registration = await navigator.serviceWorker.register('/sw.js', { type: 'module' });
await registration.periodicSync.register('inbox', { minInterval: 60 * 60_000 });

// sw.ts
self.addEventListener('periodicsync', (event) => {
  if (event.tag === 'inbox') event.waitUntil(checkInbox());
});
```

`getTags()` and `unregister(tag)` work in the page and the worker, and
`navigator.permissions.query({ name: 'periodic-background-sync' })` answers
`granted`, `denied` or `prompt`.

## The rules

The same for every kind of app (`electron/periodic-sync.mts`):

- A new tag comes from the page, where the user is. A worker can register
  again, or drop, only a tag its app already holds.
- At most 10 tags per app, each run at most every 15 minutes: a shorter
  `minInterval` is raised to that.
- Registering a tag again keeps its place in the schedule, so calling
  `register()` on every load is fine. Its first run is one interval after it
  was first registered.
- Nothing runs while the computer is offline. A run missed while it slept
  or was off happens once, soon after, never once per interval missed.
- One event at a time per app, five minutes at most for what it hands
  `waitUntil()`.
- An app whose worker is gone for three runs in a row loses its tags, as a
  registration's go with it in Chrome.

## Who may

| | Asks for it with | Registers from |
|---|---|---|
| Din app | `background` in its manifest's `din.permissions` (an app that isn't built in asks the user on screen, with its other permissions) | any of its windows, once `din` is ready |
| Installed nsite | the "Refresh in the background" prompt, on its first `register()` | its window or a browser tab |
| Installed web app | the same prompt | its app window only, as in Chrome (a browser tab gets `NotAllowedError`) |

A Din app runs in the background only while Din still has it: a built-in
app, a folder the desktop opened since it started, an app `din apps run` is
running. Uninstalling an app drops its schedule.

## What the worker can do

Din apps' workers get, from `electron/din-app-workers.mts` through
`electron/din-app-worker-preload.cjs`:

- `registration.showNotification()` and `getNotifications()`, into Din's
  notification center, with `notifications` in the manifest too. A click
  raises `notificationclick` in the worker and a dismissal
  `notificationclose`.
- `clients.openWindow(url)`, for a minute after a click: a new window of the
  app, with `url` in its launch params (`decodeLaunchParams(targetURL).url`), and
  `WindowClient.focus()`, which brings the app's frontmost window forward.
- `self.nostr`, with `nostr` in the manifest: the NIP-07 signer the app's
  windows have as `window.nostr`, decided as their requests are, so the
  worker signs with every window closed. It's granted once one of the app's
  windows has opened since Din started; before that every call rejects with
  `NotAllowedError`.
- The web's own worker APIs: `fetch`, IndexedDB, the Cache API,
  `clients.matchAll()` and `postMessage` to open windows.

A worker has no `window.din`: the account and `din.system` are the page's.

Installed nsites' workers have the napp runtime (Tenna's NAPP.md,
`electron/napp.mts`), and web apps' have Web Push (`electron/web-push.mts`).
Websites' workers, tabs', web apps' and nsites' alike, have `self.nostr` as
their pages have `window.nostr` ([../window-nostr.md](../window-nostr.md)).

## A built-in app's worker

`src/apps/<id>/sw.ts` is built to `src/apps/<id>/sw.js` (the `din-apps`
plugin in `vite.config.ts`), served at `din://<id>/sw.js`; in development
it's the dev server's `sw.ts`. Register it as a module. It can import shared
code like any module; type its global with
`declare const self: ServiceWorkerGlobalScope` from a `/// <reference
lib="webworker" />` file of its own. An app from a folder ships its
`sw.js` as it is.

## Running a task

> **Status: in place** for apps on `din://` and `din+file://`, and
> installed nsites (`electron/napp.mts`). Not yet for installed web apps.

A schedule is for short runs. Work the user starts and waits on (a sync, an
upload, an export) runs in the worker for as long as it takes, with its
windows closed, while a notification says so. That's Android's foreground
service, in the web's own terms: a notification with Din's `ongoing` option.

```ts
// The page, when the user asks for it:
navigator.serviceWorker.controller?.postMessage({ type: 'sync' });

// sw.ts
let stop = new AbortController();

self.addEventListener('message', (event) => {
  if (event.data?.type !== 'sync') return;
  stop = new AbortController();
  event.waitUntil(sync(stop.signal));
});

async function sync(signal: AbortSignal) {
  const show = (body: string, progress: number) =>
    self.registration.showNotification('Syncing notes', { tag: 'sync', body, progress, ongoing: true, silent: true });
  await show('Starting…', 0);
  for (const [i, batch] of batches.entries()) {
    if (signal.aborted) return;
    await upload(batch, { signal });
    await show(`${i + 1} of ${batches.length}`, (i + 1) / batches.length);
  }
  // The same tag without `ongoing`: the task is over, and this is news.
  await self.registration.showNotification('Notes synced', { tag: 'sync' });
}

// Its Stop: the notification is gone, and the worker has 10 seconds.
self.addEventListener('notificationclose', (event) => {
  if (event.notification.tag === 'sync') stop.abort();
});
```

- **While an `ongoing` notification shows,** the app's worker is kept
  running, past Chromium's limits on how long a worker lives and how long an
  event may take. When it goes, the usual limits apply again. Chromium stops
  a worker whose event's `waitUntil()` passes five minutes, so once a task is
  granted (and each time it's updated), what an event handed `waitUntil()`
  counts as done to Chromium, and the work goes on: hand it over as usual.
- **Who may:** a Din app with `background` and `notifications`, or an
  installed nsite the user lets notify, within a minute of the user
  pressing a key or clicking in one of its windows (an nsite's browser tabs
  count too) or clicking one of its notifications (`notificationclick` may
  start one), or to update its own running one (the same tag). Otherwise
  it's shown as an ordinary notification. An nsite's worker that isn't
  installed loses `ongoing` from `Notification.prototype` moments after it
  starts, once Din has said so.
- **Telling:** `'ongoing' in Notification.prototype` says Din's options are
  here; a notification's `ongoing` (`getNotifications({ tag })`) says
  whether it got it. Elsewhere the same code runs, under the usual limits.
- **The same tag** updates the notification in place, without popping up
  again (`renotify: true` pops it up). `progress`, 0 to 1, draws a bar, on
  any notification.
- **Ending it:** close it (`notification.close()`), or show one with its tag
  without `ongoing`, which pops up as news.
- **Stop:** it can't be dismissed. Din adds Stop (in the notification, the
  notification center's Running, Settings → Background Activity's Running
  now, `din background stop`), which closes it, raises
  `notificationclose`, and lets the worker go 10 seconds later. Clicking
  it raises `notificationclick` and leaves it up.
- **If the worker stops** (it crashed, or an update replaced it), its
  running notifications go with it.
- Up to two actions of its own, beside Stop.

## Seeing and stopping it

`din background running` lists the tasks running now and `din background
stop` stops one. Settings → Background Activity lists every app with a schedule, its tags,
how often they run and how the last run went. One switch turns all of it
off; each app can be paused (it keeps its schedule), run now, or removed
(a site has to ask again; a Din app can schedule itself again the next time
it's open). `din background list|enabled|pause|resume|run|remove` does the
same.
