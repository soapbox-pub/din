# Project Overview

**Din is a social computer** — a web-native desktop environment (windows, taskbar, apps, login) built as a Vite + React 19 + TailwindCSS 4 + shadcn/ui app, hosted by a thin Electron shell. Users sign in with their Nostr account, and Din bridges that identity into every app on the desktop, storing data on Nostr relays and Blossom servers. **DinOS** is Din's flagship OS: a minimal NixOS system that boots straight into Din fullscreen (kernel → systemd → din-shell, Din's own compositor → Electron → Din). Din also runs windowed for development or as a plain web app in a browser. See `README.md` for full architecture, dev-loop tiers, and DinOS/Nix details.

## Commands

```sh
npm run dev         # Din in Electron with HMR (windowed + DevTools)
npm run dev:browser # Din in a plain browser with HMR (http://localhost:8080)
npm test            # type-check + lint + tests + build — THE validation script
npm run build       # build the web app into dist/
npm run os:build    # build the installable DinOS disk image
npm run os:run      # demo DinOS in a QEMU window
npm run perf:profile # headless performance run of the desktop (see Profiling)
npm run perf:memory # Din in real Electron: every process's memory, app load times
```

## Profiling (never in a shipped build)

Runtime instrumentation exists only in profiling builds, gated on the compile-time `VITE_PROFILE=1` (`src/lib/perfRuntime.ts`, installed by `src/lib/perfRuntimeInstall.ts`; `npm run build:profile` for a hand-driven build, whose console then has `__dinPerf.runtime()`). Keep new probes behind the same guard. `scripts/perf-profile.mjs` builds into `dist-perf/`, drives Din headless in Chromium over the DevTools protocol (boot, idle, launching apps, dragging and raising windows, the apps menu, an open/close leak tour) and writes `perf-reports/`; `--only <scenarios>`, `--skip-build`, `--cpu-profile`, `--offline`, `--no-blur` and `--gpu` are documented at the top of the script; `--only glass --gpu` is what Liquid glass costs every process and the GPU, a part of it at a time. It never publishes: every outbound EVENT gets a local OK. It measures the desktop's own work, in a browser where apps are iframes over http; what that can't see, processes and loading over Din's own schemes, `scripts/perf-memory.mjs` measures in real Electron on an Xvfb of its own, with a throwaway home: every process's memory (PSS), each app's cost and cold/warm/hot load times, what the desktop and each app use of a core left alone, everything open at once (`--label` and `--compare` for before and after, `--home` to boot repeatedly in one home, `--main-heap` and `--main-snapshot` for the main process's JS heap). The main process loads every `electron/` module at startup, so a library only one feature needs (Mail's IMAP and SMTP, Passwords' KeePass, the ad blocker's engine) is loaded where that feature first needs it, not imported at the top. An image is decoded whole wherever it's drawn, so a built-in app's icon (`/icons/apps/*.png`, 512px) goes on an `<img>` as `{...bundledIconProps(src)}` (`src/shared/iconSizes.ts`), which lets the browser take the 64, 128 or 256px copy that suits; after adding or changing an icon, run `node scripts/icon-sizes.mjs` (ImageMagick) and commit the copies, which `npm test` checks for. Measure before and after a performance change, on the same machine — headless rendering is software (SwiftShader), so frame times there overstate compositing cost on a real GPU.

## Technology Stack

- **React 19.x**: hooks, concurrent rendering, ref-as-prop
- **TailwindCSS 4.x**: utility-first styling
- **Vite**: dev server and production bundler
- **shadcn/ui**: unstyled accessible components on Radix UI + Tailwind (48+ components in `@/components/ui`)
- **Nostrify** (`@nostrify/react`): Nostr protocol framework
- **React Router**: client-side routing with `BrowserRouter` and automatic scroll-to-top
- **TanStack Query**: data fetching, caching, state
- **TypeScript**: type-safe JS. **Never use the `any` type.**

## Project Structure

- `/src/apps/` — the built-in apps (`din://<id>/`), each with `index.html`, `manifest.webmanifest`, `main.tsx` and its code; `/src/shared/` — code apps share (with each other or the desktop); `/src/sdk/` — `window.din` and its React pieces; `/src/widgets/` — the built-in desktop widgets (`widget://<id>/`), napplets that get only `window.napplet` (`docs/widgets.md`); `/src/platform/` — `GuestSurface`, the only code that knows `<webview>`.
- `/src/components/` — UI components. `ui/` holds shadcn/ui primitives; `auth/` holds login components (`LoginArea`, `AuthDialog`, `AccountSwitcher`).
- `/src/hooks/` — custom hooks. Discover the full set with `ls src/hooks/`. Key ones: `useNostr`, `useAuthor`, `useCurrentUser`, `useNostrPublish`, `useUploadFile`, `useAppContext`, `useTheme`, `useToast`, `useLoggedInAccounts`, `useLoginActions`, `useIsMobile`.
- `/src/pages/` — page components wired into React Router (`Index`, `NotFound`, `NIP19Page`).
- `/src/lib/` — utility functions and shared logic.
- `/src/contexts/` — React context providers (`AppContext`).
- `/src/test/` — testing utilities including the `TestApp` wrapper.
- `/public/` — static assets.
- `/electron/` — the Electron host: `main.mts`, `devtools-bridge.mts`, `userscripts.mts` (TypeScript run directly via Node's native type stripping in development; `npm run build` compiles it to gitignored `electron/*.mjs` via `scripts/build-electron.mjs`, which production runs so no process loads the stripper, without comments and in ASCII, since V8 keeps every loaded module's source, at two bytes a character once one is outside Latin-1. Erasable syntax only, checked by `tsconfig.electron.json`. A module that names a sibling file at runtime must use `path.extname(import.meta.filename)`, not a literal `.mts`), plus `preload.cjs` and the guest preloads (`nostr-preload.cjs` etc.) (sandboxed preloads can't be ESM/TS; plain CommonJS with JSDoc types) and `pty-host.py` (fs/pty/wifi bridges behind the Files, Terminal, and Settings apps).
- `/os/` — DinOS, the flagship OS: `flake.nix` (entry point; exposes the installable disk image as `./os#image` and the QEMU demo as `./os#vm`), `configuration.nix` (the whole OS: the din-shell compositor service + Electron launcher, targeting real hardware; QEMU-only accommodations live in its `vmVariant`), `packages.nix` (the Nix builds of Din, its compositor, din-fd and Electron, shared with `desktop-module.nix`, Din as a desktop on any NixOS, tried with `./os#desktop-vm`). The Nix build only sees **git-tracked** files — `git add` new files before `npm run os:build` — and pins npm deps via `npmDepsHash` in `packages.nix` (refresh it after dependency changes; see README).
- `App.tsx` — **already configured** with `QueryClientProvider`, `NostrProvider`, `UnheadProvider`, `AppProvider`, `NostrLoginProvider`. **Read before editing**; changes are rarely needed.
- `AppRouter.tsx` — React Router configuration. The catch-all `/:nip19` route handles all NIP-19 identifiers (see the `nip19-routing` skill).

**Always read an existing file before modifying it.** Never write over `App.tsx`, `AppRouter.tsx`, or `NostrProvider` without first reading their contents.

## The App Platform

Din has three layers, and each talks only to the one below it (`docs/README.md`):

- **Electron main** (`electron/`): the system. It answers IPC from the desktop alone (`assertShellSender`), plus the bridge ports the desktop grants apps.
- **The desktop** (`src/`, at `app://din`): the window manager, Dock, menu bar, signer, and Din's system UI (Settings, System Monitor, the Web Browser, Screenshot, the Installer). It reaches the system only through **`window.dinos`**, by way of its `src/lib/` wrappers (`getFsBridge()`, …).
- **Built-in apps** (`src/apps/<id>/`, at `din://<id>/`): each window its own webview and process, reaching anything outside itself only through **`window.din`** (`@/sdk`, `@/sdk/react`).

**Application code never uses Electron IPC.** `ipcRenderer`, `contextBridge` and the `electron` module belong to the preloads in `electron/` and nowhere in `src/`: desktop code uses `window.dinos`, app code uses `window.din`. To give either something new, add it the layered way: a handler in main (checking `assertShellSender`), a namespace on `window.dinos` in `electron/preload.cjs` with its typed wrapper in `src/lib/`, and, if apps need it, a `window.din` API that `DinAppFrame` answers (or a bridge permission in `electron/din-apps.mts` for a direct port, like `fs` and `pty`). Lint enforces the boundaries: `src/` can't import `electron`; `src/apps/`, `src/shared/` and `src/sdk/` can't reach the desktop's internals or `window.dinos`; only `src/platform/` knows `<webview>`.

**Read `docs/README.md` before working on app hosting, window chrome, `<webview>`, the preload bridges, or any built-in app**, and the `docs/din/` page for the area you're touching. A new or moved app follows `docs/building-an-app.md` and `docs/migrating-builtin-apps.md`; code shared by apps (or apps and the desktop) goes in `src/shared/`, and must work in both documents. The API's types are `src/sdk/din.d.ts`; keep the docs and types in step with each other and with the code.

### The `din` command

Anything a user can do on Din, the `din` command can do too, so the Assistant and scripts can do it for them (`docs/din-command.md`). **A new setting, Settings section, or user action ships its command in the same change**: a command in `src/lib/commands/` (a `settings` key for an `AppConfig` preference) that calls the same code the UI calls, never a copy of it. Share the logic the way right-click menus share their ⋯ menu's. `src/lib/commands/commands.test.ts` fails on a Settings section or `AppConfig` field with no command; an exception names its reason in `SECTION_AREAS` or `CONFIG_FIELDS_ELSEWHERE`. **A command does what it was asked, without asking again**: the Assistant runs it because the user asked for it, and a prompt in the way of that (sending a reply the user told it to send) defeats the point. Where the user should look something over before it goes (a message, a post, a payment), the command also offers to open the app's own window with it filled in (`din mail send|reply --compose` opens Mail's compose window), never a dialog showing it. `ctx.confirm` is only for what destroys the user's data or gives trust away (deleting, erasing, letting a port through the firewall).

## UI Components

Components in `@/components/ui` are unstyled, accessible primitives styled with Tailwind. They follow a consistent React 19 pattern: plain function components that type props via `React.ComponentProps<...>` and forward `ref` as a normal prop (no `React.forwardRef`), tag their root with a `data-slot` attribute, merge classes with the `cn()` utility, and define variants with `class-variance-authority`. Components built on Radix import from the unified `radix-ui` package (e.g. `import { Dialog as DialogPrimitive } from "radix-ui"`), not individual `@radix-ui/react-*` packages. When you need a specific component, list the directory (`ls src/components/ui/`) or import from `@/components/ui/<name>` — all common primitives are present (buttons, inputs, dialogs, dropdowns, forms, tables, etc.).

## System Prompt Management

The assistant's behavior is defined by this file (`AGENTS.md`). Edit it directly to change guidelines — updates take effect the next session. Specialized workflows live in `/.agents/skills/` as loadable skills, discoverable through the `skill` tool.

## Nostr Protocol Integration

**Load the `nostr-dev` skill before building or modifying any Nostr feature** (events, queries, publishing, profiles, login, custom kinds). It covers NIP/kind selection, kind ranges, tag and content design, the `useNostr`/`useAuthor`/`useNostrPublish` hooks, `LoginArea`, NIP-19 basics, and pointers to the specialized skills (`nostr-security`, `nip19-routing`, `file-uploads`, `nostr-encryption`, `nostr-relay-pools`).

Two rules that always apply, even without the skill loaded:

- **Security:** where nostrd is running (always on DinOS) the keys live there and Din only asks it to sign (`src/lib/nostrd.ts`, `electron/nostrd.mts`); elsewhere `nsec` keys live in plaintext `localStorage`, so XSS = permanent key theft. Even with nostrd, XSS can still sign as the user. Never use `dangerouslySetInnerHTML`/`innerHTML` with untrusted data, never relax the CSP, sanitize event-sourced URLs/CSS, and filter by `authors` on trust-sensitive queries (admin data, addressable/replaceable events). Full threat model: `nostr-security` skill.
- **NIP-19 routing:** all identifiers (`npub1`, `note1`, `naddr1`, …) route at the URL root (`/:nip19` → `src/pages/NIP19Page.tsx`); decode to hex before querying. Details: `nip19-routing` skill.

## App Configuration

The `AppProvider` manages global state (theme + NIP-65 relay list), persisted to local storage.

```ts
const defaultConfig: AppConfig = {
  theme: 'light',
  relayMetadata: {
    relays: [
      { url: 'wss://relay.ditto.pub', read: true, write: true },
      { url: 'wss://relay.primal.net', read: true, write: true },
      { url: 'wss://relay.damus.io', read: true, write: true },
    ],
    updatedAt: 0,
  },
};
```

### Relay Management

- **`NostrSync`** auto-loads the user's NIP-65 relay list on login and writes it into `AppContext`.
- **Automatic publishing** — updating the relay config publishes a new kind 10002 event when the user is logged in.
- A drop-in settings UI (`RelayListManager`) is available as the **`relay-management`** skill.

## Routing

Routes live in `AppRouter.tsx`. To add one:

1. Create the page component in `src/pages/`.
2. Import it in `AppRouter.tsx`.
3. Add the route **above** the catch-all `*` route:

```tsx
<Route path="/your-path" element={<YourComponent />} />
```

The router provides automatic scroll-to-top on navigation and a 404 `NotFound` page. The `/:nip19` route is already wired (see the `nip19-routing` skill).

## Design Standards

Designs should be polished and production-ready. Concrete rules:

- **Responsive** down to ~360px; test mobile, tablet, desktop.
- **WCAG 2.1 AA**: ≥ 4.5:1 contrast for body text, ≥ 3:1 for large text and UI elements. Full keyboard nav, ARIA labels, visible `focus-visible` rings.
- **8px grid** for spacing (Tailwind's 4-based scale). Don't sprinkle `p-[13px]`-style one-offs.
- **Typography hierarchy**: ≥ 18px body, ≥ 40px primary headlines. Prefer a modern sans (e.g. Inter) for UI and pair a display/serif for headings when personality is needed.
- **Depth**: soft shadows, gentle gradients, rounded corners (`rounded-lg` / `rounded-xl`). Avoid heavy drop shadows.
- **Motion**: lightweight, purposeful (hover, scroll reveals, transitions). Respect `prefers-reduced-motion` with Tailwind's `motion-safe:` / `motion-reduce:` variants.
- **Reusable components**: consistent variants and feedback states (`hover`, `focus-visible`, `active`, `disabled`, `aria-invalid`). Use `cn()` for conditional classes and `class-variance-authority` for variants (copy an existing `ui/` component as a template).
- **Custom over generic**: avoid template-looking headers — combine layered visuals, subtle motion, and brand colors. Generate custom images with available tools before reaching for stock.

### App Chrome

Mail is the model for an app's chrome, and Apple's Human Interface Guidelines settle what it doesn't. Build toolbars, sidebars, lists and searches from `src/shared/appChrome.tsx` (`Toolbar`, `ToolButton`, `ToolbarDivider`, `SidebarRow`, `SidebarHeading`, `SearchField`, `SegmentedControl`, `PillButton`, `StatusPill`, `StatusBar`) and `src/shared/appChromeStyles.ts` (`focusRing`, `toolIcon`, `sidebarRowClass`, `sidebarHeadingClass`, `listRowClass`, `glassPanel`) instead of hand-rolling them:

- Title bars are 48px (`h-12`), tabs or not, the desktop's own (Window's, for the Web Browser, System Monitor…) too. A sidebar's top is a `SidebarTitle`: the app's 24px icon and its name in the theme's title font.
- Toolbar buttons are round and 36px, with `size-4.5` glyphs at stroke 1.75; 28px in a row or field, 24px inside a sidebar row. Icons beside text are 18px (`size-4.5`), never 16px: Lucide's straight lines blur at 16.
- Beside a sidebar, content is a `ContentPane`: a solid clay panel inset from the window's frosted surface, with no border; while the window is maximized or snapped it runs to the edges that are the screen's, square there, and stays inset and rounded where it meets the sidebar, the title bar or the window beside it (`data-screen-right`, `data-screen-bottom`, `flushPane`), which the sidebar and title bar sit on with no border or tint of their own. A sidebar is one width in every app (`SIDEBAR_WIDTH` / `sidebarWidthClass`, 256px, room for the app's name and two buttons; where it can be dragged, that's where it starts and where a double-click brings it back), with no tint of its own. A sidebar's search and rows are inset 8px (`px-2`). The window is on a grid: a 48px title bar, then a 48px band for a toolbar or a sidebar's or list's search (`searchRow`), so an address bar, a location and a search field line up across windows side by side; a sidebar title's icon is centered on the rows' icons and a toolbar's first button (27px in). Rows never shrink in a flex column.
- Where things go, in every app: the title bar's part over the sidebar holds the app's icon and name (`SidebarTitle`), then the app's own actions (New, Refresh, its menu: the Assistant's, Messages', the App Store's) and the sidebar's toggle at their end, and its part over the content holds the content itself at its left (back, then the search or tabs, a tab strip's + after its tabs), then a spacer, then the window controls: never buttons pushed to the right beside the controls, and never a heading that repeats what the sidebar's chosen row already says. With no sidebar (or it hidden), the app's actions follow the search, as Mail's New message does. An app's search runs across its title bar over the content, as Mail's always has (Mail, the App Store, Settings, Contacts, Passwords), over the list and what's chosen in it alike, one width in every app (`titleSearch`, 288px), never stretched to fill the bar; the Assistant's and Messages', which filter their conversations, stay at their sidebar's or list's top. A desktop-drawn window's title regions are the desktop's `WindowDragRegion` (pass it to `SidebarTitle` as `region`), or they don't drag it. An app's sections are rows in its sidebar, never tabs in its title bar. Lay a window's content out by its own width, never the screen's: a desktop-drawn app's viewport is the whole screen, so use container queries (`@2xl:` and up; `ContentPane` is a container), not `sm:`/`lg:` breakpoints, except for dialogs, which are sized to the screen.
- Sidebar rows are 32px with 14px text and the icon in the accent (`text-ink-accent`, the primary pulled toward the text so it reads on glass, never raw `text-primary`), 2px apart; headings are 12px semibold, not uppercase. Menu rows are 28px with 14px text.
- What's chosen (a selected sidebar row or list row) is tinted with the theme's primary (`bg-selected`), a list's turning neutral once its pane loses focus; what's merely hovered stays neutral. Never fill a row with solid `bg-primary`.
- Hover is `bg-foreground/5` for rows and `bg-foreground/[0.07]` for buttons; keyboard focus is `ring-2 ring-ring/60`.
- Buttons and search fields are capsules. Menus and popovers are 12px around 8px items, dialogs and windows 16px, cards in a window 12px.
- What floats over the desktop (menus, popovers, notifications, toasts, readouts, the menu bar's panels, a glass widget's pane; the Dock's Modern backdrop and the taskbar too, as `bar-glass`, which keeps their own look under Frosted) is glass tinted with the theme (`glass-surface`, or `glassPanel`), made of what Settings → Themes says (`--glass-material`: liquid, saturated and lit, its rim bending what's behind it, `src/shared/liquidGlass.ts`; the light on it following the pointer, as on tabs and search fields (`glass-control`); frosted; or solid), never styled one by one; a window's frame (title bar and sidebar) is the same material (`window-glass`, without the lens, which halves drag frame rates), its content pane solid, easing to the menu-bar strip's near-opaque surface while maximized or snapped. The menu bar is a shadow over the wallpaper, never a solid strip, until windows under it (maximized, or snapped along the top) cover its whole width; then the whole bar takes one window's title bar look (the one on top), never a patchwork of each window's, and the shadow fades out with the window's 250ms animation so the strip lies on the wallpaper as the title bar does. Every menu is Din's own: a web page's and a text field's right-click menus are drawn by the desktop (`electron/menus.mts`), never popped up natively. The menu bar's panels are built from `src/components/desktop/trayPanel.ts`: a heading, parts set apart by inset hairlines (never rules across the panel), rows, and clay tokens.
- Din's icons are clay, and its controls are shaped to match: buttons, switches' knobs, a segmented control's chosen segment and the content panel have soft volume (`clay`), and a primary button is a flat lump of the theme's primary (`bg-pigment clay-pigment`), never a glossy gradient. A segmented control is a capsule whose chosen segment is raised, lighter than its track in either scheme. The theme is pigment worked into these surfaces (`--selected`, `--window`, `--glass` in `src/index.css`, derived from whatever colors the theme has), never hard-coded colors painted on top.

### Windows, Not Dialogs

Din is a desktop with real windows; use them. **A modal dialog is for a quick question that has to be answered before anything else happens** — confirming a delete, naming a file, a password prompt — and little else. Anything bigger — a flow with steps or a list to browse, a form to fill in, something that waits on another window (signing in in the browser) or that the user may want to keep open while they look elsewhere — **opens a window of its own**, not a dialog. A desktop dialog covers every window on the screen and blocks the whole desktop; one in an app blocks its window. Either way the user can't move it aside, look something up, copy from another app, or even take a screenshot of part of the screen. **Never show something for the user to approve in a dialog** (a message, a post, a form's contents): open the window where it's made, filled in, so they can change it and act on it there.

- **Every such window is a `PanelWindow`** (`src/shared/panelWindow.tsx`), App Info's design after macOS's panels: a 48px title bar with the window's icon and name, the content on an inset, rounded pane in a centered column of `PanelGroup`s (rows parted by inset hairlines: `PanelRow` with its control at its end, `PanelField` with a field under its label, `PanelNavRow` to a page of its own, `PanelHero` for a panel about one thing, `PanelNote` under a group), and its `PanelButton`s along the pane's foot, Cancel then the default one last. Never hand-roll a window's frame. An app that looks like Windows (the office suite) passes `look="windows"`, which dresses the same parts as a Windows 7 dialog.
- **It's a child window** of the window it's opened from: centered over it, above it, minimized and closed with it, under the same Dock tile (`docs/din/lifecycle.md`, "Child windows").
- In an app: `openChildWindow({ window: 'settings', … }, size)` from `src/shared/childWindows.ts` (`launchChildWindow` to hand it files), which opens a window of the app itself as a popup, even for a single-instance app; the windows talk over `childChannel(name)` (Servers' and Virtual Machines' are models). A document's dialog (its Format Cells, Image Size, Find and Replace) is a child window on a line private to that document's window (`useChildLine` / `useParentLine`): the office suite's go through `src/shared/office/officeWindows.ts`, and the creative apps' through `DialogWindow` (`src/shared/dialogWindows.ts`), which opens the window while it's mounted and hands back `onOk`, `onCancel` and `onPreview` as the dialog's handlers had them. Quick questions (a confirmation, a name, one number) stay in-window dialogs.
- From the desktop's own UI (Settings, System Monitor, …): add a hidden app in `src/lib/apps.ts` with `dockAs` its parent (and `singleInstance` with an `at` nonce in its params when reopening it should restart it, as `src/shared/assistant/providerWindow.ts` does), drawn as a `PanelWindow` with the desktop's `WindowDragRegion` and `WindowControls` and `useOwnWindowHeader()`, and opened with `useOpenChildWindow()(id, params)`; add it to `NOT_RESTORED` in `src/lib/windowSession.ts` if it shouldn't come back after a restart. An app opens the same window with `window.open(appLink(id, params))`.
- Settings, or any app, may have more than one window when that's what the task needs.

### Right-Click Menus

Din is a desktop, and desktop users right-click. **Don't neglect the context menu.** Anything a user can act on (list rows, sidebar entries, cards, tiles, tabs, files, conversations, items in a playlist or history) should open a right-click menu with the same actions its ⋯ button, toolbar, or hover buttons offer. If you add a ⋯ (`MoreHorizontal`) menu or hover-only actions to an item, add the matching right-click menu in the same change, and when building a new list or app, look for the places a user would right-click and give them something there.

- Use `ContextMenu` from `@/components/ui/context-menu` with `<ContextMenuTrigger asChild>` around the existing element (`src/shared/TabContextMenu.tsx` and `src/components/desktop/apps/files/Sidebar.tsx` are good models). A component used as the trigger must spread its extra props and accept `ref` onto its root.
- Mirror the ⋯ menu's items, labels, icons, and order, and destructive items keep `variant="destructive"` and their confirmation. Share the action code between both menus instead of duplicating it.
- Right-click on a row acts on that row, not on whatever is selected, unless the row is part of a multi-selection.
- An item that starts inline editing (Rename) must stop the closing menu from returning focus to the trigger (`onCloseAutoFocus` → `preventDefault()`), or the field blurs and saves immediately.
- Leave text fields, editors, and web content their native menu (cut/copy/paste/spellcheck); disable the trigger while an item is being edited.

### Loading and Empty States

**Use skeletons** for structured content (feeds, profiles, forms). **Use spinners** only for buttons or short operations.

```tsx
<Card>
  <CardHeader>
    <div className="flex items-center space-x-3">
      <Skeleton className="h-10 w-10 rounded-full" />
      <div className="space-y-1">
        <Skeleton className="h-4 w-24" />
        <Skeleton className="h-3 w-16" />
      </div>
    </div>
  </CardHeader>
  <CardContent>
    <div className="space-y-2">
      <Skeleton className="h-4 w-full" />
      <Skeleton className="h-4 w-4/5" />
    </div>
  </CardContent>
</Card>
```

For empty results, show a minimalist empty state in a `border-dashed` card:

```tsx
<Card className="border-dashed">
  <CardContent className="py-12 px-8 text-center">
    <p className="text-muted-foreground max-w-sm mx-auto">
      No results found. Try checking your relay connections or wait a moment for content to load.
    </p>
  </CardContent>
</Card>
```

For font installation, color-scheme changes, light/dark theming, or the `isolate` + negative-z-index gotcha, load the **`theming`** skill.

## Writing Tests vs. Running Tests

**Running the existing test script — always do it.** After any code change, run the project's test/validation script. **Your task is not complete until it passes.** The script typically covers TypeScript compilation, ESLint, and existing tests.

**Writing new test files — don't, unless the user asks.** If the user explicitly requests tests, describes a bug to diagnose with a test, or reports that a problem persists after a fix, load the **`testing`** skill for the project's Vitest + `TestApp` setup and policy.

## Validating Your Changes

**Your task is not finished until the code type-checks and builds without errors.** In priority order:

1. **Type check** (required)
2. **Build/compile** (required)
3. **Lint** (recommended; fix anything critical)
4. **Run tests** (if available)
5. **Git commit** (required)

### Using Git

Use `git status` / `git diff` to review changes and `git log` to learn project conventions.

**Multiple agents often work in this repository at the same time.** The working tree is shared, so at any moment it may contain other agents' in-flight changes — including files that don't yet type-check, compile, or make sense. Treat anything you didn't edit as someone else's live work:

- **Never run commands that touch files you didn't edit.** In particular **NEVER use `git stash`** (or `git stash pop`) — it rips every agent's uncommitted work out of the tree and interrupts them. Same for `git add -A` / `git add .`, `git reset`, `git checkout .`, `git clean`, and branch switches: they sweep up or destroy others' in-flight work.
- **Stage only your own files by name** (`git add path/to/file1 path/to/file2`) and commit just those. Don't attribute, fix, revert, or commit changes you didn't make — even if they look broken or unfinished.
- If you must undo one of *your own* edits, scope it to that exact file (`git checkout -- path/to/your/file`), never a whole directory or the tree.

**A red `npm test` may not be your fault.** Because another agent may have left the tree mid-edit, a full validation run can fail on files you never touched. Still run it, but also validate your files in isolation (e.g. `npx eslint <your-file>`, or type-check and read the errors for *your* paths). If the only failures are in files you didn't edit, say so plainly and commit your scoped changes anyway — don't fix the other agent's work to force a green run.

**Always commit when you are finished.** Non-negotiable — every completed task ends with a commit of your own files. Don't wait for the user to ask.

**A commit that fixes a security issue says so** with a `Security: low|medium|high|critical` trailer in its message, so DinOS systems behind `main` tell their users it's waiting (README, "Din on NixOS"); one found later to have fixed one is flagged by a new commit with `Security-Fix: <commit>` and its own `Security:`.
