---
name: servers
description: Run services that keep running on this computer (a photo library, a media server, Nextcloud, a Nostr relay, a Bitcoin node, a website, a bot) as servers in Din's Servers app, with `din servers`. Servers are plain compose files published on Nostr (NIP-82 apps with a compose file asset), Umbrel apps from app stores (git repositories added by https:// or nostr:// address, Umbrel's to begin with), or a compose file of the user's own; rootless Podman runs them, starting with the computer. Use when the user wants to host, self-host or run something "as a server", publish a server app, or asks about their servers or the app stores.
---

# Servers

Din's Servers app runs services on this computer that keep going with Din
closed and start when the computer does. `din servers` does everything it
does: `din help servers` lists the commands, `din help servers <command>`
gives a command's arguments.

A **server is a compose file or an Umbrel app**:

- A plain **compose file**, published on Nostr as a NIP-82 app (its release
  names a compose file asset, `m application/vnd.docker.compose.file+yaml`,
  every image named by its digest), or one of the user's own, run where it
  is. Nothing in
  it is Din's own; Din reads standard compose by a few conventions (below).
- An **Umbrel app**: a folder with `umbrel-app.yml` (its name, version,
  port…) and `docker-compose.yml`, and whatever else the app brings
  (`exports.sh`, `hooks/`, `*.template` files, `data/`), from an app store
  only. Din runs them the way umbrelOS does.

In what you tell the user, they're servers; say Umbrel or Nostr only where
it matters (where one came from).

## Installing one

Look first: most things people self-host are on Nostr or in the stores.

```sh
din servers search photos                 # naddr1… or store-id/app-id, name, tagline
din servers search npub1…                 # every server app a publisher publishes
din servers app immich                    # what it is, what it needs, its sign-in
din servers install naddr1…               # from Nostr: its file checked against the signed hash
din servers install immich                # from a store: copies it in and brings it up
din servers show immich                   # state, address, sign-in, settings, errors
```

Search lists the server apps on Nostr by Din's publishers, the user and the
people they follow, then the stores'; an `naddr1…` installs anyone's. A
server app that needs settings (`show` lists them, `(required)`) waits,
stopped, until they're set:

```sh
din servers setting hello GREETING "Hello there" --start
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

A server from Nostr follows its publisher: `din servers list` shows
`update to <version>` when they publish a newer release, and `din servers
update <id>` installs it (its compose file replaced; its volumes, secrets
and settings kept). A server installed from a store stays linked to it:
`list` shows the store's new version the same way, and `update` installs it (its files replaced with the store's, never
`data/`; its images pulled; its update hooks run). If its files were changed
since it was installed, `update` refuses: `--replace-changes` overwrites
them, or `din servers detach <id>` unlinks it from the store so the changes
stay and it gets no more updates. For a detached or local server, `update`
pulls its images again.

## Making one

When nothing has it, write a plain compose file in a folder of its own, in
the user's projects (ask where if it isn't clear, e.g. `~/Projects/<name>`),
then add it. The server is the file, run where it is, and its folder is
where its relative paths are, as compose has it; editing the file and
restarting it is how it changes:

```sh
din servers add ~/Projects/my-relay/compose.yaml
din servers add ~/Projects/my-relay       # the same: a folder means its compose.yaml (or compose.yml, docker-compose.yml)
din servers restart my-relay              # after changing its files
```

Its id is the file's name (`relay.yml` is `relay`), or its folder's for a
standard name like `compose.yaml`.

Din reads standard compose, by these conventions:

```yaml
services:
  relay:
    image: docker.io/scsibug/nostr-rs-relay@sha256:…   # by digest, to publish it
    ports:
      - name: web               # the port its page is on (else app_protocol: http, else the first)
        target: 8080
        published: "8470"       # a preference: Din picks another if it's taken
        app_protocol: http
    environment:
      RELAY_NAME: ${RELAY_NAME:?Relay name}   # a setting the user must fill in (its label)
      CONTACT: ${CONTACT:-}                   # an optional one, with a default
    secrets: [admin_key]        # at /run/secrets/admin_key
    volumes:
      - db:/usr/src/app/db      # a named volume: a folder of the server's, kept and backed up with it
    configs:
      - source: config
        target: /usr/src/app/config.toml
configs:
  config:
    content: |                  # inline, interpolated: in place of template files
      [info]
      name = "${RELAY_NAME:?Relay name}"
secrets:
  admin_key:
    environment: ADMIN_KEY      # Din makes it once, at random, and keeps it
volumes:
  db: {}
```

- **Ports** are on 127.0.0.1, at a port Din keeps for each; don't rely on
  `published`. Its services reach each other by their service names, inside
  its own network.
- **Never put a secret in the file**: a secret from `environment:` is made
  by Din (the server's page shows it, and `din servers show <id> --secrets`;
  use one for a password the user signs in with); a setting is the user's.
- **What it's called**: a top-level `x-metadata` block says what the app
  is, its fields named after a NIP-82 app's tags:

  ```yaml
  x-metadata:
    name: My Relay
    summary: A Nostr relay for my friends
    description: |
      What it is, for the Servers app.
    icon: icon.svg            # a path in the folder, or https
    images: [screenshots/1.png]
    categories: [social]
    url: https://…
    repository: https://…
    license: MIT
  ```

  Without a `name` there, the app is called by compose's `name:` (the
  project's id, lowercase), then the file's name (its folder's, for
  `compose.yaml`); without an `icon`, it has none.
- **Paths**: relative paths (`./data:/data`, `build: .`) are the file's folder's.
  For data, prefer named volumes, which Din keeps with the server.
- **One file**: a server app is its compose file alone (no files beside it
  once published), so configuration goes in `configs: content:`.

### Publishing one on Nostr

Only when the user asks. `din servers publish` signs as the signed-in user
and asks them on screen first:

```sh
din servers publish ~/Projects/my-relay/compose.yaml --version 1.0.0 --id com.example.my-relay
din servers publish ~/Projects/my-relay --version 1.0.1 --notes "Fixes the start page"
```

It uploads the file (and the `icon` and `images` its `x-metadata` names,
from its folder) to the user's Blossom servers, then publishes the asset
(kind 3063, `m application/vnd.docker.compose.file+yaml`), a release of the
version (kind 30063, `d <id>@<version>`) and the app (kind 32267, from
`x-metadata`, only when that changed). Its answer is the app's `naddr1…`,
which is what `din servers install` takes. A newer release is how its
servers update; a version is published once.

`--id` is the same for every release (reverse DNS is usual); without it,
it's compose's `name:`, else the file's name. Before publishing, the file
must:

- name every image by its digest (`docker.io/library/nginx@sha256:…`, the
  multi-arch index's: `skopeo inspect --raw docker://nginx:1.27 | sha256sum`,
  or `podman manifest inspect`), and build nothing;
- read nothing from files beside it: named volumes, not `./data` binds;
  `configs: content:`, not `file:`; no `env_file`, `extends: file` or
  `include`.

### An Umbrel app

Write one only for a store in Umbrel's format: Din runs Umbrel apps as
Umbrel apps from app stores alone. Adding one's compose file runs it as
plain compose, without its `umbrel-app.yml`, `exports.sh` or hooks.
`umbrel-app.yml`,
the fields Din uses:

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
din servers remove <id>          # asks on screen; a compose file of the user's stays
```

States: `starting` (pulling images can take minutes), `running`, `degraded`
(some containers stopped or unhealthy), `failed` (`show` and `logs` say
why), `stopped`.

Podman runs them rootless as the user, each a compose project named by its
id under the user's systemd (`din-server-<id>.service`), so `podman ps`,
`podman logs <id>_<service>_1` and `journalctl --user -u din-server-<id>`
work (an Umbrel app's containers are `<id>_<service>_1`, a compose file's
`<id>-<service>-1`). Each server is a folder of its own in
`~/.local/share/din/servers/<id>/` (`server.json`, `app/`, `volumes/`,
`secrets/`), its app in `app/` unless it's a compose file of the user's,
which `server.json` names; `din servers show` says where it is. The compose file Din
runs (its own, patched for Din) is in `~/.local/state/din/servers/<id>/`.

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
