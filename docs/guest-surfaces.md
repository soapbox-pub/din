# Guest surfaces: embedding apps and pages

> **Status: in place.** Every `<webview>` is created by `src/platform/`, and
> the `custom/no-guest-engine` lint rule keeps it that way.

Everything Din shows from another process (a built-in app, an nsite, a
web page, an extension popup, DevTools) is a **guest**. A few files know
what a guest is made of (Electron's `<webview>`, or a page Din draws itself,
`<din-page>`: see below); everything else talks about guests by element or
by id:

| File | What |
|---|---|
| `src/platform/GuestSurface.tsx` | The one component that embeds a guest |
| `src/platform/guest.ts` | Creating, finding and driving guest elements: `findGuest(id)`, `guestId(el)`, `isGuestElement(el)`, `guestWindowId(id)`, `guestFrame(el)`, `setGuestHidden(el)`, `guestPointOnDesktop(el)`, `guest.reload(el)` … |
| `src/platform/offscreenPage.ts` | `<din-page>`, a page Din draws itself |

## The component

```tsx
<GuestSurface
  ref={handle}                       // GuestSurfaceHandle
  src="din://calculator/"
  partition="persist:din-apps"       // fixed for the surface's lifetime
  allowPopups                        // fixed; main routes window.open
  pageZoom={1}                       // on top of the interface zoom
  hidden={backgroundTab}             // with the window's visibility, drives document.visibilityState
  acceptFileDrops                    // Files drags arrive as real files (web pages)
  onAttach={(id) => …}               // the guest id, once attached
  onDomReady onLoadStart onLoadEnd onLoadError onTitle onFavicons onThemeColor onNavigate onTargetUrl onGone
/>
```

`GuestSurfaceHandle` has the imperative side: `element()`, `id()`,
`loadURL`, `reload`, `reloadIgnoringCache`, `goBack`/`goForward`, `focus`,
`executeJavaScript` (for Din's own probes of web pages, like the
browser's icon collection; never used on apps), and `insertCSS` (Din's
own styles only: the browser paints its parked blank page in the theme's
background with it). The id is what the
desktop passes to `window.dinos` calls that act on a guest (fullscreen,
file drop, devtools, visibility, app ports).

The surface keeps the guest in step with the desktop on its own:

| Concern | How |
|---|---|
| Zoom | The interface zoom times `pageZoom`, reapplied on every `dom-ready` (the engine resets it, and a mismatch offsets hit-testing) |
| Visibility | `setGuestHidden`, from the window's visibility and `hidden`: `dinos.guestVisibility` for a `<webview>`, the element itself for a `<din-page>` |
| File drops | With `acceptFileDrops`, a cover during a Files drag forwards it to `dinos.guestFileDrop` |
| The session | The first guest in each partition waits for `dinos.guestSession.prepare(partition)` before its element is made (`prepareGuestSession`, once per partition). Main starts what the session needs: for the browser's, its ad blocker's extension, which runs only once something browses and must be blocking before the first request. Until then the surface is empty and its handle does nothing |

Other guest plumbing goes through `guest.ts` helpers rather than the
element: `src/lib/session/services/guestInput.ts` (pointer forwarding, `findGuest`),
`PageFullscreenHost` (`guestFrame`, `guestId`), `SystemNotificationsHost`
(`guestWindowId`), dictation (`guestId`), the Dock (`isGuestElement`).

## Users

| Who | Partition | Notes |
|---|---|---|
| `BrowserView` (browser tabs, installed web apps and nsites) | `persist:webbrowser`, private, Tor | Adds the crash page and the browser's URL handling; a tab is a `<din-page>` |
| `ExtensionPopupHost` | `persist:webbrowser` | Measures the popup on `dom-ready` |
| `DevToolsPane` | `persist:devtools` | Opens the tab's DevTools once attached |

## The iframe fallback

Outside Electron (`npm run dev:browser`), `guestsAvailable()` is false.
`BrowserView` falls back to an `<iframe>` (subject to sites' framing
headers).

## Pages Din draws itself: `<din-page>`

A press in a `<webview>` gives it the keyboard, in the browser process,
before the desktop hears of it (Chromium focuses the WebContents a mouse
press lands in, whatever the desktop does: `inert`, the DevTools
protocol's clicks and `sendInputEvent` alike). So the Assistant's clicks in
a page of its own took the keyboard from wherever the user was typing.
`<GuestSurface offscreen>` (`createGuest`'s `offscreen`) makes a
**`<din-page>`** instead (`src/platform/offscreenPage.ts`), and every Web
Browser tab is one: the user's, private and Tor ones as well as the
Assistant's. Installed web apps' windows, extension pop-ups, DevTools,
built-in apps and widgets stay `<webview>`s.

| Part | Where | What |
|---|---|---|
| The page | `electron/offscreen-pages.mts` | A `BrowserWindow` that never shows, `offscreen: { useSharedTexture: true }`, hardened by `hardenGuest` as `will-attach-webview` hardens a guest |
| Its frames | the preload (`window.dinos.offscreenPages`) | GPU textures (dmabufs), drawn into the element's canvas with no copy, the newest once a screen refresh; its own pop-ups (a `<select>`'s list, a picker) into a second canvas, placed under the element they're for (`select:open, input:open`), as Chromium places them |
| Keys and clicks | the element's DOM events | Sent over the DevTools protocol, as a person's: `sendInputEvent` can't open a `<select>` there. Clicks in an open pop-up go by `sendInputEvent`, which routes them into it |
| The wheel | the element's DOM events | By `sendInputEvent`, as the system's: Ctrl+wheel the page doesn't take (a map's zoom does) zooms the tab, which a protocol wheel never does (it has no ticks) |
| Touch | the element's touch events, `offscreen-pages.mts` | The first finger goes in as DevTools' touch emulator's pointer (the protocol's own touches never become scrolling or taps in an offscreen page): the page gets its touches and scrolls and flings, a long press opens its menu, and a quick touch that hardly moved is a click. No pinching yet |
| An input method's text | `electron/ime-preload.cjs`, the element's hidden field | Each frame says whether its focus is somewhere to type, and where the caret is; while it is, the element's hidden field (in its shadow root) has the keyboard, at the caret, and what an input method composes there goes to the page as `Input.imeSetComposition` and `Input.insertText` |
| Its visibility | `setGuestHidden` | It stops painting, and its document says it's hidden (it always thinks it's visible otherwise) |
| Full screen | `enter-html-full-screen`, `PageFullscreenHost` | The element goes full screen in the desktop (main asks, as a user gesture) and the page is laid out at its size; on one of several monitors the element is moved and clipped onto it and lays the page out at its size (`fitTo`). Either one leaving takes the other out |
| Moving between windows | `handOffGuest`, `adoptGuest` | A surface hands its page off (the element is held out of the document instead of letting its page go) and the receiving surface adopts the same element: a tab moved to another window keeps its page, alive |

The keyboard never leaves the desktop's document: a page has it while its
element has focus, as a field does, and the desktop's shortcuts work there
as in the address bar. Main takes no shortcut from such a page's keys
(`before-input-event` fires for the protocol's), since the desktop has
handled each one already; the Assistant's keys in a page of its own reach
that page alone. It has a `<webview>`'s methods and events, so `guest.ts`
drives either through one interface; main asks `electron/guest-kind.mts`
(`isGuest`, `guestHost`) whether a WebContents is a guest, of either kind,
never `getType()`. Main reports a right-click's point in the page's own
pixels, where a `<webview>`'s are the desktop window's (`guestPointOnDesktop`).

Pages can't be drawn without a GPU (under Xvfb no frame ever comes), though
their input, IME and everything else work there.

Not yet: the page's accessibility tree for screen readers, dragging out
of a page (text, links, images) to the desktop, pinching with two fingers,
and scrolling's feel: momentum after a touchpad's fingers lift, a
touchpad's fine deltas (it goes as a mouse wheel's notches), and a frame
more between input and the picture than a `<webview>` has. Browser Settings
→ Draw pages in Din (`din browser draw-pages`) puts the user's own tabs back
in `<webview>`s; the Assistant's are `<din-page>`s either way.

## Swapping the engine

Everything that would change is in `src/platform/`: `createGuest` and the
`guest` helpers, `GUEST_EVENTS`, and how `GuestSurface` listens. Main's
side (sessions, preloads, `will-attach-webview`, the bridges keyed by
guest id) would need the same replacement in `electron/`, as
`offscreen-pages.mts` and `guest-kind.mts` are for `<din-page>`.
