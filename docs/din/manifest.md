# The manifest

> **Status: in place**, except `file_handlers` and maskable icons, which
> aren't read yet: which app opens which file is still `appForFile` in
> `src/lib/fileTypes.ts`. Apps still in the desktop's tree keep their
> `AppDefinition` entries in `src/lib/apps.ts` until they move.

Every app ships `manifest.webmanifest` beside its `index.html`: a
standard [W3C web app manifest](https://www.w3.org/TR/appmanifest/) with
one extra member, `din`. Using the standard means the same file works
when the app is published as an nsite, and Din reads ordinary members
(name, icons, shortcuts, file handlers) the way browsers do. The type is
`DinManifest` in [`src/sdk/din.d.ts`](../../src/sdk/din.d.ts).

## An example

```json
{
  "name": "Paint",
  "description": "Pictures and pixel art, MS Paint style with Kid Pix's toys.",
  "icons": [{ "src": "/icon.png", "sizes": "512x512", "type": "image/png" }],
  "start_url": "/",
  "background_color": "#f4f4f5",
  "launch_handler": { "client_mode": "navigate-new" },
  "file_handlers": [
    {
      "action": "/",
      "accept": { "image/png": [".png"], "image/bmp": [".bmp"], "image/gif": [".gif"] }
    }
  ],
  "shortcuts": [
    { "name": "New Pixel Art", "url": "/", "din": { "id": "pixel", "params": { "width": 64, "height": 64, "zoom": 8 } } }
  ],
  "din": {
    "window": { "size": { "width": 960, "height": 700 }, "frame": "standard" },
    "keywords": ["mspaint", "kid pix", "draw", "pixel art", "sprite"]
  }
}
```

## Standard members Din uses

| Member | Replaces | Use |
|---|---|---|
| `name`, `short_name` | `AppDefinition.name` | Launcher, Dock, title bar |
| `icons` | `AppDefinition.icon` | The largest square one, as a root path of Din's public files (`/icons/apps/<id>.png`), which both the desktop and the app can load |
| `start_url` | | The page each window loads; default `/` |
| `background_color` | | The splash until `din.app.ready()` |
| `theme_color` | | The title bar's default accent |
| `launch_handler.client_mode` | `singleInstance` | `focus-existing`: one window, re-launches go to `launchQueue`'s consumer there |
| `shortcuts` | `actions` | Right-click jump lists on the app's Dock, taskbar and launcher tiles; the launch's `targetURL` is the shortcut's `url` (`"/?new"`), with `din.params` added to its query; `din.id` names it to the Dock (optional: a shortcut without one is named by its `url`). Installed websites and nsites get their manifest's shortcuts too (up to 8, on their own origin), each opening the app's window at its `url` |
| `file_handlers` | `appForFile` | Not read yet. Which files Files opens here; `din.default: true` makes it the default over other handlers of the same type |
| `related_applications` | | Apps `navigator.getInstalledRelatedApps()` may say are installed: `{ "platform": "webapp", "url": "din://<id>/manifest.webmanifest" }` ([lifecycle.md](lifecycle.md#opening-other-things)) |
| `protocol_handlers` | `protocols` | Which `nostr:` links open here, and which event kinds, and which other schemes' links (`bitcoin:`, `monero:`, …) do; see below |
| `share_target` | | What the share sheet offers this app for, and where a share lands ([sharing.md](sharing.md)) |
| `id`, `scope_extensions` | | Which websites' links an installed nsite opens; see below |

## Opening `nostr:` links

> **Status: works for installed nsites and web apps** (read when they're
> installed, `src/lib/nostrUri.ts`). Built-in apps will read it the same
> way once they have manifests.

An app that shows Nostr events says so with a `protocol_handlers` entry
for `nostr` ([NIP-21](https://github.com/nostr-protocol/nips/blob/master/21.md)),
plus one key Din adds, `kinds`: the event kinds it shows. Without `kinds`
it's offered for every kind. Only `nostr` counts; `web+nostr` is ignored.

```json
"protocol_handlers": [
  { "protocol": "nostr", "url": "/open?uri=%s", "kinds": [0, 1, 6, 30023] }
]
```

`url` is resolved against the manifest and must stay on the app's own
origin. `%s` becomes the whole link, percent-encoded
(`nostr%3Anevent1…`), as `registerProtocolHandler` does it. A profile is
kind 0.

Clicking a `nostr:` link anywhere (a web page, an app, a native app's
`xdg-open`) opens it in the app the user chose for its kind with "Always".
Without one, if any app opens it, Din asks which, as Android does: the
**Open With** chooser (`src/components/desktop/apps/OpenWithWindow.tsx`)
lists the apps for its kind, with **Just once**, **Always** and
**Preview**. With no app for it, or the chooser turned off (Settings >
Nostr & Storage > Ask which app to use, `din settings set
nostr.links-chooser`), it shows as a preview in the Web Browser with
**Open in…** and **Open with…** buttons. Native apps whose desktop entry
lists `x-scheme-handler/nostr` and takes a `%u` are offered for every
kind. Defaults are listed, changed and reset in Settings > Nostr &
Storage, and with `din nostr links` and `din nostr link-default`.

## Opening `bitcoin:`, `monero:` and other links

> **Status: works for built-in apps, installed nsites and web apps, and
> native apps** (`src/lib/schemeLinks.ts`, `src/hooks/useSchemeLinks.ts`).

An app that opens links of another scheme says so with a
`protocol_handlers` entry for it, one per scheme:

```json
"protocol_handlers": [
  { "protocol": "bitcoin", "url": "/open?uri=%s" },
  { "protocol": "monero", "url": "/open?uri=%s" }
]
```

The schemes an app may claim are the HTML spec's safelist for
`registerProtocolHandler` (`geo`, `im`, `irc`, `matrix`, `sip`, `sms`,
`tel`, `webcal`, `xmpp`, …; not `mailto` or `magnet`, which Mail and
Torrents take), the payment schemes `bitcoin`
([BIP-21](https://github.com/bitcoin/bips/blob/master/bip-0021.mediawiki)),
`monero`, `lightning` and `cashu`, and `web+<name>` (`LINK_SCHEMES`).

For an installed website or nsite, `url` is resolved against the manifest,
must stay on the app's own origin, and its window opens there with `%s`
the whole link, percent-encoded. For a built-in app, the `url`'s query is
the launch's parameters, with `%s` where the link goes: Wallet's
`bitcoin` handler is `/?section=send&to=%s`, which opens Send with the
address and amount filled in. Native apps whose desktop entry lists
`x-scheme-handler/<scheme>` and takes a `%u` are started with the link.

Clicking such a link anywhere (a web page, an app, a native app's
`xdg-open`) opens it in the app that opens them when there's one; with more, in the one chosen with **Always**, or else in
the **Open With** chooser. A link no app opens, of any scheme, opens Open
With too, which says so and offers to copy it. A `bitcoin:` link goes
straight to an app only when one was chosen with **Always**: otherwise the
Web Browser shows a page about it, with the address, what the link asks
for, the balance and transactions, and buttons to open it in Wallet or
another app (`src/lib/bitcoinLinks.ts`). A handler for `bitcoin` is only
ever given an address to pay, never `bitcoin:tx:<txid>`. The choices are changed or
let go of in Settings > Nostr & Storage > Other links, and with `din links
list` and `din links default monero ditto` (`din wallet links` and `din
wallet link-default` for `bitcoin:`).

## Opening a website's links

> **Status: works for installed nsites** (`pickScope` in
> `src/lib/nsiteAppInfo.ts`, checked by `checkLinks` in
> `electron/nsite-store.mts`). An installed web app already opens its own
> origin's links.

An nsite that is also a website (Ditto is `ditto.pub`) can open that
website's links, the way the web's
[scope extensions](https://github.com/WICG/manifest-incubations/blob/gh-pages/scope_extensions-explainer.md)
let an app take another origin's. It takes both sides agreeing. The
nsite's manifest asks:

```json
"scope_extensions": [{ "type": "origin", "origin": "https://ditto.pub" }]
```

and the website answers at `https://ditto.pub/.well-known/web-app-origin-association`,
naming the app by its manifest id (its `id`, or else its `start_url`,
on the nsite's canonical host):

```json
{ "nsite://2zrgjemvgxppn2jwgm61w6yrqqlcmm8njvhby68a9cj7ooo5phditto/": { "scope": "/" } }
```

Only https origins count, eight at most. Main fetches each association
file when the site is installed, when it updates, and again once a day;
it doesn't follow redirects, and a website it can't reach keeps its last
answer. A website that drops the app stops being linked. A link to
`https://ditto.pub/npub1…?x#y` then opens the nsite at
`nsite://<host>/npub1…?x#y`, from anywhere a link opens (`useOpenUrl`,
pages' new windows, native apps' `xdg-open`). An installed web app on the
same origin wins. The links are listed, and turned off, in Settings >
Nostr & Storage, or with `din apps links` and `din apps open-links`.

## The `din` member

| Member | Replaces | |
|---|---|---|
| `permissions` | | What the app needs beyond the basics ([permissions.md](permissions.md)) |
| `window.size` | `defaultSize` | The first window's size |
| `window.floating` | `floating` | Floats above tiling, for small tools |
| `window.frame` | | The frame the window opens with, until `setChrome` ([window.md](window.md)) |
| `keywords` | `keywords` | Launcher search terms |
| `hidden` | `hidden` | Openable by id, not listed (Preview, Developer Tools) |
| `dockAs` | `dockAs` | Windows go under another app's Dock tile |
| `folders` | | Fixed folders `din.system.fs` reaches by path, without `fs` ([files.md](files.md#some-folders-by-path)) |
| `fetch` | | Hosts `din.fetch` reaches without CORS ([permissions.md](permissions.md#dinfetch)). Built-in apps only |
| `ownsZoomKeys` | | Ctrl+Shift+=, Ctrl+Shift+- and Ctrl+Shift+0 reach the app instead of zooming its windows (Superscript, a terminal's font size). It still zooms from its title bar's right-click menu, Settings > Display and `din apps zoom` |

## Where manifests live and how Din finds them

Built-in apps live in `src/apps/<id>/` with `index.html`,
`manifest.webmanifest` and `main.tsx`. The build (the `din-apps` plugin in
`vite.config.ts`) makes each `index.html` a page of its own, so it lands
in `dist/src/apps/<id>/`, served at `din://<id>/`. The id is the
directory name.

The desktop bundles the manifests (`import.meta.glob` in
`src/lib/dinApps.ts`), and `src/lib/apps.ts` turns each into the
`AppDefinition` the window manager knows, with `DinAppFrame` as its
window body: `dinApp('calculator')` in the `APPS` list puts it in
launcher order, and apps not in the list come last.
