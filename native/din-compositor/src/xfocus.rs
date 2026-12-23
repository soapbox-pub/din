//! Which X window is active, as X apps see it.
//!
//! Smithay's X11Wm leaves three things undone that X apps lean on, and this
//! connection of the compositor's own does them:
//!
//! - `_NET_ACTIVE_WINDOW` names the window Din has focused. X11Wm writes it
//!   from the FocusIn and FocusOut it selects on the root, whose `event` is
//!   always the root, so it only ever named the root. Chromium and CEF apps
//!   (Steam, Discord, Electron apps on X) go by it to know they're active;
//!   naming nothing, Steam's window never took itself for active and ignored
//!   input.
//! - X's input focus stays on that window. Focus set on a window reverts to
//!   nothing once the window is unmapped or an app moves it, and with the
//!   Din window's focus unchanged, X11Wm never set it again: an app's main
//!   window was left with no keyboard, for good.
//! - An app asking to be activated (a `_NET_ACTIVE_WINDOW` message to the
//!   root, as on Din's own X server) is handed to Din, which decides.

use smithay::reexports::x11rb::{
    CURRENT_TIME, NONE,
    connection::Connection,
    protocol::{
        Event,
        xproto::{AtomEnum, ChangeWindowAttributesAux, ConnectionExt as _, EventMask, InputFocus, PropMode, Window},
    },
    rust_connection::RustConnection,
    wrapper::ConnectionExt as _,
};

/// The focus X's PointerRoot.
const POINTER_ROOT: Window = 1;

/// The window Din has focused, as X knows it.
#[derive(Clone, Copy, PartialEq, Eq)]
pub struct Active {
    /// The client window (not the frame X11Wm puts it in).
    pub window: Window,
    /// Whether it takes focus by being given it (WM_HINTS input, the
    /// default). One that doesn't takes it itself, on WM_TAKE_FOCUS.
    pub takes_input: bool,
}

pub struct XFocus {
    conn: RustConnection,
    root: Window,
    net_active_window: u32,
    active: Option<Active>,
    /// Something happened that may have moved X's focus.
    check: bool,
}

impl XFocus {
    pub fn start(display: u32) -> Option<Self> {
        let (conn, screen) = RustConnection::connect(Some(&format!(":{display}"))).ok()?;
        let root = conn.setup().roots.get(screen)?.root;
        let net_active_window = conn.intern_atom(false, b"_NET_ACTIVE_WINDOW").ok()?.reply().ok()?.atom;
        // Substructure notify brings the activation requests (sent to the
        // root with it) and the maps that make a window focusable again.
        let mask = EventMask::PROPERTY_CHANGE | EventMask::FOCUS_CHANGE | EventMask::SUBSTRUCTURE_NOTIFY;
        conn.change_window_attributes(root, &ChangeWindowAttributesAux::new().event_mask(mask)).ok()?;
        conn.flush().ok()?;
        Some(Self { conn, root, net_active_window, active: None, check: true })
    }

    /// Bring X in line with the window Din has focused, and take the windows
    /// that asked to be activated since last time. Errors (Xwayland gone)
    /// end it: None.
    pub fn poll(&mut self, active: Option<Active>) -> Option<Vec<Window>> {
        let mut requests = Vec::new();
        if active != self.active {
            self.active = active;
            self.check = true;
            self.write_active();
        }
        loop {
            match self.conn.poll_for_event() {
                Ok(Some(event)) => self.event(event, &mut requests),
                Ok(None) => break,
                Err(_) => return None,
            }
        }
        if std::mem::take(&mut self.check) {
            self.keep_focus();
        }
        self.conn.flush().ok()?;
        Some(requests)
    }

    fn event(&mut self, event: Event, requests: &mut Vec<Window>) {
        match event {
            // X11Wm wrote over it (with the root): it goes back.
            Event::PropertyNotify(e) if e.window == self.root && e.atom == self.net_active_window => {
                let current = self
                    .conn
                    .get_property(false, self.root, self.net_active_window, AtomEnum::WINDOW, 0, 1)
                    .ok()
                    .and_then(|cookie| cookie.reply().ok())
                    .and_then(|reply| reply.value32().and_then(|mut values| values.next()));
                if current != Some(self.active_window()) {
                    self.write_active();
                }
            }
            Event::FocusIn(_) | Event::FocusOut(_) | Event::MapNotify(_) => self.check = true,
            Event::ClientMessage(e)
                if e.type_ == self.net_active_window
                    && e.format == 32
                    && self.active.is_none_or(|active| active.window != e.window)
                    && !requests.contains(&e.window) =>
            {
                requests.push(e.window);
            }
            _ => {}
        }
    }

    fn active_window(&self) -> Window {
        self.active.map_or(NONE, |active| active.window)
    }

    fn write_active(&self) {
        let window = self.active_window();
        let _ = self.conn.change_property32(
            PropMode::REPLACE,
            self.root,
            self.net_active_window,
            AtomEnum::WINDOW,
            &[window],
        );
    }

    /// Focus that fell to nothing (or the root) while Din has a window
    /// focused goes back to that window. Focus on any other window is the
    /// app's own doing (its popup, a child window) and stays.
    fn keep_focus(&self) {
        let Some(active) = self.active.filter(|active| active.takes_input) else { return };
        let Some(focus) = self.conn.get_input_focus().ok().and_then(|cookie| cookie.reply().ok()) else { return };
        if focus.focus == NONE || focus.focus == POINTER_ROOT || focus.focus == self.root {
            // Fails harmlessly (BadMatch) while the window isn't viewable;
            // its map brings another try.
            let _ = self.conn.set_input_focus(InputFocus::NONE, active.window, CURRENT_TIME);
        }
    }
}
