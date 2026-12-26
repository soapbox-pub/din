//! The screen: the GPU's displays through DRM/KMS, and when frames go to them.
//!
//! One GPU drives everything: the seat's primary one (the one the firmware
//! showed the boot screen on), or failing that the first. Every connected
//! display on it is a head; enabled heads are outputs on the layout, each
//! with a DRM compositor that scans Din's buffer out directly when it can
//! and composites with GLES when it can't.
//!
//! Each output renders on demand. A commit, a moving pointer or a changed
//! cursor queues a frame, which is rendered and committed max_render_time
//! before the next refresh, extrapolated from the last one; while a frame
//! waits for its refresh, the next waits for that. At the refresh, clients
//! hear that their frame is on screen (frame callbacks and presentation
//! feedback), so they draw the next one in the time that's left.
//!
//! A head can also be virtual (virtual_output.rs): a display with no screen,
//! for screen sharing, that's only ever drawn into screen copies. It's drawn
//! as soon as something on it changes, at most twice a refresh, so a copy
//! has what Din just drew rather than waiting on a clock of its own; its
//! refreshes are a steady clock for whatever has it as its main display.
//!
//! While another terminal has the screen (the lock screen's, os/din-lock.py),
//! no display can be lit. One that has to be then, because Din restarted or a
//! monitor was plugged in behind the lock screen, gets a stand-in: it's drawn
//! as a virtual head is, but once a second as nobody sees it, so Din runs and
//! goes on with its work, and it's lit for real once the session has the
//! screen again.

use std::{os::fd::AsFd, time::Duration};

use smithay::{
    backend::{
        allocator::{
            Fourcc,
            format::FormatSet,
            gbm::{GbmAllocator, GbmBufferFlags, GbmDevice},
        },
        drm::{
            DrmDevice, DrmDeviceFd, DrmEvent, DrmEventMetadata, DrmEventTime, DrmNode, NodeType, VrrSupport,
            compositor::{FrameFlags, PrimaryPlaneElement},
            exporter::gbm::GbmFramebufferExporter,
            output::{DrmOutput, DrmOutputManager, DrmOutputRenderElements},
        },
        egl::{EGLContext, EGLDevice, EGLDisplay, context::ContextPriority},
        input::InputEvent,
        libinput::{LibinputInputBackend, LibinputSessionInterface},
        renderer::{
            ImportDma,
            damage::OutputDamageTracker,
            element::{
                RenderElementState, RenderElementStates, default_primary_scanout_output_compare,
                utils::select_dmabuf_feedback,
            },
            gles::GlesRenderer,
        },
        session::{Event as SessionEvent, Session, libseat::LibSeatSession},
        udev::{UdevBackend, UdevEvent, all_gpus, primary_gpu},
    },
    desktop::{
        Space, Window,
        utils::{
            OutputPresentationFeedback, send_frames_surface_tree, surface_presentation_feedback_flags_from_states,
            surface_primary_scanout_output, update_surface_primary_scanout_output,
        },
    },
    input::pointer::CursorImageStatus,
    output::{Mode as WlMode, Output, PhysicalProperties, Scale, Subpixel},
    reexports::{
        calloop::{
            LoopHandle, RegistrationToken,
            timer::{TimeoutAction, Timer},
        },
        drm::control::{Device as ControlDevice, ModeFlags, ModeTypeFlags, connector, crtc, property},
        input::{DeviceCapability, Libinput},
        rustix::fs::OFlags,
        wayland_protocols::wp::{
            linux_dmabuf::zv1::server::zwp_linux_dmabuf_feedback_v1, presentation_time::server::wp_presentation_feedback,
        },
        wayland_server::backend::GlobalId,
    },
    utils::{DeviceFd, Logical, Monotonic, Point, Time, Transform},
    wayland::{
        dmabuf::{DmabufFeedback, DmabufFeedbackBuilder},
        pointer_constraints::{PointerConstraint, with_pointer_constraint},
        presentation::Refresh,
    },
};
use smithay_drm_extras::drm_scanner::{DrmScanEvent, DrmScanner};
use tracing::{debug, info, warn};

use super::{
    edid,
    render::{self, BACKDROP, OutputElement, Scene},
    state::State,
};

type Allocator = GbmAllocator<DrmDeviceFd>;
type Exporter = GbmFramebufferExporter<DrmDeviceFd>;
type Feedback = Option<OutputPresentationFeedback>;
type OutputManager = DrmOutputManager<Allocator, Exporter, Feedback, DrmDeviceFd>;
type Surface = DrmOutput<Allocator, Exporter, Feedback, DrmDeviceFd>;

/// Swapchain formats, in order of preference. 8-bit, like Din's own buffers.
const COLOR_FORMATS: [Fourcc; 2] = [Fourcc::Xrgb8888, Fourcc::Argb8888];

/// How often a stand-in refreshes.
const STAND_IN_REFRESH: Duration = Duration::from_secs(1);

pub struct Backend {
    pub session: LibSeatSession,
    libinput: Libinput,
    /// For their LEDs (caps lock and the like).
    pub keyboards: Vec<smithay::reexports::input::Device>,
    node: DrmNode,
    pub render_node: DrmNode,
    pub renderer: GlesRenderer,
    drm: OutputManager,
    scanner: DrmScanner,
    pub heads: Vec<Head>,
    /// Whether the session has the GPU and input (not on another VT).
    pub active: bool,
    next_id: u64,
    /// How long before a refresh a frame is committed.
    max_render_time: Duration,
    /// Whether gamma tables go out inverted (accessibility.rs).
    pub invert: bool,
}

/// A connected display.
pub struct Head {
    /// Stays the same while the display is connected.
    pub id: u64,
    pub name: String,
    pub kind: Kind,
    pub modes: Vec<smithay::reexports::drm::control::Mode>,
    pub info: edid::Info,
    /// Millimetres.
    pub physical_size: (i32, i32),
    pub output: Output,
    global: Option<GlobalId>,
    /// While enabled.
    pub screen: Option<Screen>,
    /// The configuration, kept while disabled.
    pub mode: smithay::reexports::drm::control::Mode,
    pub position: Point<i32, Logical>,
    pub scale: f64,
    pub transform: Transform,
    /// Entries per channel in the CRTC's gamma table; 0 without one.
    pub gamma_size: u32,
    /// A gamma table a client set (red, green, then blue), to restore after a VT switch.
    pub gamma: Option<Vec<u16>>,
    /// The colour matrix and gamma table blobs set on its CRTC, to destroy when they're replaced.
    ctm_blob: Option<u64>,
    gamma_blob: Option<u64>,
}

/// What a head is.
pub enum Kind {
    Drm { connector: connector::Handle, crtc: crtc::Handle },
    /// A display with no screen, drawn only into screen copies.
    Virtual,
}

/// Marks a virtual head's output.
pub struct VirtualMarker;

pub fn is_virtual(output: &Output) -> bool {
    output.user_data().get::<VirtualMarker>().is_some()
}

/// An enabled head's frames: a DRM output, or a virtual one's damage.
pub struct Screen {
    target: Target,
    feedback: Option<SurfaceFeedback>,
    redraw: Redraw,
    /// Stands in for the refresh after a frame that changed nothing.
    estimated_vblank: Option<RegistrationToken>,
    last_vblank: Option<Duration>,
    refresh: Duration,
    /// Whether the display can vary its refresh (FreeSync, Adaptive-Sync)
    /// without a modeset, and whether it's doing so now: only while a game
    /// is on it (direct.rs).
    vrr: bool,
    vrr_active: bool,
}

enum Target {
    Drm(Surface),
    Virtual {
        damage: Box<OutputDamageTracker>,
        last_render: Option<Duration>,
    },
}

impl Screen {
    /// When the next refresh after NOW is, from the last one.
    ///
    /// The kernel stamps a refresh with when the screen starts showing the
    /// frame, the end of vertical blanking, which is a little after the event
    /// arrives: NOW can be just before LAST. The next refresh is then the one
    /// after it, not "unknown", which rendered a frame at once and left Din's
    /// next frame for the refresh after, a frame late, about half the time.
    fn next_vblank(&self, now: Duration) -> Option<Duration> {
        let last = self.last_vblank?;
        let refresh = self.refresh.max(Duration::from_micros(100));
        if now < last {
            return (last - now < refresh).then_some(last + refresh);
        }
        let periods = ((now - last).as_nanos() / refresh.as_nanos()) as u32 + 1;
        Some(last + refresh * periods)
    }

    fn cancel_timers(&mut self, handle: &LoopHandle<'static, State>) {
        if let Redraw::Scheduled(token) = std::mem::replace(&mut self.redraw, Redraw::Idle) {
            handle.remove(token);
        }
        if let Some(token) = self.estimated_vblank.take() {
            handle.remove(token);
        }
    }
}

/// Dmabuf feedback for surfaces drawn on an output: plain, or with a tranche
/// the display can scan out directly.
#[derive(Clone)]
struct SurfaceFeedback {
    render: DmabufFeedback,
    scanout: DmabufFeedback,
}

enum Redraw {
    Idle,
    /// A frame will be rendered when the timer fires.
    Scheduled(RegistrationToken),
    /// A frame waits for its refresh; AGAIN queues another after it.
    Flipping { again: bool },
}

impl Head {
    pub fn enabled(&self) -> bool {
        self.screen.is_some()
    }

    /// Whether it's a display that couldn't be lit yet, drawn like a virtual one.
    fn stand_in(&self) -> bool {
        matches!(self.kind, Kind::Drm { .. })
            && matches!(self.screen, Some(Screen { target: Target::Virtual { .. }, .. }))
    }

    pub fn crtc(&self) -> Option<crtc::Handle> {
        match self.kind {
            Kind::Drm { crtc, .. } => Some(crtc),
            Kind::Virtual => None,
        }
    }

    fn kind_connector(&self) -> Option<connector::Handle> {
        match self.kind {
            Kind::Drm { connector, .. } => Some(connector),
            Kind::Virtual => None,
        }
    }

    pub fn preferred(&self) -> Option<&smithay::reexports::drm::control::Mode> {
        self.modes.iter().find(|m| m.mode_type().contains(ModeTypeFlags::PREFERRED)).or(self.modes.first())
    }
}

impl Backend {
    pub fn new(handle: &LoopHandle<'static, State>) -> Result<Backend, String> {
        let (session, notifier) = LibSeatSession::new().map_err(|err| format!("no seat session: {err}"))?;
        let seat = session.seat();

        let path = primary_gpu(&seat)
            .ok()
            .flatten()
            .or_else(|| all_gpus(&seat).ok()?.into_iter().next())
            .ok_or("no GPU")?;
        let node = DrmNode::from_path(&path).map_err(|err| format!("{}: {err}", path.display()))?;
        let node = node.node_with_type(NodeType::Primary).and_then(Result::ok).unwrap_or(node);
        info!("using the GPU at {}", path.display());

        let mut session_handle = session.clone();
        let fd = session_handle
            .open(&path, OFlags::RDWR | OFlags::CLOEXEC | OFlags::NOCTTY | OFlags::NONBLOCK)
            .map_err(|err| format!("opening {}: {err}", path.display()))?;
        let fd = DrmDeviceFd::new(DeviceFd::from(fd));
        // The boot screen's picture stays up until the first frame replaces it.
        let (drm, drm_notifier) = DrmDevice::new(fd.clone(), false).map_err(|err| format!("DRM: {err}"))?;
        let gbm = GbmDevice::new(fd).map_err(|err| format!("GBM: {err}"))?;

        // SAFETY: the display and context are only used on this thread.
        let egl = unsafe { EGLDisplay::new(gbm.clone()) }.map_err(|err| format!("EGL: {err}"))?;
        let render_node = EGLDevice::device_for_display(&egl)
            .ok()
            .and_then(|device| device.try_get_render_node().ok().flatten())
            .unwrap_or(node);
        let context =
            EGLContext::new_with_priority(&egl, ContextPriority::High).map_err(|err| format!("EGL context: {err}"))?;
        let renderer = unsafe { GlesRenderer::new(context) }.map_err(|err| format!("GLES: {err}"))?;
        let render_formats = renderer.egl_context().dmabuf_render_formats().clone();

        let allocator = GbmAllocator::new(gbm.clone(), GbmBufferFlags::RENDERING | GbmBufferFlags::SCANOUT);
        let exporter = GbmFramebufferExporter::new(gbm.clone(), Some(render_node));
        let drm = DrmOutputManager::new(drm, allocator, exporter, Some(gbm), COLOR_FORMATS, render_formats);

        handle
            .insert_source(drm_notifier, |event, metadata, state| match event {
                DrmEvent::VBlank(crtc) => state.on_vblank(crtc, metadata),
                DrmEvent::Error(err) => warn!("DRM: {err}"),
            })
            .map_err(|err| format!("DRM events: {err}"))?;

        let mut libinput =
            Libinput::new_with_udev::<LibinputSessionInterface<LibSeatSession>>(session.clone().into());
        libinput.udev_assign_seat(&seat).map_err(|()| "libinput couldn't take the seat".to_string())?;
        // Behind the lock screen the keyboards it opened are dead: resuming,
        // when the session has the screen, opens them again.
        if !session.is_active() {
            libinput.suspend();
        }
        handle
            .insert_source(LibinputInputBackend::new(libinput.clone()), |mut event, _, state| {
                match &mut event {
                    InputEvent::DeviceAdded { device } => {
                        if device.has_capability(DeviceCapability::Keyboard) {
                            if let Some(keyboard) = state.seat.get_keyboard() {
                                device.led_update(keyboard.led_state().into());
                            }
                            state.backend.keyboards.push(device.clone());
                        }
                        if device.has_capability(DeviceCapability::Pointer) {
                            state.pointer_devices += 1;
                            state.queue_redraw_pointer();
                        }
                    }
                    InputEvent::DeviceRemoved { device } => {
                        state.backend.keyboards.retain(|k| k != device);
                        if device.has_capability(DeviceCapability::Pointer) {
                            state.pointer_devices = state.pointer_devices.saturating_sub(1);
                            state.queue_redraw_all();
                        }
                    }
                    _ => {}
                }
                state.process_input(event);
            })
            .map_err(|err| format!("libinput events: {err}"))?;

        handle
            .insert_source(notifier, |event, _, state| match event {
                SessionEvent::PauseSession => {
                    info!("the session is paused");
                    state.backend.active = false;
                    state.backend.libinput.suspend();
                    state.backend.drm.pause();
                    // Frames waiting for a refresh won't see it.
                    for head in &mut state.backend.heads {
                        if let Some(screen) = &mut head.screen {
                            screen.cancel_timers(&state.handle);
                        }
                    }
                }
                SessionEvent::ActivateSession => {
                    info!("the session is active again");
                    if state.backend.libinput.resume().is_err() {
                        warn!("libinput didn't resume");
                    }
                    if let Err(err) = state.backend.drm.activate(false) {
                        warn!("DRM didn't resume: {err}");
                    }
                    state.backend.active = true;
                    for head in &state.backend.heads {
                        if let Some(Screen { target: Target::Drm(surface), .. }) = &head.screen {
                            surface.reset_buffers();
                        }
                    }
                    state.scan_connectors();
                    state.light_stand_ins();
                    state.restore_gamma();
                    state.queue_redraw_all();
                }
            })
            .map_err(|err| format!("session events: {err}"))?;

        let udev = UdevBackend::new(&seat).map_err(|err| format!("udev: {err}"))?;
        let dev_id = node.dev_id();
        handle
            .insert_source(udev, move |event, _, state| match event {
                UdevEvent::Changed { device_id } if device_id == dev_id => state.scan_connectors(),
                UdevEvent::Removed { device_id } if device_id == dev_id => warn!("the GPU went away"),
                _ => {}
            })
            .map_err(|err| format!("udev events: {err}"))?;

        let max_render_time = std::env::var("DIN_MAX_RENDER_TIME")
            .ok()
            .and_then(|v| v.parse::<u64>().ok())
            .map_or(Duration::from_millis(4), Duration::from_millis);

        // Not when Din restarted behind the lock screen.
        let active = session.is_active();
        Ok(Backend {
            session,
            libinput,
            keyboards: Vec::new(),
            node,
            render_node,
            renderer,
            drm,
            scanner: DrmScanner::new(),
            heads: Vec::new(),
            active,
            next_id: 1,
            max_render_time,
            invert: false,
        })
    }

    pub fn seat_name(&self) -> String {
        self.session.seat()
    }

    pub fn head(&self, id: u64) -> Option<&Head> {
        self.heads.iter().find(|h| h.id == id)
    }

    pub fn head_for_output(&self, output: &Output) -> Option<&Head> {
        self.heads.iter().find(|h| &h.output == output)
    }

    /// Sets a CRTC's gamma table, or the identity with RAMP None.
    ///
    /// Through its GAMMA_LUT property where it has one: the legacy gamma
    /// ioctl also resets the colour matrix (CTM), which took the colour
    /// filters (accessibility.rs) straight off again.
    ///
    /// While another terminal has the screen it can't be set; restore_gamma
    /// does once it's back.
    pub fn set_gamma(&mut self, id: u64, ramp: Option<&[u16]>) -> Result<(), String> {
        let Some(index) = self.heads.iter().position(|h| h.id == id) else { return Err("no such display".into()) };
        let size = self.heads[index].gamma_size as usize;
        let Some(crtc) = self.heads[index].crtc().filter(|_| size > 0) else {
            return Err("the display has no gamma table".into());
        };
        let identity = || -> Vec<u16> {
            let one: Vec<u16> = (0..size).map(|i| ((i * 0xffff) / (size - 1).max(1)) as u16).collect();
            [one.as_slice(), one.as_slice(), one.as_slice()].concat()
        };
        let linear = ramp.is_none() && !self.invert;
        let mut ramp = match ramp {
            Some(ramp) if ramp.len() == size * 3 => ramp.to_vec(),
            Some(_) => return Err("the gamma table is the wrong size".into()),
            None => identity(),
        };
        if !self.active {
            return Ok(());
        }
        // Inverted colours (accessibility.rs): each channel's table back to front.
        if self.invert {
            ramp = ramp.chunks(size).flat_map(|channel| channel.iter().rev().copied()).collect();
        }

        let device = self.drm.device();
        if let Some((prop, _)) = crtc_property(device, crtc, b"GAMMA_LUT") {
            let blob = if linear {
                0
            } else {
                let entries = crtc_property(device, crtc, b"GAMMA_LUT_SIZE").map_or(size, |(_, n)| n as usize).max(2);
                let mut bytes = lut_blob(&ramp, size, entries);
                drm_ffi::mode::create_property_blob(device.as_fd(), &mut bytes)
                    .map_err(|err| format!("making the gamma table: {err}"))?
                    .blob_id as u64
            };
            if let Err(err) = device.set_property(crtc, prop, blob) {
                if blob != 0 {
                    let _ = device.destroy_property_blob(blob);
                }
                return Err(format!("setting gamma: {err}"));
            }
            let old = std::mem::replace(&mut self.heads[index].gamma_blob, (blob != 0).then_some(blob));
            if let Some(old) = old {
                let _ = device.destroy_property_blob(old);
            }
            return Ok(());
        }
        let (red, rest) = ramp.split_at(size);
        let (green, blue) = rest.split_at(size);
        device.set_gamma(crtc, red, green, blue).map_err(|err| format!("setting gamma: {err}"))
    }

    /// Sets a CRTC's colour matrix (row by row, for RGB columns), or takes it off with None.
    pub fn set_ctm(&mut self, id: u64, matrix: Option<[f64; 9]>) -> Result<(), String> {
        let Some(index) = self.heads.iter().position(|h| h.id == id) else { return Err("no such display".into()) };
        let Some(crtc) = self.heads[index].crtc() else { return Err("the display has no CRTC".into()) };
        let device = self.drm.device();
        let (prop, _) = crtc_property(device, crtc, b"CTM").ok_or("the display has no colour matrix")?;
        // As with gamma, restore_gamma sets it once the screen is back.
        if !self.active {
            return Ok(());
        }
        let value = match matrix {
            Some(matrix) => {
                // drm_color_ctm: S31.32 sign-magnitude fixed point.
                let fixed: [u64; 9] = matrix.map(|v| {
                    let magnitude = ((v.abs() * (1u64 << 32) as f64) as u64) & !(1 << 63);
                    if v < 0.0 { magnitude | 1 << 63 } else { magnitude }
                });
                match device.create_property_blob(&fixed).map_err(|err| format!("making the matrix: {err}"))? {
                    smithay::reexports::drm::control::property::Value::Blob(blob) => blob,
                    _ => return Err("making the matrix: not a blob".into()),
                }
            }
            None => 0,
        };
        if let Err(err) = device.set_property(crtc, prop, value) {
            if value != 0 {
                let _ = device.destroy_property_blob(value);
            }
            return Err(format!("setting the matrix: {err}"));
        }
        let old = std::mem::replace(&mut self.heads[index].ctm_blob, (value != 0).then_some(value));
        if let Some(old) = old {
            let _ = device.destroy_property_blob(old);
        }
        Ok(())
    }

    fn surface_feedback(&mut self, surface: &Surface) -> Option<SurfaceFeedback> {
        let render_formats = self.renderer.dmabuf_formats();
        let scanout_formats = surface.with_compositor(|compositor| {
            let planes = compositor.surface().planes().clone();
            compositor
                .surface()
                .plane_info()
                .formats
                .iter()
                .copied()
                .chain(planes.overlay.into_iter().flat_map(|p| p.formats))
                .collect::<FormatSet>()
                .intersection(&render_formats)
                .copied()
                .collect::<FormatSet>()
        });
        let builder = DmabufFeedbackBuilder::new(self.render_node.dev_id(), render_formats);
        let render = builder.clone().build().ok()?;
        let scanout = builder
            .add_preference_tranche(
                self.node.dev_id(),
                Some(zwp_linux_dmabuf_feedback_v1::TrancheFlags::Scanout),
                scanout_formats,
            )
            .build()
            .ok()?;
        Some(SurfaceFeedback { render, scanout })
    }
}

fn mode_refresh(mode: &smithay::reexports::drm::control::Mode) -> Duration {
    let mhz = WlMode::from(*mode).refresh.max(1) as f64;
    Duration::from_secs_f64(1000.0 / mhz)
}

impl State {
    /// Picks up displays plugged in or unplugged.
    pub fn scan_connectors(&mut self) {
        let result = match self.backend.scanner.scan_connectors(self.backend.drm.device()) {
            Ok(result) => result,
            Err(err) => {
                warn!("scanning the displays: {err}");
                return;
            }
        };
        let mut changed = false;
        for event in result {
            match event {
                DrmScanEvent::Connected { connector, crtc: Some(crtc) } => {
                    self.add_head(connector, crtc);
                    changed = true;
                }
                DrmScanEvent::Connected { connector, crtc: None } => {
                    warn!("no CRTC is free for {:?}-{}", connector.interface(), connector.interface_id());
                }
                DrmScanEvent::Disconnected { connector, .. } => {
                    self.remove_head(connector.handle());
                    changed = true;
                }
            }
        }
        if changed {
            self.light_a_display();
            self.layout_changed();
        }
    }

    /// Lights a display when none is on: the only one that was has been
    /// unplugged (a docked laptop's monitor, its own panel switched off while
    /// the lid was shut), and nothing else would turn one on again. The
    /// laptop's own panel first, then whichever can be; Din puts back an
    /// arrangement it remembers. A stand-in is as good as lit only while the
    /// session doesn't have the screen.
    fn light_a_display(&mut self) {
        let active = self.backend.active;
        let physical = |h: &&Head| matches!(h.kind, Kind::Drm { .. });
        if self.backend.heads.iter().filter(physical).any(|h| h.enabled() && !(active && h.stand_in())) {
            return;
        }
        let internal = |h: &Head| ["eDP", "LVDS", "DSI"].iter().any(|p| h.name.starts_with(p));
        let mut heads: Vec<(bool, u64)> =
            self.backend.heads.iter().filter(physical).map(|h| (!internal(h), h.id)).collect();
        heads.sort_by_key(|(external, _)| *external);
        for (_, id) in heads {
            let x = self.layout_right();
            // A stand-in has its place already.
            if let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id && !h.enabled()) {
                head.position = (x, 0).into();
            }
            if self.light_head(id) {
                return;
            }
        }
    }

    /// Lights head ID, at the monitor's own choice of mode if the one it has
    /// can't be: the fastest rate may be more than the link carries. Gives
    /// whether it's on.
    fn light_head(&mut self, id: u64) -> bool {
        let Err(err) = self.enable_head(id) else { return true };
        warn!("{err}");
        let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id) else { return false };
        let Some(preferred) = head.preferred().copied().filter(|m| *m != head.mode) else { return false };
        let wanted = std::mem::replace(&mut head.mode, preferred);
        let Err(err) = self.enable_head(id) else { return true };
        warn!("{err}");
        if let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id) {
            head.mode = wanted;
        }
        false
    }

    /// Lights the displays that have only had a stand-in, and one if none is
    /// on, now that the session has the screen. One that still can't be is
    /// turned off if another is on, so nothing is left where it can't be
    /// seen; if none is, Din keeps running on it, and it's tried again the
    /// next time the displays change or the session gets the screen.
    fn light_stand_ins(&mut self) {
        let ids: Vec<u64> = self.backend.heads.iter().filter(|h| h.stand_in()).map(|h| h.id).collect();
        let dark = !self.backend.heads.iter().any(Head::enabled);
        for id in &ids {
            self.light_head(*id);
        }
        self.light_a_display();
        if self.backend.heads.iter().any(|h| matches!(h.kind, Kind::Drm { .. }) && h.enabled() && !h.stand_in()) {
            for id in &ids {
                if self.backend.head(*id).is_some_and(Head::stand_in) {
                    self.disable_head(*id);
                }
            }
        }
        if dark || !ids.is_empty() {
            self.layout_changed();
        }
    }

    fn add_head(&mut self, connector: connector::Info, crtc: crtc::Handle) {
        let name = format!("{}-{}", connector.interface().as_str(), connector.interface_id());
        let modes = connector.modes().to_vec();
        if modes.is_empty() {
            warn!("{name} has no modes");
            return;
        }
        let device = self.backend.drm.device();
        let info = edid::for_connector(device, connector.handle());
        let gamma_size = device.get_crtc(crtc).map(|c| c.gamma_length()).unwrap_or(0);
        let (w, h) = connector.size().unwrap_or((0, 0));
        let output = Output::new(
            name.clone(),
            PhysicalProperties {
                size: (w as i32, h as i32).into(),
                subpixel: Subpixel::from(connector.subpixel()),
                make: info.make.clone(),
                model: info.model.clone(),
            },
        );
        let id = self.backend.next_id;
        self.backend.next_id += 1;
        let preferred = *modes
            .iter()
            .find(|m| m.mode_type().contains(ModeTypeFlags::PREFERRED))
            .unwrap_or(&modes[0]);
        output.set_preferred(WlMode::from(preferred));
        // The native resolution at the fastest rate it has: a monitor's
        // preferred mode is usually 60 Hz, even one made for 165. Din puts
        // back a rate the user chose (electron/main.mts).
        let mode = *modes
            .iter()
            .filter(|m| m.size() == preferred.size() && !m.flags().contains(ModeFlags::INTERLACE))
            .max_by_key(|m| WlMode::from(**m).refresh)
            .unwrap_or(&preferred);
        // To the right of the displays already on, as a new monitor goes;
        // Din puts back an arrangement it remembers.
        let x = self.layout_right();
        info!("{name} is connected ({} {}), at {}x{}", info.make, info.model, mode.size().0, mode.size().1);
        self.backend.heads.push(Head {
            id,
            name,
            kind: Kind::Drm { connector: connector.handle(), crtc },
            modes,
            info,
            physical_size: (w as i32, h as i32),
            output,
            global: None,
            screen: None,
            mode,
            position: (x, 0).into(),
            scale: 1.0,
            transform: Transform::Normal,
            gamma_size,
            gamma: None,
            ctm_blob: None,
            gamma_blob: None,
        });
        self.light_head(id);
    }

    fn remove_head(&mut self, connector: connector::Handle) {
        let Some(head) = self
            .backend
            .heads
            .iter()
            .find(|h| matches!(h.kind, Kind::Drm { connector: c, .. } if c == connector))
        else {
            return;
        };
        self.remove_head_id(head.id);
    }

    /// Adds a virtual head, MAKE MODEL, of WIDTH x HEIGHT at REFRESH mHz, to
    /// the right of the displays that are on, and gives its id and name.
    pub fn add_virtual_head(&mut self, make: String, model: String, width: u16, height: u16, refresh: u32) -> Result<(u64, String), String> {
        let n = (1..).find(|n| !self.backend.heads.iter().any(|h| h.name == format!("HEADLESS-{n}"))).unwrap_or(1);
        let name = format!("HEADLESS-{n}");
        let mode = virtual_mode(width, height, refresh, true);
        let mut modes = vec![mode];
        for (w, h) in [(3840, 2160), (2560, 1440), (1920, 1200), (1920, 1080), (1280, 800), (1280, 720)] {
            if (w, h) != (width, height) {
                modes.push(virtual_mode(w, h, refresh, false));
            }
        }
        let output = Output::new(
            name.clone(),
            PhysicalProperties { size: (0, 0).into(), subpixel: Subpixel::Unknown, make: make.clone(), model: model.clone() },
        );
        output.user_data().insert_if_missing(|| VirtualMarker);
        output.set_preferred(WlMode::from(mode));
        let id = self.backend.next_id;
        self.backend.next_id += 1;
        let x = self.layout_right();
        info!("{name} is added ({make} {model}), at {width}x{height}");
        self.backend.heads.push(Head {
            id,
            name: name.clone(),
            kind: Kind::Virtual,
            modes,
            info: edid::Info { make, model, serial: String::new() },
            physical_size: (0, 0),
            output,
            global: None,
            screen: None,
            mode,
            position: (x, 0).into(),
            scale: 1.0,
            transform: Transform::Normal,
            gamma_size: 0,
            gamma: None,
            ctm_blob: None,
            gamma_blob: None,
        });
        if let Err(err) = self.enable_head(id) {
            self.backend.heads.retain(|h| h.id != id);
            return Err(err);
        }
        self.layout_changed();
        Ok((id, name))
    }

    /// Forgets head ID, which is gone.
    pub fn remove_head_id(&mut self, id: u64) {
        let Some(index) = self.backend.heads.iter().position(|h| h.id == id) else { return };
        self.disable_head(id);
        let head = self.backend.heads.remove(index);
        info!("{} is disconnected", head.name);
        self.gamma.head_removed(id);
        self.screencopy.head_removed(id);
    }

    /// The right edge of the displays that are on.
    fn layout_right(&self) -> i32 {
        self.space
            .outputs()
            .filter_map(|o| self.space.output_geometry(o))
            .map(|g| g.loc.x + g.size.w)
            .max()
            .unwrap_or(0)
    }

    /// Lights head ID with its configuration (or applies it to a lit one).
    pub fn enable_head(&mut self, id: u64) -> Result<(), String> {
        let Some(index) = self.backend.heads.iter().position(|h| h.id == id) else {
            return Err("no such display".into());
        };
        let now: Duration = self.clock.now().into();
        let Backend { heads, drm, renderer, active, .. } = &mut self.backend;
        let head = &mut heads[index];
        let output = head.output.clone();
        output.change_current_state(
            Some(WlMode::from(head.mode)),
            Some(head.transform),
            Some(Scale::Fractional(head.scale)),
            Some(head.position),
        );
        let elements = DrmOutputRenderElements::<GlesRenderer, OutputElement>::default();
        // A stand-in is lit afresh once the session has the screen, and stays
        // as it is, with its output, if that fails.
        let waiting = head.stand_in();
        let relight = *active && waiting;
        if let Some(screen) = head.screen.as_mut().filter(|_| !relight) {
            let changed = match &mut screen.target {
                Target::Drm(surface) if surface.with_compositor(|c| c.pending_mode()) != head.mode => {
                    surface
                        .use_mode(head.mode, renderer, &elements)
                        .map_err(|err| format!("{}: setting the mode: {err}", head.name))?;
                    true
                }
                Target::Drm(_) => false,
                Target::Virtual { .. } => !waiting && mode_refresh(&head.mode) != screen.refresh,
            };
            if changed {
                screen.refresh = mode_refresh(&head.mode);
                screen.last_vblank = None;
            }
        } else {
            let virtual_target =
                || Target::Virtual { damage: Box::new(OutputDamageTracker::from_output(&output)), last_render: None };
            let mut stand_in = false;
            let target = match head.kind {
                Kind::Drm { connector, crtc } => {
                    match drm.initialize_output::<_, OutputElement>(crtc, head.mode, &[connector], &output, None, renderer, &elements) {
                        Ok(surface) => Target::Drm(surface),
                        Err(_) if !*active => {
                            stand_in = true;
                            virtual_target()
                        }
                        Err(err) => return Err(format!("{}: lighting it: {err}", head.name)),
                    }
                }
                Kind::Virtual => virtual_target(),
            };
            // A virtual display's refreshes count from when it's on.
            let last_vblank = matches!(target, Target::Virtual { .. }).then_some(now);
            let vrr = match (&target, head.kind_connector()) {
                (Target::Drm(surface), Some(connector)) => {
                    surface.with_compositor(|c| c.vrr_supported(connector)).ok() == Some(VrrSupport::Supported)
                }
                _ => false,
            };
            if let Some(mut before) = head.screen.take() {
                before.cancel_timers(&self.handle);
            }
            if head.global.is_none() {
                head.global = Some(output.create_global::<State>(&self.dh));
            }
            head.screen = Some(Screen {
                target,
                feedback: None,
                redraw: Redraw::Idle,
                estimated_vblank: None,
                last_vblank,
                refresh: if stand_in { STAND_IN_REFRESH } else { mode_refresh(&head.mode) },
                vrr,
                vrr_active: false,
            });
            if stand_in {
                info!("{} waits for the session to have the screen", head.name);
            } else {
                info!("{} is on{}", head.name, if vrr { ", with variable refresh for games" } else { "" });
            }
        }
        let position = head.position;
        // Which formats it can scan out may have changed with the mode.
        let screen = self.backend.heads[index].screen.take().unwrap();
        let feedback = match &screen.target {
            Target::Drm(surface) => self.backend.surface_feedback(surface),
            Target::Virtual { .. } => None,
        };
        self.backend.heads[index].screen = Some(Screen { feedback, ..screen });
        self.space.map_output(&output, position);
        if let Some(gamma) = self.backend.heads[index].gamma.clone() {
            let _ = self.backend.set_gamma(id, Some(&gamma));
        }
        if self.accessibility.settings.filter != Default::default() {
            self.apply_color_filter_to(id);
        }
        self.queue_redraw(id);
        Ok(())
    }

    /// Turns head ID off; it stays a head, for turning on again.
    pub fn disable_head(&mut self, id: u64) {
        let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id) else { return };
        let Some(mut screen) = head.screen.take() else { return };
        screen.cancel_timers(&self.handle);
        drop(screen);
        info!("{} is off", head.name);
        if let Some(global) = head.global.take() {
            // Clients get time to let go of the output before it's gone.
            self.dh.disable_global::<State>(global.clone());
            let dh = self.dh.clone();
            let _ = self.handle.insert_source(Timer::from_duration(Duration::from_secs(10)), move |_, _, _| {
                dh.remove_global::<State>(global.clone());
                TimeoutAction::Drop
            });
        }
        let output = head.output.clone();
        self.space.unmap_output(&output);
        self.screencopy.head_disabled(id);
    }

    /// Queues a frame for head ID.
    pub fn queue_redraw(&mut self, id: u64) {
        if !self.backend.active && !self.backend.head(id).is_some_and(Head::stand_in) {
            return;
        }
        let now: Duration = self.clock.now().into();
        let max_render_time = self.backend.max_render_time;
        let Some(screen) = self.backend.heads.iter_mut().find(|h| h.id == id).and_then(|h| h.screen.as_mut()) else {
            return;
        };
        match &mut screen.redraw {
            Redraw::Scheduled(_) => {}
            Redraw::Flipping { again } => *again = true,
            Redraw::Idle => {
                let delay = match &screen.target {
                    // The display waits for the frame: it goes as soon as
                    // it's there.
                    Target::Drm(_) if screen.vrr_active => Duration::ZERO,
                    Target::Drm(_) => screen
                        .next_vblank(now)
                        .map_or(Duration::ZERO, |next| next.saturating_sub(max_render_time).saturating_sub(now)),
                    // Twice a refresh at most: the pointer moves far more often.
                    Target::Virtual { last_render, .. } => {
                        last_render.map_or(Duration::ZERO, |last| (last + screen.refresh / 2).saturating_sub(now))
                    }
                };
                let token = self
                    .handle
                    .insert_source(Timer::from_duration(delay), move |_, _, state| {
                        state.render(id);
                        TimeoutAction::Drop
                    })
                    .expect("frame timer");
                screen.redraw = Redraw::Scheduled(token);
            }
        }
    }

    pub fn queue_redraw_all(&mut self) {
        let ids: Vec<u64> = self.backend.heads.iter().filter(|h| h.enabled()).map(|h| h.id).collect();
        for id in ids {
            self.queue_redraw(id);
        }
    }

    /// Queues frames where the pointer is drawn.
    pub fn queue_redraw_pointer(&mut self) {
        let Some(pointer) = self.seat.get_pointer() else { return };
        let location = pointer.current_location();
        let ids: Vec<u64> = self
            .backend
            .heads
            .iter()
            .filter(|h| {
                self.space.output_geometry(&h.output).is_some_and(|g| g.to_f64().contains(location))
            })
            .map(|h| h.id)
            .collect();
        for id in ids {
            self.queue_redraw(id);
        }
    }

    /// Whether there's a pointer to draw: Din is up, with a mouse or touchpad.
    pub fn pointer_visible(&self) -> bool {
        self.space.elements().next().is_some() && self.pointer_devices > 0 && !self.pointer_locked()
    }

    /// Whether Din holds the pointer locked (a game's mouse-look), in which
    /// case there's no pointer to see: it would only sit frozen where the
    /// lock began, over the game, until it ended.
    pub fn pointer_locked(&self) -> bool {
        let Some(pointer) = self.seat.get_pointer() else { return false };
        let Some((surface, _)) = self.surface_under(pointer.current_location()) else { return false };
        with_pointer_constraint(&surface, &pointer, |constraint| {
            constraint.is_some_and(|c| c.is_active() && matches!(&*c, PointerConstraint::Locked(_)))
        })
    }

    fn render(&mut self, id: u64) {
        if !self.backend.active && !self.backend.head(id).is_some_and(Head::stand_in) {
            return;
        }
        let pointer =
            self.pointer_visible().then(|| self.seat.get_pointer().map(|p| p.current_location())).flatten();
        let Some(index) = self.backend.heads.iter().position(|h| h.id == id) else { return };
        let input_popup = self.input_popup();
        let pip_wobble = self.pip_wobble_frame();
        let Backend { heads, renderer, .. } = &mut self.backend;
        let head = &mut heads[index];
        let Some(screen) = head.screen.as_mut() else { return };
        screen.redraw = Redraw::Idle;
        let output = head.output.clone();
        let Some(area) = self.space.output_geometry(&output) else { return };
        let scale = output.current_scale().fractional_scale();
        let wants_vrr = screen.vrr && self.direct.element().is_some_and(|(_, rect)| rect.overlaps(area));
        if let (Target::Drm(surface), true) = (&screen.target, wants_vrr != screen.vrr_active) {
            match surface.with_compositor(|c| c.use_vrr(wants_vrr)) {
                Ok(()) => {
                    screen.vrr_active = wants_vrr;
                    info!("{}: variable refresh {}", head.name, if wants_vrr { "on" } else { "off" });
                }
                Err(err) => {
                    warn!("{}: variable refresh: {err}", head.name);
                    screen.vrr = false;
                }
            }
        }
        // A changing pointer or PiP spring needs another frame.
        let now: Duration = self.clock.now().into();
        let growing = (self.shake.step(now) && pointer.is_some_and(|p| area.to_f64().contains(p))) || pip_wobble.is_some();
        let virtual_wobble = pip_wobble.is_some() && is_virtual(&output);
        let mut scene = Scene {
            space: &self.space,
            pip: self.pip.as_ref(),
            hide_pip: self.accessibility.settings.hide_pip,
            pip_wobble,
            pointer,
            cursor_status: &self.cursor_status,
            cursors: &mut self.cursor,
            magnify: self.shake.scale(),
            dnd_icon: self.dnd_icon.as_ref(),
            input_popup,
            zoom: self.accessibility.zoom,
            direct: self.direct.element(),
        };
        let elements = render::elements(&mut scene, renderer, area, scale, true);
        let (damaged, states) = match &mut screen.target {
            Target::Drm(surface) => {
                let (damaged, states) = match surface.render_frame(renderer, &elements, BACKDROP, FrameFlags::DEFAULT) {
                    Ok(frame) => {
                        // Without a KMS fence the driver can read the old
                        // pixels from the swapchain before GLES repaints them.
                        // needs_sync() is only true where it has none to take
                        // (no IN_FENCE_FD or syncobj: legacy KMS, bochs in
                        // QEMU, older NVIDIA), and smithay leaves the wait to
                        // its caller there; amdgpu and i915 never wait here.
                        if !frame.is_empty && frame.needs_sync()
                            && let PrimaryPlaneElement::Swapchain(primary) = &frame.primary_element
                            && let Err(err) = primary.sync.wait()
                        {
                            warn!("{}: waiting for the rendered frame: {err}", head.name);
                            surface.reset_buffers();
                            return;
                        }
                        (!frame.is_empty, frame.states)
                    }
                    Err(err) => {
                        warn!("{}: rendering: {err}", head.name);
                        return;
                    }
                };
                update_primary_scanout_output(&self.space, &output, &self.cursor_status, self.dnd_icon.as_ref().map(|i| &i.surface), &states);
                if damaged {
                    let feedback = presentation_feedback(&output, &self.space, &states);
                    match surface.queue_frame(Some(feedback)) {
                        Ok(()) => screen.redraw = Redraw::Flipping { again: growing },
                        Err(err) => warn!("{}: queueing a frame: {err}", head.name),
                    }
                } else {
                    // Nothing changed on screen. Whoever drew hears at the refresh the
                    // frame would have made, so a client committing nothing new
                    // doesn't spin.
                    let delay = screen.next_vblank(now).map_or(screen.refresh, |next| next - now);
                    let token = self
                        .handle
                        .insert_source(Timer::from_duration(delay), move |_, _, state| {
                            state.on_estimated_vblank(id);
                            TimeoutAction::Drop
                        })
                        .expect("frame timer");
                    screen.estimated_vblank = Some(token);
                    screen.redraw = Redraw::Flipping { again: growing };
                }
                (damaged, states)
            }
            Target::Virtual { damage, last_render } => {
                let (damaged, states) = match damage.damage_output(1, &elements) {
                    Ok((damage, states)) => (damage.is_some_and(|d| !d.is_empty()), states),
                    Err(err) => {
                        warn!("{}: {err:?}", head.name);
                        return;
                    }
                };
                *last_render = Some(now);
                update_primary_scanout_output(&self.space, &output, &self.cursor_status, self.dnd_icon.as_ref().map(|i| &i.surface), &states);
                // Whatever has it as its main display hears at its next refresh.
                if screen.estimated_vblank.is_none() {
                    let at = screen.next_vblank(now).unwrap_or(now + screen.refresh);
                    let token = self
                        .handle
                        .insert_source(Timer::from_duration(at - now), move |_, _, state| {
                            state.on_virtual_vblank(id, at);
                            TimeoutAction::Drop
                        })
                        .expect("frame timer");
                    screen.estimated_vblank = Some(token);
                }
                (damaged, states)
            }
        };
        let feedback = screen.feedback.clone();
        drop(elements);
        if let Some(feedback) = feedback {
            send_dmabuf_feedback(&self.space, &output, &states, &feedback);
        }
        self.direct_rendered(area);
        self.after_render(id, damaged);
        if virtual_wobble {
            self.queue_redraw(id);
        }
    }

    fn on_estimated_vblank(&mut self, id: u64) {
        let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id) else { return };
        let Some(screen) = head.screen.as_mut() else { return };
        screen.estimated_vblank = None;
        let again = matches!(screen.redraw, Redraw::Flipping { again: true });
        screen.redraw = Redraw::Idle;
        let output = head.output.clone();
        self.send_frames(&output);
        self.direct_refreshed(&output);
        if again {
            self.queue_redraw(id);
        }
    }

    /// A virtual head's refresh, at AT.
    fn on_virtual_vblank(&mut self, id: u64, at: Duration) {
        let Some(head) = self.backend.heads.iter_mut().find(|h| h.id == id) else { return };
        let Some(screen) = head.screen.as_mut() else { return };
        screen.estimated_vblank = None;
        screen.last_vblank = Some(at);
        let output = head.output.clone();
        self.send_frames(&output);
        self.direct_refreshed(&output);
    }

    fn on_vblank(&mut self, crtc: crtc::Handle, metadata: &mut Option<DrmEventMetadata>) {
        let now: Duration = self.clock.now().into();
        let Some(head) = self.backend.heads.iter_mut().find(|h| h.crtc() == Some(crtc)) else { return };
        let Some(screen) = head.screen.as_mut() else { return };
        let Target::Drm(surface) = &mut screen.target else { return };
        let (time, flags) = match metadata.as_ref().map(|m| m.time) {
            Some(DrmEventTime::Monotonic(tp)) if !tp.is_zero() => (
                tp,
                wp_presentation_feedback::Kind::Vsync
                    | wp_presentation_feedback::Kind::HwClock
                    | wp_presentation_feedback::Kind::HwCompletion,
            ),
            _ => (now, wp_presentation_feedback::Kind::Vsync),
        };
        let sequence = metadata.as_ref().map_or(0, |m| m.sequence) as u64;
        match surface.frame_submitted() {
            Ok(Some(Some(mut feedback))) => {
                feedback.presented::<_, Monotonic>(Time::from(time), Refresh::fixed(screen.refresh), sequence, flags)
            }
            Ok(_) => {}
            Err(err) => debug!("{}: {err}", head.name),
        }
        screen.last_vblank = Some(time);
        let again = matches!(screen.redraw, Redraw::Flipping { again: true });
        if matches!(screen.redraw, Redraw::Flipping { .. }) {
            screen.redraw = Redraw::Idle;
        }
        let id = head.id;
        let output = head.output.clone();
        self.send_frames(&output);
        self.direct_refreshed(&output);
        if again {
            self.queue_redraw(id);
        }
    }

    /// Tells what's drawn on OUTPUT to draw its next frame.
    fn send_frames(&self, output: &Output) {
        let now = self.clock.now();
        let throttle = Some(Duration::from_secs(1));
        // Under a game covering every display, Din's window is unseen: it
        // hears once a second, as anything off screen.
        let hidden = self.direct_covers_everything();
        for window in self.space.elements() {
            if self.space.outputs_for_element(window).contains(output) {
                let pip = Some(window) == self.pip.as_ref();
                if (pip && self.accessibility.settings.hide_pip) || (!pip && hidden) {
                    window.send_frame(output, now, throttle, |_, _| None);
                } else {
                    window.send_frame(output, now, throttle, surface_primary_scanout_output);
                }
            }
        }
        if let CursorImageStatus::Surface(surface) = &self.cursor_status {
            send_frames_surface_tree(surface, output, now, throttle, |_, _| Some(output.clone()));
        }
        if let Some(icon) = &self.dnd_icon {
            send_frames_surface_tree(&icon.surface, output, now, throttle, |_, _| Some(output.clone()));
        }
        if let Some((surface, at)) = self.input_popup() {
            if self.space.output_geometry(output).is_some_and(|area| {
                area.overlaps(smithay::desktop::utils::bbox_from_surface_tree(&surface, at))
            }) {
                send_frames_surface_tree(&surface, output, now, throttle, |_, _| Some(output.clone()));
            }
        }
    }

    /// Puts the gamma tables back as they should be, after another VT had the
    /// GPU: clients' own, and none where night light ended meanwhile.
    fn restore_gamma(&mut self) {
        let tables: Vec<(u64, Option<Vec<u16>>)> =
            self.backend.heads.iter().filter(|h| h.enabled()).map(|h| (h.id, h.gamma.clone())).collect();
        for (id, gamma) in tables {
            let _ = self.backend.set_gamma(id, gamma.as_deref());
        }
        // The colour filter, which another VT may have changed too, or which
        // was turned off meanwhile.
        if self.accessibility.settings.filter != Default::default()
            || self.backend.heads.iter().any(|h| h.ctm_blob.is_some())
        {
            for head in &mut self.backend.heads {
                head.ctm_blob = None;
                head.gamma_blob = None;
            }
            self.apply_color_filter();
        }
    }
}

/// A CRTC property by NAME, with its value.
fn crtc_property(device: &impl ControlDevice, crtc: crtc::Handle, name: &[u8]) -> Option<(property::Handle, u64)> {
    let props = device.get_properties(crtc).ok()?;
    props
        .iter()
        .find(|(handle, _)| device.get_property(**handle).is_ok_and(|info| info.name().to_bytes() == name))
        .map(|(handle, value)| (*handle, *value))
}

/// RAMP (SIZE reds, greens, then blues) as ENTRIES drm_color_lut entries,
/// interpolated between its own.
fn lut_blob(ramp: &[u16], size: usize, entries: usize) -> Vec<u8> {
    let channel = |c: usize, at: f64| -> u16 {
        let table = &ramp[c * size..(c + 1) * size];
        let i = at.floor() as usize;
        let j = (i + 1).min(size - 1);
        let t = at - i as f64;
        (table[i] as f64 * (1.0 - t) + table[j] as f64 * t).round() as u16
    };
    let mut bytes = Vec::with_capacity(entries * 8);
    for e in 0..entries {
        let at = e as f64 * (size - 1) as f64 / (entries - 1) as f64;
        for value in [channel(0, at), channel(1, at), channel(2, at), 0] {
            bytes.extend_from_slice(&value.to_ne_bytes());
        }
    }
    bytes
}

fn update_primary_scanout_output(
    space: &Space<Window>,
    output: &Output,
    cursor: &CursorImageStatus,
    dnd_icon: Option<&smithay::reexports::wayland_server::protocol::wl_surface::WlSurface>,
    states: &RenderElementStates,
) {
    let compare = prefer_screens;
    for window in space.elements() {
        window.with_surfaces(|surface, data| {
            update_surface_primary_scanout_output(surface, output, data, states, compare);
        });
    }
    let surfaces = [
        match cursor {
            CursorImageStatus::Surface(surface) => Some(surface),
            _ => None,
        },
        dnd_icon,
    ];
    for surface in surfaces.into_iter().flatten() {
        smithay::desktop::utils::with_surfaces_surface_tree(surface, |surface, data| {
            update_surface_primary_scanout_output(surface, output, data, states, compare);
        });
    }
}

/// Which of two outputs a surface is mainly on, for its frame callbacks and
/// the like: a screen rather than a virtual display, whose refreshes aren't a
/// screen's, else smithay's choice.
fn prefer_screens<'a>(
    current: &'a Output,
    current_state: &'a RenderElementState,
    next: &'a Output,
    next_state: &'a RenderElementState,
) -> &'a Output {
    match (is_virtual(current), is_virtual(next)) {
        (true, false) => next,
        (false, true) => current,
        _ => default_primary_scanout_output_compare(current, current_state, next, next_state),
    }
}

/// A virtual display's mode: WIDTH x HEIGHT at REFRESH mHz (0 for 60 Hz),
/// with blanking only so the refresh comes out right.
fn virtual_mode(width: u16, height: u16, refresh: u32, preferred: bool) -> smithay::reexports::drm::control::Mode {
    let refresh = if refresh == 0 { 60_000 } else { refresh.clamp(1_000, 240_000) };
    let (htotal, vtotal) = (width.saturating_add(160), height.saturating_add(40));
    let clock = (htotal as u64 * vtotal as u64 * refresh as u64 / 1_000_000) as u32;
    let mut name = [0; 32];
    for (to, from) in name.iter_mut().zip(format!("{width}x{height}").bytes()) {
        *to = from as std::ffi::c_char;
    }
    drm_ffi::drm_mode_modeinfo {
        clock,
        hdisplay: width,
        hsync_start: width + 48,
        hsync_end: width + 80,
        htotal,
        hskew: 0,
        vdisplay: height,
        vsync_start: height + 3,
        vsync_end: height + 9,
        vtotal,
        vscan: 0,
        vrefresh: (refresh + 500) / 1000,
        flags: 0,
        type_: if preferred { drm_ffi::DRM_MODE_TYPE_PREFERRED | drm_ffi::DRM_MODE_TYPE_USERDEF } else { drm_ffi::DRM_MODE_TYPE_USERDEF },
        name,
    }
    .into()
}

fn presentation_feedback(output: &Output, space: &Space<Window>, states: &RenderElementStates) -> OutputPresentationFeedback {
    let mut feedback = OutputPresentationFeedback::new(output);
    for window in space.elements() {
        if space.outputs_for_element(window).contains(output) {
            window.take_presentation_feedback(&mut feedback, surface_primary_scanout_output, |surface, _| {
                surface_presentation_feedback_flags_from_states(surface, states)
            });
        }
    }
    feedback
}

fn send_dmabuf_feedback(space: &Space<Window>, output: &Output, states: &RenderElementStates, feedback: &SurfaceFeedback) {
    for window in space.elements() {
        if space.outputs_for_element(window).contains(output) {
            window.send_dmabuf_feedback(output, surface_primary_scanout_output, |surface, _| {
                select_dmabuf_feedback(surface, states, &feedback.render, &feedback.scanout)
            });
        }
    }
}
