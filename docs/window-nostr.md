# `window.nostr` on web pages

Browser tabs, installed web apps and nsites get a NIP-07 `window.nostr`
(`electron/nostr-preload.cjs`). It holds no keys: every call goes through
main, which reads the caller's origin from its frame, to the desktop's
signer (`NostrBridgeHost`), which decides, asks the user when it has to, and
signs. Din's own apps get theirs from `window.din` instead
([din/theme-and-account.md](din/theme-and-account.md)) and act as the
desktop's account.

## Din's account, and the accounts a site holds

`window.nostr`'s own methods act as the account signed in to Din, as they
always have: switching Din's account switches them. Pages aren't told: no
account-change event is widely used (nostr-login's `nlAuth` is about its own
logins, and Alby's `window.nostr.on('accountChanged')` is in few live
clients).
A client that wants to hold its accounts itself, and keep acting as one
while the user switches Din, feature-detects `connect` and uses the
additions. Their names follow NIP-46's `connect`.

```ts
/** Plain NIP-07, acting as one account. */
interface NostrSigner {
  getPublicKey(): Promise<string>
  signEvent(event: EventTemplate): Promise<NostrEvent>
  getRelays(): Promise<Record<string, { read: boolean; write: boolean }>>
  nip04: { encrypt(pubkey, plaintext): Promise<string>; decrypt(pubkey, ciphertext): Promise<string> }
  nip44: { encrypt(pubkey, plaintext): Promise<string>; decrypt(pubkey, ciphertext): Promise<string> }
  signPsbt(psbtHex: string): Promise<string>
}

/** What a site may ask to do without asking, when it connects. */
type Permission =
  | { method: 'signEvent'; kind: number }
  | { method: 'nip04.encrypt' | 'nip04.decrypt' | 'nip44.encrypt' | 'nip44.decrypt' }

interface ConnectOptions {
  permissions?: Permission[]
}

/** window.nostr: NIP-07 as Din's account, plus the accounts the site holds. */
interface NostrProvider extends NostrSigner {
  connect(options?: ConnectOptions): Promise<NostrSigner> // always asks
  getSigner(pubkey: string): Promise<NostrSigner>         // never asks
  disconnect(pubkey: string): Promise<void>               // never asks
}
```

```ts
if ('connect' in window.nostr) {
  const signer = await window.nostr.connect({                 // "Add account"
    permissions: [
      { method: 'signEvent', kind: 1 },                       // posts
      { method: 'signEvent', kind: 7 },                       // reactions
      { method: 'nip44.decrypt' },                            // reading DMs
    ],
  })
  save(await signer.getPublicKey())                           // answers at once
  const again = await window.nostr.getSigner(savedPubkey)     // on later loads
  await window.nostr.disconnect(savedPubkey)                  // "Sign out"
}
```

The provider's own **`getPublicKey()`** asks the first time a site wants
Din's account ([How Din asks](#how-din-asks)), and after that answers
unasked. A site **holds** an account once that account is connected to it:
by `getPublicKey()` while it was Din's, or by `connect()`. What a site may do
without asking is remembered per site **and per account**
(`src/lib/signerPermissions.ts`, kept with each account).

### Signers

`connect()` and `getSigner(pubkey)` resolve with a **signer**: an object with
NIP-07's methods that acts as one account.

- A signer's account is fixed for as long as it exists. It MUST NOT change
  when the provider's own account changes, or when the user switches
  accounts in the signing application.
- `signer.getPublicKey()` MUST resolve with that account's key, hex-encoded,
  without asking the user. It MUST still resolve after the site has been
  disconnected from the account, so the client can tell which account to
  drop. It is the only one of the signer's methods that may resolve then.
- Every other method of a signer MUST reject with `NotFoundError` once the
  site no longer holds the account. An implementation MAY ask the user
  before a call (a signature, a decryption), as it would for the provider's
  own methods.

### Methods

- **`connect(options?: ConnectOptions): Promise<NostrSigner>`** asks the
  user to give the site an account. It MUST ask, even if the site already
  holds accounts. It resolves with a signer for the chosen account, which
  the site now holds. Choosing an account the site already holds is not an
  error. It rejects with `NotAllowedError` if the user declines.
  `options.permissions` asks to be allowed some things without asking
  ([below](#permissions)); it rejects with `TypeError` if `options` isn't an
  object or `permissions` isn't an array.
- **`getSigner(pubkey: string): Promise<NostrSigner>`** MUST NOT ask the
  user. It resolves with a signer for `pubkey` if the site holds that
  account, and otherwise rejects with `NotFoundError`. It rejects with
  `TypeError` if `pubkey` isn't 64 hex characters (case-insensitive). A
  client keeps the keys it was given and calls this for each on load.
- **`disconnect(pubkey: string): Promise<void>`** MUST NOT ask the user. The
  site stops holding `pubkey`, and what it was allowed to do as that account
  without asking is forgotten, as when the user disconnects it in Din. It
  resolves whether or not the site held it, and rejects with `TypeError` for
  a malformed key. In Din, a site the user blocked stays blocked.

A provider that supports these MUST define all three.

Din's signer keeps these rules by building every signer in the preload
(`nostr-preload.cjs`) around the key main answered with: its
`getPublicKey()` never leaves the page.

### Permissions

A client that knows what it will do can say so when it connects, as NIP-46's
`perms` and NIP-55's `permissions` do, so the user isn't asked again for each
post or message. Each permission is an object naming the method as the
client will call it:

| Permission | Allows, without asking |
|---|---|
| `{ method: 'signEvent', kind: 1 }` | `signEvent` for events of that kind (one entry per kind) |
| `{ method: 'nip44.encrypt' }`, `{ method: 'nip44.decrypt' }` | NIP-44 encryption or decryption |
| `{ method: 'nip04.encrypt' }`, `{ method: 'nip04.decrypt' }` | NIP-04 encryption or decryption |

- Permissions are a request, not a grant. The provider SHOULD show them to
  the user after the account is chosen, and MUST let the user turn any of
  them off before connecting. Whatever the user leaves on is allowed for
  that site and that account. Anything they turn off is asked about each
  time, as if it had never been requested.
- The provider MUST ignore entries it doesn't grant ahead of time rather
  than reject the call, so a client asking for more still connects. Din
  ignores:
  - `signEvent` without a whole-number `kind` from 0 to 65535 (it would
    mean every kind);
  - `getPublicKey` and `getRelays`, which connecting already allows;
  - `signPsbt`, which is asked every time;
  - unknown methods, entries that aren't objects, and duplicates;
  - anything past the first 100 entries.
- `connect()` resolves the same way whatever the user allowed. A client
  finds out what it wasn't allowed when that call asks.

In Din the permissions are the connect prompt's second step: the account is
chosen first (Continue), then the request appears as a list in the style of
Android's and iOS's permission screens, grouped into signing (per kind) and
encrypted messages, each with a switch that starts on. A switch starts off
if this account already said no to that permission for this site. Connect
saves the rules into the account's grant for the site
(`src/lib/signerPermissions.ts`'s `requestedPermissions`). A switch left on
saves "allow". A switch turned off removes an earlier "allow" and keeps an
earlier "don't allow". Settings → Connected apps lists the rules afterward,
and each can be taken back there.

## Service workers

A site's service worker has the same provider as `self.nostr`: tabs',
installed web apps' and nsites' alike, from `nostr-preload.cjs` registered as
a service-worker preload too, its calls answered by the worker's own IPC in
main, which reads the origin from the worker's scope. It acts as its pages
do, so a worker can sign with every window of its site closed: it can
connect its site, ask for an account (`connect()`), use `getSigner(pubkey)`
for any account the site holds, and `disconnect(pubkey)`. What its site's remembered answers don't settle is
asked as a notification (below).

Din apps' workers get `self.nostr` from `din-app-worker-preload.cjs`
([din/background.md](din/background.md)), shaped like their
`window.nostr`.

## How Din asks

A question asked right after the user pressed something in the site's page
(main checks it, not just the page's word) is a dialog. Any other, a page
asking on load or from a background tab, a worker, a bunker client, is a
notification first: clicking it brings up the dialog, its Don't allow
button or dismissing it is a no. So a site can call `getPublicKey()` on load
without putting a dialog over itself, and nothing takes the screen while the
user is elsewhere. A no that wasn't remembered keeps the tab (or the site's
workers) from asking again until the page navigates or the user clicks in
one of the site's pages, and a site may ask at most 5 questions in 30
seconds.

## Errors

Rejections are `DOMException`s, so a client can tell them apart by `name`:

| `name` | Means | The client should |
|---|---|---|
| `NotFoundError` | The site doesn't hold that account (`getSigner`, or a signer's methods): never given, disconnected, or signed out of Din | Drop the account |
| `NotAllowedError` | The user (or what they remembered) said no, or Din won't ask now | Keep the account; only this failed |
| `TypeError` | A malformed call: a bad key, an event whose `pubkey` isn't the signer's | Fix the call |
