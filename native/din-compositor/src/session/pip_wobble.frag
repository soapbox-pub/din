#version 100
//_DEFINES_
#if defined(EXTERNAL)
#extension GL_OES_EGL_image_external : require
#endif
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
#if defined(EXTERNAL)
uniform samplerExternalOES tex;
#else
uniform sampler2D tex;
#endif
uniform float alpha;
varying vec2 v_coords;
uniform mat3 unwarp;
uniform vec4 box_to_window;
uniform vec4 window_to_surface;
uniform mat3 surface_to_tex;
uniform float source_y;
uniform vec4 color_multiplier;
#if defined(DEBUG_FLAGS)
uniform float tint;
#endif

void main() {
    vec2 p = box_to_window.xy + vec2(v_coords.x, v_coords.y * source_y) * box_to_window.zw;
    vec3 original = unwarp * vec3(p, 1.0);
    vec2 uv = window_to_surface.xy + original.xy / original.z * window_to_surface.zw;
    if (any(lessThan(uv, vec2(0.0))) || any(greaterThan(uv, vec2(1.0)))) discard;
    vec4 color = texture2D(tex, (surface_to_tex * vec3(uv, 1.0)).xy);
#if defined(NO_ALPHA)
    color.a = 1.0;
#endif
    color *= color_multiplier * alpha;
#if defined(DEBUG_FLAGS)
    if (tint == 1.0) color = vec4(0.0, 0.2, 0.0, 0.2) + color * 0.8;
#endif
    gl_FragColor = color;
}
