// How a server's containers are brought up (servers.mts): compose up, making
// them anew when Podman's build isn't the one they were made with.
//
// Podman writes paths of its own build into a container when it makes it:
// `init: true` binds in catatonit from Podman's store path. Compose only
// makes a container again when its configuration changes, so after Podman is
// updated, and the store path of the old one collected, the containers it
// made can't start ("crun: cannot stat …/catatonit"), and never would. What
// they were made with is kept in a file beside the server's state. Their
// volumes and folders stay, as when an update to the app makes them anew.
//
// It's a shell script since a server's unit runs it at startup, without Din.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/. It imports nothing, so tests can.

// What they were made with is forgotten before they're made anew, so if that
// fails partway, the next start does it again whichever build it's with.
const SCRIPT = [
  'now=$(readlink -f -- "$1")',
  'made=$2',
  'shift 2',
  'if [ -n "$now" ] && [ "$(cat -- "$made" 2>/dev/null)" = "$now" ]; then exec "$@"; fi',
  'rm -f -- "$made"',
  '"$@" --force-recreate || exit',
  'if [ -n "$now" ]; then printf "%s\\n" "$now" > "$made"; fi',
].join('; ');

export interface UpOptions {
  bash: string;
  podman: string;
  /** docker-compose, and its arguments up to its command. */
  compose: string[];
  /** The file that keeps which build of Podman its containers were made with. */
  madeWith: string;
}

/** The program and arguments that bring a server up. */
export function upCommand({ bash, podman, compose, madeWith }: UpOptions): [string, ...string[]] {
  return [bash, '-c', SCRIPT, 'din-server-up', podman, madeWith, ...compose, 'up', '-d', '--remove-orphans'];
}
