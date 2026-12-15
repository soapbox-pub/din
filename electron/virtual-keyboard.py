#!/usr/bin/env python3
"""A keyboard for a Wayland compositor with none: presses keys and types on
the Assistant's screen (electron/agent-screen.mts), through the virtual
keyboard protocol (zwp_virtual_keyboard_v1).

wtype does this too, but with a keymap of its own each run, holding only
the keys it needs at the first keycodes; X11 programs (Godot, through
Xwayland) keep the keymap they started with and read those keycodes as
Escape, 1, 2... This sends one ordinary US keymap, compiled by
libxkbcommon (DIN_LIBXKBCOMMON, or found), and its usual evdev keycodes, so
a program reads the keys alike whichever keymap it has. Text is ASCII;
agent-screen.mts gives anything else to wtype.

    virtual-keyboard.py <wayland-display> <actions as JSON>

where the actions are ["key", "ctrl+shift+s"] and ["text", "hello"]. The
wire protocol is spoken by hand, as electron/virtual-pointer.mts does; the
keymap's descriptor goes with its request, which Node's sockets can't do.

Stdlib only.
"""

import ctypes
import ctypes.util
import json
import os
import socket
import struct
import sys
import time

# Linux's key codes (input-event-codes.h).
KEYS = {
    'esc': 1, 'escape': 1, 'minus': 12, 'equal': 13, 'backspace': 14, 'tab': 15,
    'return': 28, 'enter': 28, 'space': 57, 'capslock': 58, 'print': 99, 'sysrq': 99,
    'home': 102, 'up': 103, 'pageup': 104, 'left': 105, 'right': 106, 'end': 107,
    'down': 108, 'pagedown': 109, 'insert': 110, 'delete': 111, 'del': 111,
    'pause': 119, 'menu': 127, 'plus': 13,
}
for i, k in enumerate(range(59, 69)):
    KEYS[f'f{i + 1}'] = k
KEYS['f11'], KEYS['f12'] = 87, 88
for i in range(13, 25):
    KEYS[f'f{i}'] = 183 + i - 13

# The US layout: each character's key, and whether it takes shift.
CHARS = {}
for row, keys in ((2, '1234567890-='), (16, 'qwertyuiop[]'), (30, "asdfghjkl;'`"), (44, 'zxcvbnm,./')):
    for i, ch in enumerate(keys):
        CHARS[ch] = (row + i, False)
for row, keys in ((2, '!@#$%^&*()_+'), (16, 'QWERTYUIOP{}'), (30, 'ASDFGHJKL:"~'), (44, 'ZXCVBNM<>?')):
    for i, ch in enumerate(keys):
        CHARS[ch] = (row + i, True)
CHARS['\\'], CHARS['|'] = (43, False), (43, True)
CHARS[' '], CHARS['\n'], CHARS['\t'] = (57, False), (28, False), (15, False)

# Modifier keys and their bits in the keymap's standard modifiers.
MODIFIERS = {
    'shift': (42, 1), 'ctrl': (29, 4), 'control': (29, 4), 'alt': (56, 8), 'option': (56, 8),
    'super': (125, 64), 'cmd': (125, 64), 'win': (125, 64), 'meta': (125, 64), 'logo': (125, 64),
    'altgr': (100, 128),
}


class XkbRuleNames(ctypes.Structure):
    _fields_ = [(name, ctypes.c_char_p) for name in ('rules', 'model', 'layout', 'variant', 'options')]


def us_keymap():
    """An ordinary US keymap as text, compiled by libxkbcommon."""
    name = os.environ.get('DIN_LIBXKBCOMMON') or ctypes.util.find_library('xkbcommon') or 'libxkbcommon.so.0'
    xkb = ctypes.CDLL(name)
    xkb.xkb_context_new.restype = ctypes.c_void_p
    xkb.xkb_keymap_new_from_names.restype = ctypes.c_void_p
    xkb.xkb_keymap_new_from_names.argtypes = [ctypes.c_void_p, ctypes.POINTER(XkbRuleNames), ctypes.c_int]
    xkb.xkb_keymap_get_as_string.restype = ctypes.c_void_p
    xkb.xkb_keymap_get_as_string.argtypes = [ctypes.c_void_p, ctypes.c_int]
    context = xkb.xkb_context_new(0)
    if not context:
        raise RuntimeError('libxkbcommon has no context')
    names = XkbRuleNames(b'evdev', b'pc105', b'us', b'', b'')
    keymap = xkb.xkb_keymap_new_from_names(context, ctypes.byref(names), 0)
    if not keymap:
        raise RuntimeError('libxkbcommon couldn’t make a US keymap (is XKB_CONFIG_ROOT right?)')
    text = ctypes.string_at(xkb.xkb_keymap_get_as_string(keymap, 1))
    return text + b'\0'


def string_arg(value):
    data = value.encode() + b'\0'
    return struct.pack('<I', len(data)) + data + b'\0' * (-len(data) % 4)


class Client:
    def __init__(self, display):
        path = display if display.startswith('/') else os.path.join(os.environ.get('XDG_RUNTIME_DIR', '/tmp'), display)
        self.sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.sock.connect(path)
        self.next_id = 2
        self.input = b''
        self.globals = {}
        self.started = time.monotonic()

    def new_id(self):
        self.next_id += 1
        return self.next_id

    def send(self, obj, opcode, body=b'', fds=()):
        message = struct.pack('<II', obj, ((8 + len(body)) << 16) | opcode) + body
        if fds:
            self.sock.sendmsg([message], [(socket.SOL_SOCKET, socket.SCM_RIGHTS, struct.pack(f'{len(fds)}i', *fds))])
        else:
            self.sock.sendall(message)

    def roundtrip(self):
        callback = self.new_id()
        self.send(1, 0, struct.pack('<I', callback))  # wl_display.sync
        while True:
            obj, opcode, body = self.read()
            if obj == 1 and opcode == 0:  # wl_display.error
                length = struct.unpack_from('<I', body, 8)[0]
                raise RuntimeError(body[12:12 + length - 1].decode(errors='replace'))
            if obj == 2 and opcode == 0:  # wl_registry.global
                name, length = struct.unpack_from('<II', body)
                interface = body[8:8 + length - 1].decode()
                version = struct.unpack_from('<I', body, 8 + (length + 3) // 4 * 4)[0]
                self.globals[interface] = (name, version)
            if obj == callback:
                return

    def read(self):
        while len(self.input) < 8 or len(self.input) < (struct.unpack_from('<I', self.input, 4)[0] >> 16):
            chunk = self.sock.recv(65536)
            if not chunk:
                raise RuntimeError('the compositor went away')
            self.input += chunk
        obj, word = struct.unpack_from('<II', self.input)
        size = word >> 16
        body, self.input = self.input[8:size], self.input[size:]
        return obj, word & 0xFFFF, body

    def bind(self, interface, version):
        if interface not in self.globals:
            raise RuntimeError(f'the compositor has no {interface}')
        name, offered = self.globals[interface]
        obj = self.new_id()
        self.send(2, 0, struct.pack('<I', name) + string_arg(interface) + struct.pack('<II', min(version, offered), obj))
        return obj

    def time(self):
        return int((time.monotonic() - self.started) * 1000) & 0xFFFFFFFF


class Keyboard:
    def __init__(self, display):
        self.client = Client(display)
        c = self.client
        c.send(1, 1, struct.pack('<I', 2))  # wl_display.get_registry
        c.roundtrip()
        seat = c.bind('wl_seat', 1)
        manager = c.bind('zwp_virtual_keyboard_manager_v1', 1)
        self.keyboard = c.new_id()
        c.send(manager, 0, struct.pack('<II', seat, self.keyboard))
        keymap = us_keymap()
        fd = os.memfd_create('din-keymap', os.MFD_CLOEXEC)
        os.write(fd, keymap)
        c.send(self.keyboard, 0, struct.pack('<II', 1, len(keymap)), fds=(fd,))  # xkb_v1
        os.close(fd)
        self.mods = 0
        c.roundtrip()

    def key(self, code, pressed):
        self.client.send(self.keyboard, 1, struct.pack('<III', self.client.time(), code, 1 if pressed else 0))

    def set_mods(self, mods):
        self.mods = mods
        self.client.send(self.keyboard, 2, struct.pack('<IIII', mods, 0, 0, 0))

    def tap(self, code, mods=()):
        bits = 0
        for mod_code, bit in mods:
            self.key(mod_code, True)
            bits |= bit
            self.set_mods(bits)
        self.key(code, True)
        self.key(code, False)
        for mod_code, bit in reversed(mods):
            self.key(mod_code, False)
            bits &= ~bit
            self.set_mods(bits)
        self.client.roundtrip()
        # Room for a program polling its input once a frame.
        time.sleep(0.012)

    def combo(self, text):
        parts = text.split('+')
        if text.endswith('++'):
            parts[-2:] = ['+']
        key = parts.pop() if parts else ''
        mods = []
        for part in parts:
            if part.lower() not in MODIFIERS:
                raise ValueError(f'Not a modifier: {part} (ctrl, shift, alt, altgr, super)')
            mods.append(MODIFIERS[part.lower()])
        if not key:
            raise ValueError(f'No key in “{text}”')
        if key.lower() in KEYS:
            self.tap(KEYS[key.lower()], mods)
        elif len(key) == 1 and key in CHARS:
            code, shift = CHARS[key]
            self.tap(code, mods + ([MODIFIERS['shift']] if shift and MODIFIERS['shift'] not in mods else []))
        elif len(key) == 1 and key.lower() in CHARS:
            self.tap(CHARS[key.lower()][0], mods)
        else:
            raise ValueError(f'Not a key: {key} (a character, return, esc, tab, space, backspace, delete, up, f5…)')

    def type(self, text):
        for ch in text:
            if ch not in CHARS:
                raise ValueError(f'Can’t type {ch!r} on a US keyboard')
            code, shift = CHARS[ch]
            self.tap(code, [MODIFIERS['shift']] if shift else [])


def perform(keyboard, actions):
    for kind, value in actions:
        if kind == 'key':
            keyboard.combo(value)
        elif kind == 'text':
            keyboard.type(value)
        elif kind == 'refresh':
            # Sway gives the seat the keyboard that last did something: this
            # one again, after another came and went (wtype's).
            keyboard.set_mods(0)
            keyboard.client.roundtrip()
        else:
            raise ValueError(f'Not an action: {kind}')


def hold(display, path):
    """Be the screen's one keyboard for as long as it runs, pressing what
    comes in on `path` (a line of actions as JSON a connection, answered
    "ok" or "error: ..."). A headless sway has no keyboard, and its seat has
    one only while one is the last to have done something: with a keyboard
    made for each command and gone after, a window that opened in between
    had none, and Electron's (45) crashed in xkb_state_update_mask on its
    first key, or on its next start."""
    import select

    keyboard = Keyboard(display)
    try:
        os.unlink(path)
    except FileNotFoundError:
        pass
    server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
    server.bind(path)
    os.chmod(path, 0o600)
    server.listen(8)
    wayland = keyboard.client.sock
    while True:
        ready, _, _ = select.select([wayland, server], [], [])
        if wayland in ready:
            # Only an error or the compositor going away comes this way.
            keyboard.client.read()
        if server in ready:
            conn, _ = server.accept()
            with conn:
                data = b''
                while not data.endswith(b'\n'):
                    chunk = conn.recv(65536)
                    if not chunk:
                        break
                    data += chunk
                try:
                    perform(keyboard, json.loads(data))
                    conn.sendall(b'ok\n')
                except (ValueError, TypeError) as error:
                    conn.sendall(f'error: {error}\n'.encode())


def main():
    if len(sys.argv) == 4 and sys.argv[2] == '--hold':
        try:
            hold(sys.argv[1], sys.argv[3])
        except (OSError, RuntimeError):
            # The screen went away.
            return 0
    if len(sys.argv) != 3:
        print('usage: virtual-keyboard.py <wayland-display> <actions as JSON> | --hold <socket>', file=sys.stderr)
        return 2
    actions = json.loads(sys.argv[2])
    try:
        perform(Keyboard(sys.argv[1]), actions)
    except (OSError, RuntimeError, ValueError) as error:
        print(error, file=sys.stderr)
        return 1
    return 0


if __name__ == '__main__':
    sys.exit(main())
