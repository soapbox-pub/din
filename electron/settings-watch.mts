// Following a GSettings schema's changes (the desktop's interface settings,
// its window manager's, its keyboard layouts), as `gsettings monitor` does,
// without a gsettings process per schema for as long as Din runs (0.75 MB
// each). GSettings keeps them in dconf, whose service says what changed on
// the session bus (ca.desrt.dconf.Writer's Notify): a change under the
// schema's path is a change to it. Where there's no session bus to listen
// on, `gsettings monitor` it is.
//
// Runs as TypeScript directly via Node's native type stripping - erasable
// syntax only, like the rest of electron/.

import { DBusConnection } from './dbus.mts';
import { sessionBusAddress } from './native-display.mts';
import { watchCommand } from './system.mts';

const WRITER = 'ca.desrt.dconf.Writer';

/** The schemas followed, each with its dconf path and who's told. */
const watched = new Map<string, { path: string; onChange: () => void }>();
let listening: Promise<DBusConnection | null> | null = null;

/** The session bus, listening to dconf, or null without one. */
function connection(): Promise<DBusConnection | null> {
  listening ??= (async () => {
    const bus = await DBusConnection.connect(await sessionBusAddress());
    if (!bus) return null;
    bus.onClose = () => {
      listening = null;
      setTimeout(() => void connection(), 5_000).unref();
    };
    bus.subscribe({ interface: WRITER, member: 'Notify' }, (message) => {
      const [prefix, changes] = message.body as [string, string[]];
      const keys = changes.length > 0 ? changes.map((change) => prefix + change) : [prefix];
      for (const { path, onChange } of watched.values()) {
        // A key under the schema's path, or a reset of a directory above it.
        if (keys.some((key) => key.startsWith(path) || path.startsWith(key))) onChange();
      }
    });
    return bus;
  })();
  return listening;
}

/**
 * Call `onChange` whenever a key of `schema` (a non-relocatable schema, at
 * its usual path: org.gnome.desktop.interface's is /org/gnome/desktop/interface/)
 * changes.
 */
export function watchSettings(schema: string, onChange: () => void): void {
  watched.set(schema, { path: `/${schema.replaceAll('.', '/')}/`, onChange });
  void connection().then((bus) => {
    if (bus) return;
    watched.delete(schema);
    watchCommand(`gsettings-${schema}`, 'gsettings', ['monitor', schema], onChange);
  });
}
