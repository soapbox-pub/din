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
//!
//! Din's window also covers the Assistant's area: a stretch past the
//! layout's right edge that no display shows, where Din puts the web pages
//! the Assistant works in out of the user's sight. Din draws them there as
//! it draws any window, at full speed, and whatever is drawn for them (a
//! page's menus, the Passwords autofill) lands there too, never on a screen.
//! It's not a display: not on the layout, in output management or in screen
//! copies, and the pointer never goes there. Its size is
//! DIN_ASSISTANT_AREA (WIDTHxHEIGHT, 1280x800 by default, 0 for none), made
//! no taller than the layout, which Din is told in the same variable; it's
//! there from Din's first frame and only moves with the layout, so it never
//! shifts the screen on its own.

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
    utils::{Logical, Point, Rectangle, SERIAL_COUNTER, Serial, Size, Transform},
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

use super::{pip_wobble::PipWobble, state::{ClientState, State}};

/// The Assistant's area unless DIN_ASSISTANT_AREA says otherwise: the size
/// of its browser windows (src/lib/commands/browserTabs.ts).
const ASSISTANT_AREA: (i32, i32) = (1280, 800);

/// The Assistant's area's size, from DIN_ASSISTANT_AREA: WIDTHxHEIGHT, or 0
/// (or off) for none.
pub fn assistant_area_from_env() -> Option<Size<i32, Logical>> {
    parse_assistant_area(std::env::var("DIN_ASSISTANT_AREA").ok().as_deref())
}

fn parse_assistant_area(value: Option<&str>) -> Option<Size<i32, Logical>> {
    let Some(value) = value.map(str::trim).filter(|v| !v.is_empty()) else {
        return Some(ASSISTANT_AREA.into());
    };
    if value == "0" || value == "off" {
        return None;
    }
    let (w, h) = value.split_once('x')?;
    let (w, h) = (w.trim().parse::<i32>().ok()?, h.trim().parse::<i32>().ok()?);
    ((1..=4096).contains(&w) && (1..=4096).contains(&h)).then(|| (w, h).into())
}

/// Where an area of SIZE goes beside LAYOUT: past its right edge, level
/// with its top, no taller than it.
pub fn assistant_rect(layout: Rectangle<i32, Logical>, size: Size<i32, Logical>) -> Rectangle<i32, Logical> {
    Rectangle::new(
        (layout.loc.x + layout.size.w, layout.loc.y).into(),
        (size.w, size.h.min(layout.size.h).max(1)).into(),
    )
}

/// What a toplevel has been told so far.
#[derive(Default)]
pub struct Pending {
    pub windows: Vec<Window>,
    /// Din asked to be fullscreen (it does, once it's shown).
    pub fullscreen: bool,
}

pub struct PipGrab {
    button: u32,
    pointer_start: Point<f64, Logical>,
    start: Rectangle<i32, Logical>,
    action: PipAction,
}

#[derive(Clone, Copy)]
enum PipAction {
    Move,
    Resize { x: i32, y: i32 },
}

pub struct PipResizeAnchor {
    start: Rectangle<i32, Logical>,
    x: i32,
    y: i32,
    finished: Option<Serial>,
}

impl PipResizeAnchor {
    fn offset(change: i32, direction: i32) -> i32 {
        match direction {
            -1 => change,
            0 => change / 2,
            _ => 0,
        }
    }

    fn position(&self, size: Size<i32, Logical>) -> Point<i32, Logical> {
        // Smithay Size subtraction clamps negative differences to zero.
        let dx = self.start.size.w - size.w;
        let dy = self.start.size.h - size.h;
        self.start.loc + Point::from((Self::offset(dx, self.x), Self::offset(dy, self.y)))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_assistant_area_is_past_the_layout_and_no_taller() {
        assert_eq!(parse_assistant_area(None), Some((1280, 800).into()));
        assert_eq!(parse_assistant_area(Some("0")), None);
        assert_eq!(parse_assistant_area(Some("off")), None);
        assert_eq!(parse_assistant_area(Some("1024x768")), Some((1024, 768).into()));
        assert_eq!(parse_assistant_area(Some("huge")), None);
        let layout = Rectangle::new((0, 0).into(), (2880, 720).into());
        assert_eq!(
            assistant_rect(layout, (1280, 800).into()),
            Rectangle::new((2880, 0).into(), (1280, 720).into()),
        );
    }

    #[test]
    fn growing_from_the_top_left_keeps_the_bottom_right_fixed() {
        let anchor = PipResizeAnchor {
            start: Rectangle::new((328, 389).into(), (284, 160).into()),
            x: -1,
            y: -1,
            finished: None,
        };
        assert_eq!(anchor.position((521, 293).into()), (91, 256).into());
        assert_eq!(anchor.position((142, 80).into()), (470, 469).into());
    }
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
        let layout = self.din_box();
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
    /// translated, so don't use it to identify the window. A page's Document
    /// Picture-in-Picture can't pass for one: Electron 43 opens its page with
    /// no window of its own, and no toplevel reaches us.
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

    pub fn update_pip_grab(&mut self, pointer: Point<f64, Logical>) {
        let Some(grab) = &self.pip_grab else { return };
        let delta = (pointer - grab.pointer_start).to_i32_round();
        let Some(window) = self.pip.clone() else { return };
        match grab.action {
            PipAction::Move => {
                let before = self.space.element_location(&window).unwrap_or(grab.start.loc);
                self.place_pip(Some(grab.start.loc + delta));
                let motion = self.space.element_location(&window).unwrap_or(before) - before;
                if let Some(wobble) = &mut self.pip_wobble {
                    wobble.moved(motion.to_f64(), self.clock.now().into());
                }
            }
            PipAction::Resize { x, y } => {
                let Some(surface) = window.toplevel() else { return };
                let start = grab.start;
                let center = (start.loc + start.size.downscale(2)).to_f64();
                let area = self.space.output_under(center).next()
                    .and_then(|output| self.space.output_geometry(output)).unwrap_or_else(|| self.layout_box());
                let cap = |direction, origin: i32, size: i32, low: i32, high: i32| match direction {
                    -1 => origin + size - low,
                    1 => high - origin,
                    _ => size + 2 * (origin - low).min(high - origin - size),
                };
                let limit = (
                    cap(x, start.loc.x, start.size.w, area.loc.x, area.loc.x + area.size.w),
                    cap(y, start.loc.y, start.size.h, area.loc.y, area.loc.y + area.size.h),
                );
                let (min, max) = with_states(surface.wl_surface(), |states| {
                    let mut cached = states.cached_state.get::<SurfaceCachedState>();
                    let state = cached.current();
                    (state.min_size, state.max_size)
                });
                let h = f64::from(start.size.h);
                let ratio = self.pip_ratio.unwrap_or(f64::from(start.size.w) / h);
                // Project pointer movement onto the allowed resize direction.
                let (dx, dy) = (f64::from(x) * ratio, f64::from(y));
                let change = (dx * f64::from(delta.x) + dy * f64::from(delta.y)) / (dx * dx + dy * dy);
                let bound = |max: i32, limit: i32| f64::from(if max > 0 { limit.min(max) } else { limit });
                let low = f64::from(min.h.max(1)).max(f64::from(min.w.max(1)) / ratio);
                let high = bound(max.h, limit.1).min(bound(max.w, limit.0) / ratio);
                let height = (h + change).clamp(low, high.max(low));
                let size = ((height * ratio).round() as i32, height.round() as i32);
                surface.with_pending_state(|state| {
                    state.states.set(xdg_toplevel::State::Resizing);
                    state.size = Some(size.into());
                });
                surface.send_pending_configure();
            }
        }
    }

    pub fn finish_pip_grab(&mut self, button: u32) {
        if self.pip_grab.as_ref().is_some_and(|grab| grab.button == button) {
            let grab = self.pip_grab.take().unwrap();
            if let Some(wobble) = &mut self.pip_wobble {
                wobble.release(self.clock.now().into());
                self.queue_redraw_all();
            }
            if matches!(grab.action, PipAction::Resize { .. }) {
                if let Some(surface) = self.pip.as_ref().and_then(Window::toplevel) {
                    surface.with_pending_state(|state| state.states.unset(xdg_toplevel::State::Resizing));
                    if let Some(anchor) = &mut self.pip_resize_anchor {
                        anchor.finished = surface.send_pending_configure();
                        if anchor.finished.is_none() {
                            self.pip_resize_anchor = None;
                        }
                    }
                }
            }
        }
    }

    pub fn cancel_pip_grab(&mut self) {
        if let Some(button) = self.pip_grab.as_ref().map(|grab| grab.button) {
            self.finish_pip_grab(button);
        }
    }

    fn start_pip_grab(&mut self, surface: ToplevelSurface, seat: wl_seat::WlSeat, serial: Serial, action: PipAction) {
        if self.accessibility.settings.hide_pip { return; }
        let Some(window) = self.pip.as_ref().filter(|w| w.toplevel() == Some(&surface)) else { return };
        let Some(pointer) = Seat::<State>::from_resource(&seat).and_then(|s| s.get_pointer()) else { return };
        if !pointer.has_grab(serial) || self.pip_grab.is_some() { return; }
        let Some(grab) = pointer.grab_start_data() else { return };
        if grab.focus.as_ref().is_none_or(|(focus, _)| focus != surface.wl_surface()) { return; }
        let Some(loc) = self.space.element_location(window) else { return };
        let start = Rectangle::new(loc, window.geometry().size);
        if start.is_empty() { return; }
        let had_wobble = self.pip_wobble.is_some();
        self.pip_wobble = (matches!(action, PipAction::Move) && self.accessibility.settings.wobbly_pip)
            .then(|| PipWobble::new(start.size, grab.location - loc.to_f64(), self.clock.now().into()));
        self.pip_grab = Some(PipGrab { button: grab.button, pointer_start: grab.location, start, action });
        self.pip_resize_anchor = match action {
            PipAction::Resize { x, y } => {
                self.pip_ratio.get_or_insert(f64::from(start.size.w) / f64::from(start.size.h));
                Some(PipResizeAnchor { start, x, y, finished: None })
            }
            PipAction::Move => None,
        };
        if had_wobble {
            self.queue_redraw_all();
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
        // Where the popup is anchored, on the layout; it's kept on that
        // display, or in the Assistant's area, never brought from there
        // onto a screen.
        let parent = get_popup_toplevel_coords(&PopupKind::Xdg(popup.clone()));
        let anchor = popup.with_pending_state(|state| state.positioner.anchor_rect);
        let point = (window_loc + parent + anchor.loc).to_f64() + anchor.size.to_f64().downscale(2.0);
        let target = self
            .assistant_box()
            .filter(|area| area.to_f64().contains(point))
            .or_else(|| {
                self.space
                    .output_under(point)
                    .next()
                    .or_else(|| self.space.outputs().next())
                    .and_then(|o| self.space.output_geometry(o))
            })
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
            let previous_size = self.pip.as_ref().map(|w| w.geometry().size);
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
            if let Some(window) = self.pip.as_ref().filter(|w| w.toplevel().is_some_and(|t| t.wl_surface() == &root)) {
                let size = window.geometry().size;
                let position = self.pip_resize_anchor.as_ref().map(|anchor| anchor.position(size));
                if position.is_none() && previous_size != Some(size) {
                    self.pip_ratio = None;
                    self.pip_wobble = None;
                }
                // Chromium can commit the final size after release.
                let finished = self.pip_resize_anchor.as_ref().and_then(|a| a.finished);
                if finished.is_some_and(|serial| with_states(&root, |states| {
                    states.data_map.get::<XdgToplevelSurfaceData>()
                        .and_then(|data| data.lock().unwrap().current_serial)
                        .is_some_and(|current| current >= serial)
                })) {
                    self.pip_resize_anchor = None;
                }
                self.place_pip(position);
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
        // Never the Assistant's programs, which would take Din's place
        // (agent.rs); `din screen run --visible` puts them in Din instead.
        if let Some(client) = surface.wl_surface().client() {
            if crate::agent::refused(&self.dh, &client, false) {
                info!("refused a window of one of the Assistant's programs");
                surface.xdg_toplevel().post_error(0u32, crate::agent::REFUSAL);
                return;
            }
        }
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
            self.pip_grab = None;
            self.pip_resize_anchor = None;
            self.pip_wobble = None;
            self.pip_ratio = None;
            self.queue_redraw_all();
        }
    }

    fn move_request(&mut self, surface: ToplevelSurface, seat: wl_seat::WlSeat, serial: Serial) {
        self.start_pip_grab(surface, seat, serial, PipAction::Move);
    }

    fn resize_request(&mut self, surface: ToplevelSurface, seat: wl_seat::WlSeat, serial: Serial, edge: xdg_toplevel::ResizeEdge) {
        use xdg_toplevel::ResizeEdge as E;
        let (x, y) = match edge {
            E::Left => (-1, 0), E::Right => (1, 0),
            E::Top => (0, -1), E::Bottom => (0, 1),
            E::TopLeft => (-1, -1), E::TopRight => (1, -1),
            E::BottomLeft => (-1, 1), E::BottomRight => (1, 1),
            _ => return,
        };
        self.start_pip_grab(surface, seat, serial, PipAction::Resize { x, y });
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
