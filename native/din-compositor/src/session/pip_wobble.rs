//! The desktop's Compiz spring model (src/lib/wobbly.ts) for native PiP.
//! Both paint its four outer points as a projective quad. PiP's compositor
//! geometry stays put during recoil so its controls don't chase the animation.

use std::time::Duration;

use smithay::{
    backend::renderer::{
        ImportMem, Texture,
        element::{Element, Id, RenderElement, surface::{WaylandSurfaceRenderElement, WaylandSurfaceTexture}},
        gles::{GlesError, GlesFrame, GlesRenderer, GlesTexProgram, GlesTexture, Uniform, UniformName, UniformType, UniformValue},
        utils::{CommitCounter, DamageSet},
    },
    utils::{Buffer, Logical, Physical, Point, Rectangle, Scale, Size},
};

type Vec2 = Point<f64, Logical>;
type Mat3 = [f64; 9];

#[derive(Clone, Copy, Default)]
struct Mass {
    offset: Vec2,
    velocity: Vec2,
}

pub struct PipWobble {
    size: Size<i32, Logical>,
    masses: [Mass; 16],
    anchor: Option<usize>,
    time: Duration,
    unsettled: bool,
}

impl PipWobble {
    pub fn new(size: Size<i32, Logical>, grab: Vec2, time: Duration) -> Self {
        let nearest = |position: f64, extent: i32| (position * 3.0 / f64::from(extent)).clamp(0.0, 3.0).round() as usize;
        let anchor = nearest(grab.x, size.w) + 4 * nearest(grab.y, size.h);
        Self { size, masses: [Mass::default(); 16], anchor: Some(anchor), time, unsettled: false }
    }

    pub fn moved(&mut self, motion: Vec2, now: Duration) {
        if motion == Vec2::default() { return; }
        self.step(now);
        for (i, mass) in self.masses.iter_mut().enumerate() {
            if self.anchor != Some(i) { mass.offset -= motion; }
        }
        self.unsettled = true;
    }

    pub fn release(&mut self, now: Duration) {
        self.step(now);
        self.anchor = None;
    }

    fn step(&mut self, now: Duration) {
        const STEP: Duration = Duration::from_millis(15);
        if !self.unsettled {
            self.time = now;
            return;
        }
        let steps = (now.saturating_sub(self.time).as_millis() / STEP.as_millis()).min(7) as u32;
        self.time = (self.time + STEP * steps).max(now.saturating_sub(STEP));
        for _ in 0..steps {
            let mut forces = [Vec2::default(); 16];
            for i in 0_usize..16 {
                for j in [i.checked_sub(1).filter(|_| i % 4 != 0), i.checked_sub(4)].into_iter().flatten() {
                    let force = (self.masses[i].offset - self.masses[j].offset).upscale(4.0);
                    forces[i] -= force;
                    forces[j] += force;
                }
            }
            let center = self.masses.iter().fold(Vec2::default(), |sum, mass| sum + mass.offset).downscale(16.0);
            for (i, (mass, force)) in self.masses.iter_mut().zip(forces).enumerate() {
                if self.anchor == Some(i) { continue; }
                // After release, restore the lattice's center to the actual window.
                let recenter = if self.anchor.is_none() { center.upscale(1.5) } else { Vec2::default() };
                mass.velocity += (force - mass.velocity.upscale(3.0) - recenter).downscale(15.0);
                mass.offset += mass.velocity;
            }
            if self.masses.iter().all(|m| m.offset.x.abs() + m.offset.y.abs() < 0.25
                && m.velocity.x.abs() + m.velocity.y.abs() < 0.1) {
                self.masses = [Mass::default(); 16];
                self.unsettled = false;
                break;
            }
        }
    }

    pub fn frame(&mut self, now: Duration) -> Option<PipDeformation> {
        self.step(now);
        if !self.unsettled { return None; }
        let corners = [0, 3, 15, 12].map(|i| {
            let p = self.masses[i].offset;
            // Bound each corner's drift so even a flick can't fold the quad.
            let x = (p.x / f64::from(self.size.w)).clamp(-0.22, 0.22) + (i % 4) as f64 / 3.0;
            let y = (p.y / f64::from(self.size.h)).clamp(-0.22, 0.22) + (i / 4) as f64 / 3.0;
            (x, y)
        });
        Some(PipDeformation { inverse: inverse_quad(corners) })
    }
}

#[derive(Clone, Copy)]
pub struct PipDeformation {
    inverse: Mat3,
}

/// Inverse of the homography from a unit rectangle to the four corners.
/// The adjugate is sufficient: the shader divides out its homogeneous scale.
fn inverse_quad([(x0, y0), (x1, y1), (x2, y2), (x3, y3)]: [(f64, f64); 4]) -> Mat3 {
    let (dx1, dy1) = (x1 - x2, y1 - y2);
    let (dx2, dy2) = (x3 - x2, y3 - y2);
    let (dx3, dy3) = (x0 - x1 + x2 - x3, y0 - y1 + y2 - y3);
    let det = dx1 * dy2 - dx2 * dy1;
    let g = (dx3 * dy2 - dx2 * dy3) / det;
    let h = (dx1 * dy3 - dx3 * dy1) / det;
    let (a, b, c) = (x1 * (1.0 + g) - x0, x3 * (1.0 + h) - x0, x0);
    let (d, e, f) = (y1 * (1.0 + g) - y0, y3 * (1.0 + h) - y0, y0);
    [e - f*h, f*g - d, d*h - e*g, c*h - b, a - c*g, b*g - a*h, b*f - c*e, c*d - a*f, a*e - b*d]
}

#[derive(Clone)]
pub struct PipShader {
    program: GlesTexProgram,
    white: GlesTexture,
}

impl PipShader {
    pub fn new(renderer: &mut GlesRenderer) -> Result<Self, GlesError> {
        use UniformType::{_1f, _4f, Matrix3x3};
        let program = renderer.compile_custom_texture_shader(include_str!("pip_wobble.frag"), &[
            UniformName::new("unwarp", Matrix3x3),
            UniformName::new("box_to_window", _4f),
            UniformName::new("window_to_surface", _4f),
            UniformName::new("surface_to_tex", Matrix3x3),
            UniformName::new("source_y", _1f),
            UniformName::new("color_multiplier", _4f),
        ])?;
        let white = renderer.import_memory(&[255; 4], smithay::backend::allocator::Fourcc::Abgr8888, (1, 1).into(), false)?;
        Ok(Self { program, white })
    }
}

impl super::state::State {
    pub fn pip_wobble_frame(&mut self) -> Option<(PipDeformation, PipShader)> {
        let deformation = self.pip_wobble.as_mut()?.frame(self.clock.now().into())?;
        let shader = self.pip_wobble_shader.get_or_insert_with(|| {
            PipShader::new(&mut self.backend.renderer).map_err(|err| {
                tracing::warn!("PiP wobble shader: {err}");
            }).ok()
        }).as_ref()?;
        Some((deformation, shader.clone()))
    }
}

#[derive(Debug)]
pub struct WobblySurface {
    inner: WaylandSurfaceRenderElement<GlesRenderer>,
    program: GlesTexProgram,
    texture: GlesTexture,
    inverse: Mat3,
    window: Rectangle<i32, Physical>,
    surface: Rectangle<i32, Physical>,
    bounds: Rectangle<i32, Physical>,
    color: (f32, f32, f32, f32),
    solid: bool,
}

impl WobblySurface {
    pub fn new(
        inner: WaylandSurfaceRenderElement<GlesRenderer>,
        scale: Scale<f64>,
        window: Rectangle<i32, Physical>,
        deformation: PipDeformation,
        shader: &PipShader,
    ) -> Self {
        let surface = inner.geometry(scale);
        let pad = window.size.to_f64().upscale(0.23).to_i32_ceil::<i32>();
        let bounds = Rectangle::new(surface.loc - pad, surface.size + pad + pad);
        let (texture, color, solid) = match inner.texture() {
            WaylandSurfaceTexture::Texture(texture) => (texture.clone(), (1.0, 1.0, 1.0, 1.0), false),
            WaylandSurfaceTexture::SolidColor(color) => {
                (shader.white.clone(), (color.r(), color.g(), color.b(), color.a()), true)
            }
        };
        Self { inner, program: shader.program.clone(), texture, inverse: deformation.inverse, window, surface, bounds, color, solid }
    }
}

impl Element for WobblySurface {
    fn id(&self) -> &Id { self.inner.id() }
    fn current_commit(&self) -> CommitCounter { self.inner.current_commit() }
    fn src(&self) -> Rectangle<f64, Buffer> { Rectangle::from_size(self.texture.size().to_f64()) }
    fn geometry(&self, _: Scale<f64>) -> Rectangle<i32, Physical> { self.bounds }
    fn damage_since(&self, _: Scale<f64>, _: Option<CommitCounter>) -> DamageSet<i32, Physical> {
        DamageSet::from_slice(&[Rectangle::from_size(self.bounds.size)])
    }
}

impl RenderElement<GlesRenderer> for WobblySurface {
    fn draw(
        &self, frame: &mut GlesFrame<'_, '_>, src: Rectangle<f64, Buffer>, dst: Rectangle<i32, Physical>,
        damage: &[Rectangle<i32, Physical>], _: &[Rectangle<i32, Physical>],
    ) -> Result<(), GlesError> {
        let size = self.texture.size().to_f64();
        let inverted = self.texture.is_y_inverted();
        let crop = self.inner.src();
        let transform = self.inner.transform().invert();
        let area = transform.transform_size(crop.size);
        let uv = |(x, y): (f64, f64)| {
            let p = transform.transform_point_in((x * area.w, y * area.h).into(), &area) + crop.loc;
            (p.x / size.w, if inverted { -p.y / size.h } else { p.y / size.h })
        };
        let ((u0, v0), (u1, v1), (u2, v2)) = (uv((0.0, 0.0)), uv((1.0, 0.0)), uv((0.0, 1.0)));
        let tex = if self.solid { [0.0, 0.0, 0.0, 0.0, 0.0, 0.0, 0.5, 0.5, 1.0] } else {
            [u1-u0, v1-v0, 0.0, u2-u0, v2-v0, 0.0, u0, v0, 1.0]
        };
        let matrix = |name, values: Mat3| Uniform::new(name, UniformValue::Matrix3x3 {
            matrices: vec![values.map(|v| v as f32)], transpose: false,
        });
        let rect = |a: Rectangle<i32, Physical>, b: Rectangle<i32, Physical>| {
            let d = a.loc - b.loc;
            (d.x as f32 / b.size.w as f32, d.y as f32 / b.size.h as f32,
                a.size.w as f32 / b.size.w as f32, a.size.h as f32 / b.size.h as f32)
        };
        frame.render_texture_from_to(
            &self.texture, src, dst, damage, &[], smithay::utils::Transform::Normal, self.inner.alpha(),
            Some(&self.program), &[
                matrix("unwarp", self.inverse),
                Uniform::new("box_to_window", rect(self.bounds, self.window)),
                Uniform::new("window_to_surface", rect(self.window, self.surface)),
                matrix("surface_to_tex", tex),
                Uniform::new("source_y", if inverted { -1.0_f32 } else { 1.0_f32 }),
                Uniform::new("color_multiplier", self.color),
            ],
        )
    }
}
