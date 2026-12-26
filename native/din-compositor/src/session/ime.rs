//! Wayland text input on the screen compositor. Only the engine Din starts
//! gets an input method or a virtual keyboard; apps only get text-input-v3.

use std::{
    os::{fd::OwnedFd, unix::net::UnixStream},
    process::{Child, Command, Stdio},
    sync::{Arc, atomic::{AtomicBool, Ordering}},
    time::Duration,
};

use smithay::{
    delegate_input_method_manager, delegate_text_input_manager,
    desktop::utils::bbox_from_surface_tree,
    reexports::{
        calloop::{RegistrationToken, timer::{TimeoutAction, Timer}},
        wayland_server::{
            backend::{ClientId, DisconnectReason},
            protocol::wl_surface::WlSurface,
        },
    },
    utils::{Logical, Point, Rectangle},
    wayland::input_method::{InputMethodHandler, PopupSurface},
};
use tracing::warn;

use super::state::{ClientState, State};

pub struct Engine {
    child: Child,
    client: ClientId,
    disconnected: Arc<AtomicBool>,
}

#[derive(Default)]
pub enum Retry {
    #[default]
    Available,
    Pending(RegistrationToken),
    Used,
}

impl Drop for Engine {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl State {
    /// Only Japanese uses the engine. With other sources, physical keys go
    /// straight to the client and the compositor's XKB group still applies.
    pub fn sync_input_method(&mut self, keyboard_changed: bool) {
        let Some(program) = std::env::var_os("DIN_JAPANESE_IME") else { return };
        let Some(keyboard) = self.seat.get_keyboard() else { return };
        let group = keyboard.with_xkb_state(self, |context| context.xkb().lock().unwrap().active_layout().0);
        let japanese = self.keymap[2].split(',').nth(group as usize) == Some("jp");
        // Smithay sends the keymap to an input method only when it grabs
        // the keyboard. Reconnect so it can't keep decoding the old map.
        if keyboard_changed || !japanese {
            if let Retry::Pending(token) = std::mem::take(&mut self.ime_retry) {
                self.handle.remove(token);
            }
            self.stop_input_method();
        }
        if !japanese || self.ime_engine.is_some() {
            return;
        }
        match self.start_input_method(program) {
            Ok(engine) => self.ime_engine = Some(engine),
            Err(error) => warn!("starting the Japanese input method: {error}"),
        }
    }

    fn stop_input_method(&mut self) -> bool {
        let Some(engine) = self.ime_engine.take() else { return false };
        self.dh.backend_handle().kill_client(engine.client.clone(), DisconnectReason::ConnectionClosed);
        // Run the IME's destructors before a physical key or another client's
        // popup grab can arrive. Smithay releases the keyboard here.
        self.dispatch_wayland(Some(engine.client.clone()));
        self.ime_popup = None;
        self.queue_redraw_all();
        true
    }

    /// Let Electron see the switch chord if its hotkey socket is unavailable.
    pub fn release_input_method_for_switch(&mut self) -> bool {
        if self.stop_input_method() {
            self.retry_input_method();
            return true;
        }
        false
    }

    fn start_input_method(&mut self, program: std::ffi::OsString) -> std::io::Result<Engine> {
        let (server, socket) = UnixStream::pair()?;
        // No privileged global on the listening socket. fd 0 is the engine's
        // Wayland connection, passed only to this child.
        let mut command = Command::new(program);
        let mut child = super::usual_open_files_limit(&mut command)
            .env("WAYLAND_SOCKET", "0")
            .env("XDG_SESSION_TYPE", "wayland")
            .env_remove("DISPLAY")
            .stdin(Stdio::from(OwnedFd::from(socket)))
            .spawn()?;
        let disconnected = Arc::new(AtomicBool::new(false));
        let data = ClientState { input_method: Some(disconnected.clone()), ..ClientState::default() };
        let _ = data.pid.set(child.id() as i32);
        match self.dh.insert_client(server, Arc::new(data)) {
            Ok(client) => Ok(Engine { child, client: client.id(), disconnected }),
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                Err(error)
            }
        }
    }

    pub fn refresh_input_method(&mut self) {
        let disconnected = self.ime_engine.as_ref().is_some_and(|engine| engine.disconnected.load(Ordering::Relaxed));
        if disconnected {
            self.ime_engine = None;
            self.retry_input_method();
        }
        if disconnected || self.ime_popup.as_ref().is_some_and(|popup| !popup.alive()) {
            self.ime_popup = None;
            self.queue_redraw_all();
        }
    }

    fn retry_input_method(&mut self) {
        if !matches!(self.ime_retry, Retry::Available) {
            return;
        }
        if let Ok(token) = self.handle.insert_source(Timer::from_duration(Duration::from_secs(1)), |_, _, state| {
            state.ime_retry = Retry::Used;
            state.sync_input_method(false);
            TimeoutAction::Drop
        }) {
            self.ime_retry = Retry::Pending(token);
        }
    }

    /// Keep candidates on the monitor with the caret, above it if there's
    /// no room below. Positions are in logical desktop coordinates.
    pub fn input_popup(&self) -> Option<(WlSurface, Point<i32, Logical>)> {
        let popup = self.ime_popup.as_ref().filter(|popup| popup.alive())?;
        let parent = self.surface_origin(&popup.get_parent()?.surface)?;
        let caret = popup.text_input_rectangle();
        let caret_at = parent + caret.loc;
        let display = self.space.outputs()
            .filter_map(|output| self.space.output_geometry(output))
            .chain(self.assistant_box())
            .find(|area| area.contains(caret_at))
            .unwrap_or_else(|| self.layout_box());
        let surface = popup.wl_surface();
        let bounds = bbox_from_surface_tree(surface, (0, 0));
        if bounds.size.is_empty() {
            return None;
        }
        let below = caret_at.y + caret.size.h;
        let bottom = (display.loc.y + display.size.h - bounds.size.h).max(display.loc.y);
        let right = (display.loc.x + display.size.w - bounds.size.w).max(display.loc.x);
        let y = if below <= bottom { below } else { caret_at.y - bounds.size.h };
        let at = Point::from((caret_at.x.clamp(display.loc.x, right), y.clamp(display.loc.y, bottom)));
        Some((surface.clone(), at - bounds.loc))
    }
}

impl InputMethodHandler for State {
    fn new_popup(&mut self, popup: PopupSurface) {
        self.ime_popup = Some(popup);
        self.queue_redraw_all();
    }

    fn dismiss_popup(&mut self, popup: PopupSurface) {
        if self.ime_popup.as_ref() == Some(&popup) {
            self.ime_popup = None;
            self.queue_redraw_all();
        }
    }

    fn popup_repositioned(&mut self, _popup: PopupSurface) {
        self.queue_redraw_all();
    }

    fn parent_geometry(&self, parent: &WlSurface) -> Rectangle<i32, Logical> {
        bbox_from_surface_tree(parent, self.surface_origin(parent).unwrap_or_default())
    }
}

delegate_input_method_manager!(State);
delegate_text_input_manager!(State);
