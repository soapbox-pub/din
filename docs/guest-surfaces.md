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
| `BrowserView` (browser tabs, installed web apps and nsites) | `persist:webbrowser`, private, Tor | Adds the crash page and the browser's URL handling; the Assistant's tabs are `<din-page>`s, the user's too with Draw pages in Din |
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
**`<din-page>`** instead (`src/platform/offscreenPage.ts`), and every tab
of the Assistant's is one; the user's own (private and Tor ones too) are
with Draw pages in Din (below). Installed web apps' windows, extension
pop-ups, DevTools, built-in apps and widgets stay `<webview>`s.

| Part | Where | What |
|---|---|---|
| The page | `electron/offscreen-pages.mts` | A `BrowserWindow` that never shows, `offscreen: { useSharedTexture: true }`, hardened by `hardenGuest` as `will-attach-webview` hardens a guest |
| Its frames | the preload (`window.dinos.offscreenPages`) | GPU textures (dmabufs), drawn into the element's canvas with no copy as they come, or the newest at the next refresh when one was drawn since the last; its own pop-ups (a `<select>`'s list, a picker) into a second canvas, placed under the element they're for (`select:open, input:open`), as Chromium places them, and taken away once the page says none is open: looked for every 150 ms, and again 20 and 60 ms after a click, a tap or a key, which is what closes one |
| Keys and clicks | the element's DOM events | Sent over the DevTools protocol, as a person's: `sendInputEvent` can't open a `<select>` there. Clicks in an open pop-up go by `sendInputEvent`, which routes them into it |
| The wheel | the element's DOM events | By `sendInputEvent`, as the system's, with the device's ticks (a mouse's whole notches, a touchpad's fractions, marked precise so the page follows them straight away): Ctrl+wheel the page doesn't take (a map's zoom does) zooms the tab, which a protocol wheel never does (it has no ticks). A touchpad's pinch, which comes as a Ctrl+wheel with no Ctrl key down, is the page's first, as in Chrome: its first wheel is dispatched to what's under the pointer, and a page that cancels it gets the rest; otherwise it zooms the page's visual viewport smoothly about the pointer, as two fingers on a touchscreen do (an untaken wheel of the protocol's or `sendInputEvent`'s scrolls the page, so the page is asked with an event of its own) |
| Touch | the element's touch events, `offscreen-pages.mts` | The first finger goes in as DevTools' touch emulator's pointer (the protocol's own touches never become scrolling or taps in an offscreen page): the page gets its touches and scrolls and flings, a long press opens its menu, and a quick touch that hardly moved is a click. Two fingers pinch-zoom the page smoothly about them and carry it with them, as Chrome on a touchscreen (its visual viewport, which Electron turns off and Din turns on, up to 5x): `Emulation.setPageScaleFactor` sets the scale and a marker scrolled into view puts the viewport where the fingers' point stays under them, as no script can move the visual viewport itself (the emulator's own Shift-drag pinch applied each step twice, one of them the wrong way, and the protocol's synthetic pinch crashes Din with an offscreen page); where the page handles two fingers itself (its touch-action rules out pinch-zoom: a map, a drawing), it gets both as its touches instead. A word a long press selects (Chromium's own) gets a handle at each end, drawn by the element, as Chromium draws them only in a window of the page's own: dragging one moves that end to the text under it (`caretPositionFromPoint`), and they follow the selection till it's gone; in a field, whose selection has no ranges, its ends are its text up to each, measured in its font (an input) or in a copy laid out as it is (a textarea) |
| Dragging | `Input.setInterceptDrags`, the element | While the user's button is down, a drag the page starts (text, a link, an image, an element) is handed over (`Input.dragIntercepted`) and the element, which has the pointer, carries it anywhere: over a page (its own, another tab) or an app's `<webview>`, main plays it in with `Input.dispatchDragEvent` (leaving one is a move to -1, -1, which gives its `dragleave`); over the desktop's own surfaces the element fires drag events with the page's data, and over a native app's window those carry it on into the app (`nativeDragOf`: the compositor offers its text, links and HTML, by the data device or XDND). A faded picture of what's dragged follows the pointer, as in Chrome: the selection's, or the image's or draggable element's under the press, copied from the page's frame in the element's canvas (a link, or what has no picture, a label), Escape calls it off, and a drop anywhere but the page it came from gives that page a `dragend` (the protocol's `dragCancel`) whose `dropEffect` says how it went there: what the target did with it (cancelled its drop, or took it in a field) is seen from Din's isolated world, and the `dropEffect` set there in the source's `dragend`, as the protocol can only end a drag with none. Dropped on a native app, it waits (up to 1.5 s) for the app's own answer, which din-shell's compositor passes on (`drag-result`: a Wayland app's finish or cancel, an X app's `XdndFinished` or its refusal), so a page hears `none` from an app that wouldn't take it. A finger held on a link, an image or a draggable element, then moved, drags it the same way, as Chrome does on a touchscreen: Chromium starts no drag from a finger in a page drawn offscreen (nor with its touch drag flags), so the held touch ends, the long press's menu goes (`dismissMenuOf`), the mouse's press and move at the same points start the drag, and the element carries it with the finger and drops it where it's lifted (a finger held on selected text and moved adjusts the selection instead, as on a phone). The Assistant's drags stay DevTools' own, inside the page. A drag the system carries into the page (an app's text or link, the desktop's) comes to the element, which passes it on (`offscreen:drop-into`): its types while it moves, its data when it's dropped, Din's private types and files left out (Din's file drags have `GuestSurface`'s cover) |
| A screen reader | `src/platform/pageMirror.ts`, `offscreen-pages.mts` (`axStart`) | The page is in no window anyone reads, so while a screen reader runs (Chromium's accessibility on: `accessibility-support-changed`) its tree (`Accessibility.getFullAXTree`, frame by frame, a cross-site iframe's through its own session from `Target.setAutoAttach`, each under its iframe's node) is mirrored in the element's shadow root, unseen but not out of the accessibility tree: each node an element with its role, name and states, the focused one where it is in the page (for a magnifier or the screen reader's highlight); while the page is typing, the input method's field carries the field's name and text. It's sent again as the page changes, at most every 300 ms: after the user's input, and when any of its frames' documents changes (`ime-preload.cjs` watches them then, as Chromium says nothing of changes the page makes by itself). The mirror's focus follows the page's; what the screen reader does there (activating a node, moving its focus) is done to the page (`offscreen:ax`). With no screen reader, none of this runs |
| Tooltips | `ime-preload.cjs`, `src/platform/pageTooltip.ts` | Chromium shows a `title` only in a window of the page's own, so each frame says what the pointer's tooltip is when it changes (the nearest `title`, an SVG element's `<title>`), and the desktop shows it by the pointer as Chrome does: after a half-second rest, at once for the next, gone on leaving, pressing, typing or the wheel. One for the desktop, a popover in the top layer, so no window edge cuts it off |
| Pointer lock | `POINTER_LOCK_SHIM` in `offscreen-pages.mts`, the element | Electron's offscreen pages refuse it (their view never has focus, and won't lock), so every frame gets a stand-in for the API before its own scripts run (`Page.addScriptToEvaluateOnNewDocument`, a hidden `Runtime.addBinding`; cross-site iframes through their sessions). A request made within a few seconds of the user's press goes to the element, which locks the real pointer and answers; while locked, the mouse's movement is handed to the frame, which fires `pointermove` and `mousemove` on the locked element where the pointer was, as Chrome does (Chromium works movement out from the pointer's place, and drops moves outside the page). Escape, another window or a navigation lets it go |
| Cross-site iframes | `electron/page-frames.mts` | Chromium routes input to the frame under the pointer by hit-testing compositor frames, which an offscreen page's never are, so presses, moves, the wheel, touches and drags all went to the page's own frame, and a cross-site iframe (a video, a sign-in or payment form, a captcha) never got one. Each such frame has a session (`Target.setAutoAttach`); its place in the page is its iframe element's box (`DOM.getFrameOwner`, `DOM.getBoxModel`, through each frame it's in), measured as frames load, before a press, and after scrolling, and the pointer's events go to the innermost one under it, at its own coordinates, held by the frame a button went down in. Keys need none of it: they go to the focused frame. What's set in such a session as it's attached never reaches the document it loads, so each gets its pointer-lock stand-in again as a frame loads |
| An input method's text | `electron/ime-preload.cjs`, the element's hidden field | Each frame says whether its focus is somewhere to type, and where the caret is; while it is, the element's hidden field (in its shadow root) has the keyboard, at the caret, and what an input method composes there goes to the page as `Input.imeSetComposition` and `Input.insertText`. A frame's caret is placed in the page through the frames above it: those it can see into it adds up itself, and a cross-site frame's place is known to main (`page-frames.mts`) |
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

Browser Settings → Draw pages in Din (`din browser draw-pages`) decides
whether the user's own tabs are `<din-page>`s too; it's off by default, so
they're `<webview>`s, which have everything Chromium gives a page in a
window of its own, but take the keyboard from the user when the Assistant
works in one, and load again when moved to another window. The Assistant's
tabs are `<din-page>`s either way, and one it hands to the user stays one.
A tab keeps the kind it was opened as.

## Swapping the engine

Everything that would change is in `src/platform/`: `createGuest` and the
`guest` helpers, `GUEST_EVENTS`, and how `GuestSurface` listens. Main's
side (sessions, preloads, `will-attach-webview`, the bridges keyed by
guest id) would need the same replacement in `electron/`, as
`offscreen-pages.mts` and `guest-kind.mts` are for `<din-page>`.
