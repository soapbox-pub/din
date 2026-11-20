//! Din's desktop, its popups, and Chromium's video Picture-in-Picture.
//!
//! Din covers the whole layout. The video window floats above it, outside
//! Din's workspaces. Other toplevels are asked to close.
//!
//! Each display has a scale of its own (Din's per-display zoom, set through
//! output management), and Din's one window spans them all, so it's told to
//! draw at the densest one's: sharp there, and scaled down on the others as
//! they're composited, the way a hidpi screen beside a low-dpi one works on
//! a Mac.

use smithay::{
    delegate_compositor, delegate_xdg_decoration, delegate_xdg_shell,
    desktop::{
        PopupKeyboardGrab, PopupKind, PopupPointerGrab, PopupUngrabStrategy, Window, find_popup_root_surface,
        PopupManager, get_popup_toplevel_coords, utils::with_surfaces_surface_tree,
    },
    input::{Seat, pointer::Focus},
    reexports::{
        calloop::Interest,
        wayland_protocols::xdg::{
            decoration::zv1::server::zxdg_toplevel_decoration_v1::Mode as DecorationMode,
            shell::server::xdg_toplevel,
        },
        wayland_server::{
            Client, Resource,
            protocol::{wl_output, wl_seat, wl_surface::WlSurface},
        },
    },
    utils::{Logical, Point, Rectangle, SERIAL_COUNTER, Serial, Transform},
    wayland::{
        compositor::{
            BufferAssignment, CompositorClientState, CompositorHandler, CompositorState, SurfaceAttributes,
            add_blocker, add_pre_commit_hook, get_parent, is_sync_subsurface, send_surface_state, with_states,
        },
        dmabuf::get_dmabuf,
        fractional_scale::with_fractional_scale,
        shell::xdg::{
            PopupSurface, PositionerState, SurfaceCachedState, ToplevelSurface, XdgShellHandler, XdgShellState,
            XdgToplevelSurfaceData,
            decoration::XdgDecorationHandler,
        },
    },
    backend::renderer::utils::{import_surface_tree, on_commit_buffer_handler, with_renderer_surface_state},
};
use tracing::info;

use super::state::{ClientState, State};

/// What a toplevel has been told so far.
#[derive(Default)]
pub struct Pending {
    pub windows: Vec<Window>,
    /// Din asked to be fullscreen (it does, once it's shown).
    pub fullscreen: bool,
}

pub struct PipMove {
    button: u32,
    pointer_start: Point<f64, Logical>,
    window_start: Point<i32, Logical>,
}

impl State {
    /// Din's window, once it's shown.
    pub fn din(&self) -> Option<&Window> {
        self.space.elements().find(|window| Some(*window) != self.pip.as_ref())
    }

    /// The layout changed: Din's window moves and resizes to cover it, the
    /// pointer stays on a display, and output management hears.
    pub fn layout_changed(&mut self) {
        let layout = self.layout_box();
        if let Some(window) = self.din().cloned() {
            self.space.map_element(window.clone(), layout.loc, false);
            if let Some(toplevel) = window.toplevel() {
                self.configure_din(toplevel);
                toplevel.send_pending_configure();
            }
        }
        self.place_pip(None);
        if let Some(pointer) = self.seat.get_pointer() {
            let location = pointer.current_location();
            let clamped = self.clamp_to_layout(location);
            if clamped != location {
                pointer.set_location(clamped);
            }
        }
        self.tell_scale_all();
        self.output_management_changed();
        self.queue_redraw_all();
    }

    /// The scale Din draws at: its densest display's.
    fn din_scale(&self) -> f64 {
        self.space.outputs().map(|o| o.current_scale().fractional_scale()).fold(1.0, f64::max)
    }

    /// Tell a surface tree the scale to draw at: as a fractional scale where
    /// the client asks for one, and as a whole buffer scale (rounded up).
    /// Both are only sent when they change.
    fn tell_scale(&self, surface: &WlSurface) {
        let scale = self.din_scale();
        with_surfaces_surface_tree(surface, |surface, states| {
            with_fractional_scale(states, |fractional| fractional.set_preferred_scale(scale));
            send_surface_state(surface, states, scale.ceil() as i32, Transform::Normal);
        });
    }

    /// Tell every window and popup the scale, which a display changed.
    fn tell_scale_all(&self) {
        let windows = self.space.elements().chain(self.pending.windows.iter());
        for toplevel in windows.filter_map(|w| w.toplevel()) {
            let surface = toplevel.wl_surface();
            self.tell_scale(surface);
            for (popup, _) in PopupManager::popups_for_surface(surface) {
                self.tell_scale(popup.wl_surface());
            }
        }
    }

    fn configure_din(&self, toplevel: &ToplevelSurface) {
        let layout = self.layout_box();
        let fullscreen = self.pending.fullscreen;
        toplevel.with_pending_state(|state| {
            state.size = Some(layout.size);
            state.bounds = Some(layout.size);
            state.states.set(xdg_toplevel::State::Activated);
            state.states.set(xdg_toplevel::State::Maximized);
            state.states.set(xdg_toplevel::State::TiledLeft);
            state.states.set(xdg_toplevel::State::TiledRight);
            state.states.set(xdg_toplevel::State::TiledTop);
            state.states.set(xdg_toplevel::State::TiledBottom);
            if fullscreen {
                state.states.set(xdg_toplevel::State::Fullscreen);
            } else {
                state.states.unset(xdg_toplevel::State::Fullscreen);
            }
        });
    }

    /// Chromium's native video overlay shares Din's Wayland connection.
    /// Electron 43 sends an empty app ID and the overlay's initial minimum
    /// size (kMinWindowSize in video_overlay_window_views.cc). Its title is
    /// translated, so don't use it to identify the window.
    fn is_pip(&self, toplevel: &ToplevelSurface) -> bool {
        let surface = toplevel.wl_surface();
        let Some(din) = self.din().and_then(Window::toplevel) else { return false };
        if surface.client().is_none_or(|client| din.wl_surface().client().as_ref() != Some(&client)) {
            return false;
        }
        with_states(surface, |states| {
            let blank_app_id = states.data_map.get::<XdgToplevelSurfaceData>()
                .is_some_and(|data| data.lock().unwrap().app_id.as_deref() == Some(""));
            let mut cached = states.cached_state.get::<SurfaceCachedState>();
            let state = cached.current();
            blank_app_id && state.min_size == (284, 160).into()
                && state.max_size.w >= 284 && state.max_size.h >= 160
        })
    }

    fn place_pip(&mut self, requested: Option<Point<i32, Logical>>) {
        let Some(window) = self.pip.clone() else { return };
        let pointer = self.seat.get_pointer().map(|p| p.current_location()).unwrap_or_default();
        let size = window.geometry().size;
        let position = requested.or_else(|| self.space.element_location(&window));
        let point = position.map_or(pointer, |pos| {
            self.clamp_to_layout((pos + size.downscale(2)).to_f64())
        });
        let area = self.space.output_under(point).next()
            .and_then(|output| self.space.output_geometry(output)).unwrap_or_else(|| self.layout_box());
        let limit = area.loc + Point::from(((area.size.w - size.w).max(0), (area.size.h - size.h).max(0)));
        let position = position.unwrap_or_else(|| limit - Point::from((16, 56)));
        let position = (position.x.clamp(area.loc.x, limit.x), position.y.clamp(area.loc.y, limit.y));
        if self.space.element_location(&window) != Some(position.into()) {
            self.space.map_element(window, position, false);
            self.queue_redraw_all();
        }
    }

    pub fn move_pip(&mut self, pointer: Point<f64, Logical>) {
        if let Some(grab) = &self.pip_move {
            self.place_pip(Some(grab.window_start + (pointer - grab.pointer_start).to_i32_round()));
        }
    }

    pub fn finish_pip_move(&mut self, button: u32) {
        if self.pip_move.as_ref().is_some_and(|grab| grab.button == button) {
            self.pip_move = None;
        }
    }

    fn map_toplevel(&mut self, window: Window) {
        let Some(toplevel) = window.toplevel().cloned() else { return };
        if self.din().is_some() {
            if self.pip.is_none() && self.is_pip(&toplevel) {
                window.override_z_index(u8::MAX);
                self.pip = Some(window);
                self.place_pip(None);
                return;
            }
            let title = with_states(toplevel.wl_surface(), |states| {
                states
                    .data_map
                    .get::<XdgToplevelSurfaceData>()
                    .and_then(|data| data.lock().unwrap().title.clone())
            });
            info!("refusing a second window ({:?})", title.unwrap_or_default());
            toplevel.send_close();
            return;
        }
        info!("Din's window is up");
        self.space.map_element(window, self.layout_box().loc, true);
        let serial = SERIAL_COUNTER.next_serial();
        if let Some(keyboard) = self.seat.get_keyboard() {
            keyboard.set_focus(self, Some(toplevel.wl_surface().clone()), serial);
        }
        // The pointer starts in the middle of the first display.
        if let Some(pointer) = self.seat.get_pointer() {
            if let Some(geometry) = self.space.outputs().next().and_then(|o| self.space.output_geometry(o)) {
                let center = geometry.loc.to_f64() + geometry.size.to_f64().downscale(2.0);
                pointer.set_location(center);
            }
        }
        self.queue_redraw_all();
    }

    fn unconstrain_popup(&self, popup: &PopupSurface) {
        let Ok(root) = find_popup_root_surface(&PopupKind::Xdg(popup.clone())) else { return };
        let Some(window) = self.din().filter(|w| w.toplevel().is_some_and(|t| t.wl_surface() == &root)) else {
            return;
        };
        let Some(window_loc) = self.space.element_location(window) else { return };
        // Where the popup is anchored, on the layout; it's kept on that display.
        let parent = get_popup_toplevel_coords(&PopupKind::Xdg(popup.clone()));
        let anchor = popup.with_pending_state(|state| state.positioner.anchor_rect);
        let point = (window_loc + parent + anchor.loc).to_f64() + anchor.size.to_f64().downscale(2.0);
        let target = self
            .space
            .output_under(point)
            .next()
            .or_else(|| self.space.outputs().next())
            .and_then(|o| self.space.output_geometry(o))
            .unwrap_or_else(|| self.layout_box());
        let target = Rectangle::new(target.loc - window_loc - parent, target.size);
        popup.with_pending_state(|state| {
            state.geometry = state.positioner.get_unconstrained_geometry(target);
        });
    }

    /// Upload the pointer's image (the cursor, a drag's icon) as soon as
    /// it's committed: a cursor resized twice between frames had smithay
    /// write damage past its texture (GL_INVALID_VALUE), leaving the old one.
    pub fn import_pointer_image(&mut self, surface: &WlSurface) {
        let _ = import_surface_tree(&mut self.backend.renderer, surface);
    }

    /// Which displays SURFACE (of Din's) is on, to redraw them.
    fn redraw_for_surface(&mut self, surface: &WlSurface) {
        let mut root = surface.clone();
        while let Some(parent) = get_parent(&root) {
            root = parent;
        }
        let cursor = matches!(&self.cursor_status, smithay::input::pointer::CursorImageStatus::Surface(s) if *s == root);
        let icon = self.dnd_icon.as_ref().is_some_and(|i| i.surface == root);
        if cursor || icon {
            self.import_pointer_image(&root);
            self.queue_redraw_pointer();
        } else {
            // Din covers every display; each only renders what changed on it.
            self.queue_redraw_all();
        }
    }
}

impl CompositorHandler for State {
    fn compositor_state(&mut self) -> &mut CompositorState {
        &mut self.compositor_state
    }

    fn client_compositor_state<'a>(&self, client: &'a Client) -> &'a CompositorClientState {
        &client.get_data::<ClientState>().expect("client state").compositor_state
    }

    /// A commit with a GPU buffer Din is still rendering into waits for it to
    /// be done, as the embedded compositor's do (and anvil's and niri's).
    /// Din's window is scanned out as it is, so without the wait the display
    /// can show a frame Chromium hasn't finished: where frosted windows
    /// overlap, the frame's slowest part, it flickered with what was there
    /// before, and a screenshot, drawn later, never caught it.
    fn new_surface(&mut self, surface: &WlSurface) {
        add_pre_commit_hook::<Self, _>(surface, |state, _dh, surface| {
            let dmabuf = with_states(surface, |states| {
                match states.cached_state.get::<SurfaceAttributes>().pending().buffer.as_ref() {
                    Some(BufferAssignment::NewBuffer(buffer)) => get_dmabuf(buffer).ok().cloned(),
                    _ => None,
                }
            });
            let Some(dmabuf) = dmabuf else { return };
            let Ok((blocker, source)) = dmabuf.generate_blocker(Interest::READ) else { return };
            let Some(client) = surface.client() else { return };
            let ready = state.handle.insert_source(source, move |_, _, state| {
                let dh = state.dh.clone();
                state.client_compositor_state(&client).blocker_cleared(state, &dh);
                Ok(())
            });
            if ready.is_ok() {
                add_blocker(surface, blocker);
            }
        });
    }

    fn commit(&mut self, surface: &WlSurface) {
        on_commit_buffer_handler::<Self>(surface);
        if !is_sync_subsurface(surface) {
            let mut root = surface.clone();
            while let Some(parent) = get_parent(&root) {
                root = parent;
            }
            self.tell_scale(&root);
            if let Some(window) = self.space.elements().find(|w| w.toplevel().is_some_and(|t| t.wl_surface() == &root)) {
                window.on_commit();
            } else if let Some(index) = self
                .pending
                .windows
                .iter()
                .position(|w| w.toplevel().is_some_and(|t| t.wl_surface() == &root))
            {
                let window = self.pending.windows[index].clone();
                let toplevel = window.toplevel().unwrap().clone();
                if !toplevel.is_initial_configure_sent() {
                    if self.din().is_none() {
                        self.configure_din(&toplevel);
                    }
                    toplevel.send_configure();
                } else if with_renderer_surface_state(&root, |s| s.buffer().is_some()).unwrap_or(false) {
                    self.pending.windows.remove(index);
                    window.on_commit();
                    self.map_toplevel(window);
                }
            }
            if self.pip.as_ref().and_then(Window::toplevel).is_some_and(|t| t.wl_surface() == &root) {
                self.place_pip(None);
            }
        }
        self.popups.commit(surface);
        if let Some(PopupKind::Xdg(popup)) = self.popups.find_popup(surface) {
            if !popup.is_initial_configure_sent() {
                let _ = popup.send_configure();
            }
        }
        self.redraw_for_surface(surface);
    }
}

impl XdgShellHandler for State {
    fn xdg_shell_state(&mut self) -> &mut XdgShellState {
        &mut self.xdg_shell_state
    }

    fn new_toplevel(&mut self, surface: ToplevelSurface) {
        self.pending.windows.push(Window::new_wayland_window(surface));
    }

    fn toplevel_destroyed(&mut self, surface: ToplevelSurface) {
        self.pending.windows.retain(|w| w.toplevel() != Some(&surface));
        let window = self.space.elements().find(|w| w.toplevel() == Some(&surface)).cloned();
        if let Some(window) = window {
            self.space.unmap_elem(&window);
            if self.pip.as_ref() == Some(&window) {
                self.pip = None;
            } else {
                info!("Din's window is gone");
                if let Some(pip) = self.pip.take() {
                    self.space.unmap_elem(&pip);
                    if let Some(toplevel) = pip.toplevel() {
                        toplevel.send_close();
                    }
                }
                self.pending.fullscreen = false;
            }
            self.pip_move = None;
            self.queue_redraw_all();
        }
    }

    fn move_request(&mut self, surface: ToplevelSurface, seat: wl_seat::WlSeat, serial: Serial) {
        let Some(window) = self.pip.as_ref().filter(|w| w.toplevel() == Some(&surface)) else { return };
        let Some(pointer) = Seat::<State>::from_resource(&seat).and_then(|s| s.get_pointer()) else { return };
        if !pointer.has_grab(serial) { return; }
        let Some(grab) = pointer.grab_start_data() else { return };
        if grab.focus.as_ref().is_none_or(|(focus, _)| focus != surface.wl_surface()) { return; }
        let Some(window_start) = self.space.element_location(window) else { return };
        self.pip_move = Some(PipMove { button: grab.button, pointer_start: grab.location, window_start });
    }

    fn new_popup(&mut self, surface: PopupSurface, _positioner: PositionerState) {
        self.unconstrain_popup(&surface);
        let _ = self.popups.track_popup(PopupKind::Xdg(surface));
    }

    fn reposition_request(&mut self, surface: PopupSurface, positioner: PositionerState, token: u32) {
        surface.with_pending_state(|state| state.positioner = positioner);
        self.unconstrain_popup(&surface);
        surface.send_repositioned(token);
        let _ = surface.send_configure();
    }

    fn popup_destroyed(&mut self, _surface: PopupSurface) {
        self.queue_redraw_all();
    }

    fn grab(&mut self, surface: PopupSurface, seat: wl_seat::WlSeat, serial: Serial) {
        let Some(seat) = Seat::<State>::from_resource(&seat) else { return };
        let kind = PopupKind::Xdg(surface);
        let Ok(root) = find_popup_root_surface(&kind) else { return };
        let Ok(mut grab) = self.popups.grab_popup::<State>(root, kind, &seat, serial) else { return };
        if let Some(keyboard) = seat.get_keyboard() {
            if keyboard.is_grabbed()
                && !(keyboard.has_grab(serial) || keyboard.has_grab(grab.previous_serial().unwrap_or(serial)))
            {
                grab.ungrab(PopupUngrabStrategy::All);
                return;
            }
            keyboard.set_focus(self, grab.current_grab(), serial);
            keyboard.set_grab(self, PopupKeyboardGrab::new(&grab), serial);
        }
        if let Some(pointer) = seat.get_pointer() {
            if pointer.is_grabbed()
                && !(pointer.has_grab(serial) || pointer.has_grab(grab.previous_serial().unwrap_or_else(|| grab.serial())))
            {
                grab.ungrab(PopupUngrabStrategy::All);
                return;
            }
            pointer.set_grab(self, PopupPointerGrab::new(&grab), serial, Focus::Keep);
        }
    }

    fn fullscreen_request(&mut self, surface: ToplevelSurface, _output: Option<wl_output::WlOutput>) {
        if self.din().and_then(Window::toplevel).is_some_and(|din| din != &surface) { return; }
        self.pending.fullscreen = true;
        self.configure_din(&surface);
        if surface.is_initial_configure_sent() {
            surface.send_pending_configure();
        }
    }

    fn unfullscreen_request(&mut self, surface: ToplevelSurface) {
        if self.din().and_then(Window::toplevel).is_some_and(|din| din != &surface) { return; }
        self.pending.fullscreen = false;
        self.configure_din(&surface);
        if surface.is_initial_configure_sent() {
            surface.send_pending_configure();
        }
    }

    fn maximize_request(&mut self, surface: ToplevelSurface) {
        if surface.is_initial_configure_sent() {
            surface.send_configure();
        }
    }

    fn unmaximize_request(&mut self, surface: ToplevelSurface) {
        if surface.is_initial_configure_sent() {
            surface.send_configure();
        }
    }
}

impl XdgDecorationHandler for State {
    fn new_decoration(&mut self, toplevel: ToplevelSurface) {
        toplevel.with_pending_state(|state| state.decoration_mode = Some(DecorationMode::ServerSide));
    }

    fn request_mode(&mut self, toplevel: ToplevelSurface, _mode: DecorationMode) {
        toplevel.with_pending_state(|state| state.decoration_mode = Some(DecorationMode::ServerSide));
        if toplevel.is_initial_configure_sent() {
            toplevel.send_pending_configure();
        }
    }

    fn unset_mode(&mut self, toplevel: ToplevelSurface) {
        toplevel.with_pending_state(|state| state.decoration_mode = Some(DecorationMode::ServerSide));
        if toplevel.is_initial_configure_sent() {
            toplevel.send_pending_configure();
        }
    }
}

delegate_compositor!(State);
delegate_xdg_shell!(State);
delegate_xdg_decoration!(State);
