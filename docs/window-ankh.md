# Ankh accounts, and `window.ankh` on web pages

[Ankh](https://github.com/ankh-protocol/ankh) accounts stand beside Nostr's.
Neither knows of the other: one of each may be signed in at once, and
whatever Din does with the Nostr account it does as before. The desktop shows
the one that the user picked last where it can show only one
(`src/lib/frontProtocol.ts`).

## Where the keys are

**nostrd** keeps them where it runs, which is always on DinOS, through its
`ankh_*` methods. The secret can't be read back by Din or anything the user
runs. nostrd has no network, so Din does what needs one.

**Elsewhere** (Windows, macOS, other Linux systems) Din's main process does
(`electron/ankh-local.mts`), in `ankh.json` in its data folder, sealed with
the login keyring (`electron/sealing.mts`). Without a keyring it refuses to
keep an account: an Ankh secret is never written in plain text. This is
weaker than nostrd. On Windows and Linux, another program running as the user
can ask the same keyring; a signing key made for the computer
(`ankh-key:`) can be revoked, which a secret can't, so sign-in suggests one
there. If nostrd turns up later, the accounts move into it and the file goes.

Either way the desktop's page never has a key, except a new account's secret
while the user saves it. It asks for operations over `window.dinos.ankh`
(`src/lib/ankh.ts`), and the library runs in a thread of its own
(`electron/ankh-worker.mts`), as a root's signature takes seconds.
In a plain browser (`npm run dev:browser`) there are no Ankh accounts.

An account's key signs for 90 days and is renewed before that while Din runs
(`electron/ankh-engine.mts`), at the account's own relays. A key that was
revoked elsewhere stays revoked: signing in again makes another.

## `window.ankh`

Browser tabs (not private ones), installed web apps and nsites get
`window.ankh`, and their service workers `self.ankh`, as Ankh's
specification has it (`spec/14-signers.md`, §5.2):

```ts
const { signer } = window.ankh
const { identity } = await signer({ method: 'connect', params: { permissions, definitions } })
const record = await signer({ method: 'sign', params: { identity, record, definition } })
```

Din has `connect`, `disconnect`, `sign`, `decrypt` and `derive`, and for an
account with a [Nostr key](#the-nostr-key) the optional `nostr-key`, `nostr-sign` and
`nostr-nip44-`/`nostr-nip04-` `encrypt` and `decrypt`; not `issue` or
`revoke`. Failures reject with an `Error` that has a `code`, and with
`key-changed` a `key`.

A call goes as `window.nostr`'s does: the preload
(`electron/ankh-preload.cjs`) → main, which reads the origin from the frame
or the worker's scope (`electron/ankh-provider.mts`) → the desktop, which
decides (`src/lib/ankhSigner/service.ts`) and asks the user
(`AnkhBridgeHost`, `AnkhPrompt`) → whatever keeps the account. An iframe gets
no signer.

- **`connect` takes a click.** It's refused if the user hadn't just pressed
  something in the page, so a worker can't connect either. The user picks the
  account, and which of the permissions asked for to allow.
- **Everything else asks**, unless a rule has the answer: in a dialog after a
  click, otherwise in a notification first, and with the same limits as
  [`window.nostr`](window-nostr.md#how-din-asks).
- **Rules** are per site and account (`src/lib/ankhSigner/sites.ts`), on this
  computer only. Settings → Connected apps and `din ankh sites` list them.
  What the user refused for good stays refused if the site disconnects and
  connects again. Removing an account forgets what every site had of it.
- **`nostr-sign` is judged as `window.nostr`'s events are**: kinds whose tags
  decide their reach are remembered by that
  ([there](window-nostr.md#kinds-scoped-by-their-tags)), and one that would
  wipe out most of a list is always asked about.
- **Asked about every time**, whatever was remembered
  (`src/lib/ankhSigner/guards.ts`): deleting everything by the Nostr key
  (NIP-62), changing or deleting a wallet, a deletion that may be of one, and
  decrypting a message that holds the secret of a wallet or an account.

### The Nostr key

What the `nostr-` methods answer as is the key that comes with the account's
secret, or one of the user's own Nostr accounts if they chose it: in the
account menu (Nostr on sites) or with `din ankh nostr <account> <npub|own>`.
The choice (`src/lib/ankhSigner/nostrKey.ts`) is on this computer only, and
nothing of it is published. An account with only a signing key here has a
Nostr key once one is chosen.

- The Nostr account's own signer does the work: nostrd, a bunker, or whatever
  it's signed in with. If it isn't here, the site gets `unavailable`, and
  never the account's own key instead.
- Changing it forgets what every site was allowed with the `nostr-` methods
  for that account. What was refused for good stays refused. A question that
  was open fails with `key-changed`.
- Questions name the Nostr account where it was chosen.
