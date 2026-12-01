---
name: servers
description: Run services that keep running on this computer (a photo library, a media server, Nextcloud, a Nostr relay, a Bitcoin node, a website, a bot) as servers in Din's Servers app, with `din servers`. Servers are Umbrel apps, installed from app stores (git repositories added by https:// or nostr:// address, Umbrel's to begin with) or run from a folder with umbrel-app.yml and docker-compose.yml; rootless Podman runs them, starting with the computer. Use when the user wants to host, self-host or run something "as a server", or asks about their servers or the app stores.
---

# Servers

Din's Servers app runs services on this computer that keep going with Din
closed and start when the computer does. `din servers` does everything it
does: `din help servers` lists the commands, `din help servers <command>`
gives a command's arguments.

A **server is an Umbrel app**: a folder with `umbrel-app.yml` (its name,
version, port…) and `docker-compose.yml`, and whatever else the app brings
(`exports.sh`, `hooks/`, `*.template` files, `data/`). Din runs them the way
umbrelOS does, so what runs on an Umbrel runs here, and a server written
here runs on an Umbrel. In what you tell the user, they're servers; say
Umbrel only where it matters (an app store's format).

## Installing one from a store

Look in the stores first: most things people self-host are there already.

```sh
din servers search photos                 # store-id/app-id, name, tagline
din servers app immich                    # what it is, what it needs, its sign-in
din servers install immich                # copies it in and brings it up
din servers show immich                   # state, address, sign-in, errors
```

`install` returns once it's copied; pulling images can take minutes (`show`
says `Installing…`, then `Running`). Tell the user its address and sign-in
(`show` has both) once it's up. An app that needs another (`Needs:`) wants
that installed first. One that's installed already can be installed again
with `--copy` where the app allows it (`din servers app` says): each copy
is a server of its own, its id the app's with `-2`, `-3`.

Stores: `din servers stores` (a list, in order; Umbrel's,
`https://github.com/getumbrel/umbrel-apps.git`, alone until the user
changes it), `add-store <url>` (a git repository in Umbrel's app store
format, with `umbrel-app-store.yml`; `https://…` or
`nostr://npub…/relay/repo`), `remove-store` (any of them, Umbrel's too),
`refresh`. Add or remove a store only when the user asks for it.

## Updates

A server installed from a store stays linked to it: `din servers list`
shows `update to <version>` when the store has another, and `din servers
update <id>` installs it (its files replaced with the store's, never
`data/`; its images pulled; its update hooks run). If its files were changed
since it was installed, `update` refuses: `--replace-changes` overwrites
them, or `din servers detach <id>` unlinks it from the store so the changes
stay and it gets no more updates. For a detached or local server, `update`
pulls its images again.

## Making one

When no store has it, write an Umbrel app in a folder of its own, in the
user's projects (ask where if it isn't clear, e.g. `~/Projects/<name>`),
then add it. It runs where it is, so editing the folder and restarting it
is how it changes:

```sh
din servers add ~/Projects/my-relay       # it must have umbrel-app.yml
din servers restart my-relay              # after changing its files
```

`umbrel-app.yml`, the fields Din uses:

```yaml
manifestVersion: 1
id: my-relay            # lowercase letters, digits and -; its server's id
name: My Relay
tagline: A Nostr relay for my friends
category: social        # files, media, networking, social, developer, automation, finance, bitcoin, ai
version: "1.0.0"
port: 8470              # where it's opened on this computer: pick one 8100 and up that nothing uses
description: >-
  What it is, for the Servers app.
icon: icon.svg          # an https:// URL, or a picture in the folder
defaultUsername: ""     # shown to the user, if the app has a default sign-in
defaultPassword: ""
deterministicPassword: false   # true: the user signs in with $APP_PASSWORD, which Din shows them
dependencies: []
```

`docker-compose.yml`, as Umbrel's apps write it:

```yaml
version: "3.7"
services:
  app_proxy:                  # not a container: says which service the port opens
    environment:
      APP_HOST: my-relay_web_1   # <id>_<service>_1
      APP_PORT: 8080             # its port inside the container
  web:
    image: docker.io/scsibug/nostr-rs-relay:0.9.0
    restart: on-failure
    user: "1000:1000"          # runs as the user, so what it writes in data/ is theirs
    volumes:
      - ${APP_DATA_DIR}/data/db:/usr/src/app/db
    environment:
      SECRET: ${APP_SEED}
```

- **Images by their full name** with a tag (`docker.io/library/postgres:16`);
  Din adds `docker.io/` where it's missing, but say it.
- **Keep data in `${APP_DATA_DIR}/data/…`**, bind-mounted: removing a store
  server sends the folder to the Trash; backing it up is copying the folder.
- **Secrets**: `${APP_SEED}` and `${APP_PASSWORD}` are per-server secrets
  Din derives; for more, `exports.sh` can
  `export APP_MY_RELAY_KEY=$(derive_entropy "env-${app_entropy_identifier}-KEY")`.
  Never write a secret into a file or tell it in chat unless the user asks.
- **Containers reach each other** by their names (`my-relay_db_1`) on
  Umbrel's network, `umbrel_main_network` (10.21.0.0/16). Don't publish
  `ports:` for anything but what has to be reached other than by web page:
  the `app_proxy` target is published at `port` already.
- Other variables Din sets: `APP_ID`, `APP_DATA_DIR`, `APP_PROXY_PORT`,
  `UMBREL_ROOT`, `DEVICE_HOSTNAME`, `DEVICE_DOMAIN_NAME` (`localhost`),
  `NETWORK_IP`, `GATEWAY_IP`. Hooks (`hooks/pre-start` etc.) run with them,
  in a sandbox: they see only the server's own folder (at its real path),
  run as its root with the containers' uid mapping (so `chown 1000:1000` is
  the user, as on Umbrel), and get bash, coreutils, sed, grep, awk, jq, yq,
  curl, `docker` and `"${UMBREL_ROOT}/scripts/app" compose <id> …`. Their
  `docker` reaches only the server's own containers, and new ones that ask
  for no more than an unapproved compose file could (no folders outside its
  own, no privileges, ports on 127.0.0.1); anything else is refused with a
  message saying why. `exports.sh` runs read-only, with no network. Prefer
  compose, templates and committed `data/` folders to hooks.

## What needs approving

Before a server starts, Din reads its compose file and lists what a server
doesn't get unasked: `privileged`, `cap_add` beyond the defaults, host
network/pid/ipc, `devices`, `security_opt` that turns protection off, and
folders outside its own (the user's Downloads, say). `din servers start`
refuses until the user allows them; `din servers approve <id>` asks them on
screen. Avoid needing it where you can, tell the user why where you can't,
and never work around it (with `podman run` by hand, say).

## Running it

```sh
din servers list                 # id, name, state, address, updates
din servers show <id>            # everything, with the error if it failed
din servers logs <id> [--service db] [--tail 500]
din servers stats <id>
din servers stop|start|restart <id>
din servers set <id> autostart off
din servers set <id> name "Family Photos"
din servers open <id>            # its page in the Web Browser
din servers remove <id>          # asks on screen; a folder of the user's stays
```

States: `starting` (pulling images can take minutes), `running`, `degraded`
(some containers stopped or unhealthy), `failed` (`show` and `logs` say
why), `stopped`.

Podman runs them rootless as the user, each a compose project named by its
id under the user's systemd (`din-server-<id>.service`), so `podman ps`,
`podman logs <id>_<service>_1` and `journalctl --user -u din-server-<id>`
work. Its folder is `din servers show`'s; store servers are in
`~/.local/share/din/servers/app-data/`. The compose file Din runs (its own,
patched as Umbrel patches it) is in `~/.local/state/din/servers/<id>/`.

## Reaching it

Servers are reachable from this computer only, at `http://localhost:<port>`.
Don't offer to open them to the network or the internet: that isn't
supported yet.

## The computer staying up

Servers start at boot and run with nobody signed in. A laptop still sleeps
when its lid closes, unless `din power lid plugged-in` (or `keep-running`)
says otherwise: suggest it to a user hosting on a laptop, and say it'll run
warm in a bag. `din servers status` shows whether servers can run here; if
Podman's missing, `din features install containers`.
