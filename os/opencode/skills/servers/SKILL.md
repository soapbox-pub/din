---
name: servers
description: Run services that keep running on this computer (a media server, photo library, Nextcloud, a Nostr relay, a game server, a website, a bot) as servers in Din's Servers app, with `din servers`. Each is a folder in ~/Servers with a compose file, run by rootless Podman that starts with the computer. Use when the user wants to host, self-host or run something "as a server", or asks about their servers.
---

# Servers

Din's Servers app runs services on this computer that keep going with Din
closed and start when the computer does. `din servers` does everything it
does: `din help servers` lists the commands, `din help servers <command>`
gives a command's arguments.

A **server** is a folder in `~/Servers/`, a plain Compose project with
nothing of Din's in it. The folder's name is the server's name (`Nostr
Relay` is fine), and its compose project is named from it as Docker Compose
names one (`nostrrelay`), unless compose.yaml's top-level `name:` says
otherwise:

| File | What it is |
|---|---|
| `compose.yaml` | What runs: one container or several (an app and its database), from images, or built from a `Containerfile` in the folder. Its `ports:` are how it's reached |
| `.env` | Its secrets and settings, read by compose (`${DB_PASSWORD}`); mode 600 |
| `data/` | Where its containers keep what they store: bind mounts, `./data/<name>:/path` |

Whether it starts with the computer, whether other devices can reach it and
what's been approved are this computer's, kept by Din: change them with
`din servers set`, never by adding files to the folder.

Podman runs it rootless as the user, under the user's systemd
(`din-server-<project>.service`), so `podman ps`, `podman logs`,
`journalctl --user -u din-server-<project>` and `docker compose ps` in its
folder work as usual. `docker` is Podman.

## Making one

For one image with a web page, let Din write it:

```sh
din servers create "Uptime Kuma" --image docker.io/louislam/uptime-kuma:1 --port 3001 --keep /app/data
```

For anything more, write the folder yourself, then start it:

```sh
mkdir -p ~/Servers/immich/data && cd ~/Servers/immich
# write compose.yaml (below)
din servers secret immich DB_PASSWORD       # a random value in .env, unless it has one
din servers start immich                    # checks it, writes its unit, starts it
din servers show immich                     # state, ports, containers, errors
```

A folder in `~/Servers` with a `compose.yaml` is a server already; `din
servers create … --compose file.yaml` copies a file into a new one. Name
servers by what they are (`Immich`, `Home Assistant`); quote names with
spaces in commands.

### Writing compose.yaml

Follow the project's own compose file where it publishes one, changed to
these rules:

- **Images by their full name**, `docker.io/library/postgres:16`, and pin a
  major version where the project says to. Podman doesn't guess
  `docker.io/`.
- **`restart: unless-stopped`** on every long-running service.
- **Keep data in `./data/<name>`**, bind-mounted: backups and moving it are
  copying the folder, and removing the server leaves it in the Trash. Named
  volumes go with `din servers remove`.
- **Secrets from `.env`** (`${DB_PASSWORD}`), made with `din servers
  secret`, never written into compose.yaml or told to the user in chat
  unless they ask.
- **Ports**: publish what people use (`"8080:80"`), and only that; Din keeps every published
  port on 127.0.0.1 whatever you write. Other devices reach them only
  after `din servers set <id> network lan`. Ports under 1024
  on this computer need root: use 8080, not 80, on the left. Services talk
  to each other by service name on their project's own network; don't
  publish a database.
- **The user's files**: a server may only bind folders inside its own. To
  give one the user's media (`~/Videos`), it needs approving (below);
  prefer a read-only mount (`:ro`).
- **Rootless**: containers run in the user's user namespace. A container
  that writes as a fixed uid (postgres is 999) owns those files as a
  subordinate uid on this computer; that's expected. `userns_mode:
  keep-id` makes the container's user the user's own, for apps that need
  to write the user's files as them.

### What needs approving

Before a server starts, Din reads its compose file and lists what a server
doesn't get unasked: `privileged`, `cap_add` beyond the defaults, host
network/pid/ipc, `devices`, `security_opt` that turns protection off, and
bind mounts, build contexts, env files, secrets or configs outside its
folder. `din servers start` refuses until the user allows them; `din servers
approve <id>` asks them on screen (the app's **Review and Allow…** does the
same). Avoid needing it where you can, tell the user why where you can't,
and never work around it (with `podman run` by hand, say).

## Running it

```sh
din servers list                 # id, state, name, address
din servers show <id>            # everything, with the error if it failed
din servers logs <id> [--service db] [--tail 500]
din servers stats <id>
din servers stop|start|restart <id>
din servers update <id>          # pull images again, rebuild, recreate what changed
din servers set <id> autostart off
din servers open <id>            # its first web page in the Web Browser (--port for another)
din servers set <id> name "New"  # renames its folder; brought up again if running
din servers remove <id>          # asks on screen; containers and volumes go, the folder to the Trash
```

States: `starting` (pulling images, which can take minutes: watch `din
servers show`), `running`, `degraded` (some containers stopped or
unhealthy), `failed` (`show` and `logs` say why), `stopped`.

After changing compose.yaml, `din servers restart <id>` (or `update` for new
images). Edit `.env` and restart for new settings.

## Reaching it

Its ports are what compose.yaml publishes; `din servers show` lists each
with its address (`http://localhost:8080/`) and whether it answers as a web
page. Pick host ports from 8100 up that nothing else uses.

Renaming a server changes its compose project's name, and named volumes are
named after that: give compose.yaml a top-level `name:` (its current
project name, from `show`) before renaming one that has them.

Other devices: `din servers set <id> network lan` asks the user on screen,
then publishes its ports on every address and lets them through the
firewall; their addresses on the network are in `show`. For the internet, use a
tunnel the user chooses (Cloudflare Tunnel, Tor, WireGuard to a VPS), run as
another service in the same compose file pointed at the app's service by
name, so nothing needs opening at all; ask before exposing anything
publicly.

## The computer staying up

Servers start at boot and run with nobody signed in. A laptop still sleeps
when its lid closes, unless `din power lid plugged-in` (or `keep-running`)
says otherwise: suggest it to a user hosting on a laptop, and say it'll run
warm in a bag. `din servers status` shows whether servers can run here; if
Podman's missing, `din features install containers`.
