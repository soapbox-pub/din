---
name: servers
description: Run services that keep running on this computer (a media server, photo library, Nextcloud, a Nostr relay, a game server, a website, a bot) as servers in Din's Servers app, with `din servers`. Each is a compose project in ~/Servers run by rootless Podman that starts with the computer. Use when the user wants to host, self-host or run something "as a server", or asks about their servers.
---

# Servers

Din's Servers app runs services on this computer that keep going with Din
closed and start when the computer does. `din servers` does everything it
does: `din help servers` lists the commands, `din help servers <command>`
gives a command's arguments.

A **server** is a folder in `~/Servers/<id>/`, a compose project named by
the folder:

| File | What it is |
|---|---|
| `compose.yaml` | What runs: one container or several (an app and its database), from images, or built from a `Containerfile` in the folder |
| `.env` | Its secrets and settings, read by compose (`${DB_PASSWORD}`); mode 600 |
| `data/` | Where its containers keep what they store: bind mounts, `./data/<name>:/path` |
| `server.json` | Din's: its name, description, way in, whether it starts with the computer, its network. Change it with `din servers set`, not by hand |
| `.din/` | Din's, written each time it starts. Don't edit |

Podman runs it rootless as the user, under the user's systemd
(`din-server-<id>.service`), so `podman ps`, `podman logs` and
`journalctl --user -u din-server-<id>` work as usual. `docker` is Podman.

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
din servers set immich entry immich-server:2283
din servers show immich                     # state, containers, way in, errors
```

A folder in `~/Servers` with a `compose.yaml` is a server already; `din
servers create … --compose file.yaml` copies a file into a new one. The
folder's name is its id: lowercase letters, digits and dashes.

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
- **Ports**: publish the way in (`"8080:80"`); Din keeps every published
  port on 127.0.0.1 whatever you write. Other devices reach only the way
  in, and only after `din servers set <id> network lan`. Ports under 1024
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
din servers open <id>            # its page in the Web Browser
din servers remove <id>          # asks on screen; containers and volumes go, the folder to the Trash
```

States: `starting` (pulling images, which can take minutes: watch `din
servers show`), `running`, `degraded` (some containers stopped or
unhealthy), `failed` (`show` and `logs` say why), `stopped`.

After changing compose.yaml, `din servers restart <id>` (or `update` for new
images). Edit `.env` and restart for new settings.

## Its way in

`server.json`'s entry is the service and container port people use:
`din servers set <id> entry web:8080`, `entry web:8080/admin` to open a
page, `web off` for something that isn't a web page (a game server, a TCP
relay). Its address is in `din servers show`: `http://localhost:<port>/`.
If compose.yaml doesn't publish that port, Din picks one from 8100 up.

Other devices: `din servers set <id> network lan` asks the user on screen,
then publishes the way in on every address and lets it through the
firewall; its address on the network is in `show`. For the internet, use a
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
