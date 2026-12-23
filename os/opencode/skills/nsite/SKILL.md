---
name: nsite
description: Publish, deploy or host a static website on Nostr as an nsite (NIP-5A) with `din nsite`, and check or debug one (kinds 15128, 35128 and 5128, Blossom, gateways like nsite.lol). Use when the user wants a site, a built web app or docs published, or asks why an nsite doesn't show.
---

# Publishing an nsite

An nsite is a static website addressed by a Nostr pubkey
([NIP-5A](https://github.com/nostr-protocol/nips/blob/master/5A.md)): one
manifest event on relays maps each path to a sha256 hash, and the files
live on Blossom servers. Gateways serve it (`https://<npub>.nsite.lol/`), and
Din opens it at its `nsite://` address.

`din nsite` publishes one, signed through Din as the signed-in account, or
as any other account signed in to Din with `--as <npub, name or NIP-05>`
(`din nostr accounts` lists them), so there's no key to set up. Don't
install nsyte, use `ngit nsite`, or read an nsec out of anywhere for it; if
the account isn't signed in to Din, ask the user to add it there.

```sh
npm run build                                    # din nsite builds nothing
din nsite publish dist --dry-run                 # what would go, and the manifest
din nsite publish dist --title "My site"         # the account's root site
din nsite publish dist --name docs --fallback /index.html --snapshot
din nsite list                                   # the account's sites
din nsite publish dist --name blog --as "Team Soapbox"   # as another account
din nsite list "Team Soapbox"                    # that account's sites
din nsite show --name docs                       # one's files and tags
```

- **Ask which site before publishing.** Without `--name` it's the account's
  root site (kind 15128, one per account), and publishing **replaces
  whatever root site they have**. `--name <d>` (1–13 of `a-z0-9-`) is a
  named site (kind 35128), one of many beside it. `din nsite list` shows
  what's there.
- Pass the **build output**, not the source tree. Every file in it is
  published, whatever its name (`_redirects`, `CNAME`), except dotfiles
  (`.well-known` is kept), `node_modules` and what a `.nsiteignore` (gitignore
  patterns, in the folder or where the command runs) leaves out. A single-page
  app wants `--fallback /index.html`, published as its `/404.html`, so its
  routes load. Ship a favicon in it.
- `--title`, `--description`, `--source` (an `https://` or `nostr://` git
  URL) and `--app <naddr>` are its tags; `--tag name=value` adds others.
- It uploads to the account's Blossom servers and publishes to its write
  relays; `--server` and `--relay` (each repeatable) use others instead.
  With `--as`, they're that account's own lists (kinds 10002 and 10063),
  else the signed-in account's relays and Din's default servers.
  It never publishes the account's relay or server lists. nsyte's
  `.nsite/config.json` is read when there (`--no-config` to leave it out).
- The first publish of a folder to a site asks the user on screen; publishing
  that folder there again doesn't. An unchanged site isn't signed again,
  only sent to the relays again.
- After a failure, run the same command again: files the servers have are
  skipped. Nothing is published unless every file is on some server.
- `--json` gives `changed`, `uploaded`, `problems` (servers that refused
  files), `relayAnswers` (what each relay said: at least one took it) and the
  `url`. `din nsite snapshot` keeps the version that's up at an address of its
  own; `din nsite delete --name <d>` asks relays to delete one. Both take
  `--as` too.

## When a site doesn't show

Check each link in turn; don't trust "published":

1. **The manifest is on the relays**, the new one: `din nsite show --name docs
   --relay wss://<relay>` for each relay. A relay that refused it (a
   proof-of-work relay, say: see `relayAnswers`) keeps serving the old one.
2. **The files are on a server**, unredirected:
   `curl -s -o /dev/null -w '%{http_code}\n' https://<server>/<sha256>`.
3. **The gateway**: nsite.lol caches for an hour, so straight after publishing
   it can serve the previous version with a 200. Compare with another gateway
   before concluding anything is wrong:
   `for g in nsite.lol nosto.re nsite.cloud; do curl -sL https://<host>.$g/ | sha256sum; done`.

`<host>` is the site's address: the npub for a root site, or the 50-character
base36 pubkey with the name after it for a named one (`din nsite show` gives
both URLs). Gateways serve only NIP-5A manifests, not the old kind 34128
events old nsyte versions published.
