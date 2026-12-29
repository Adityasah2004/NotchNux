// The island's silhouette: concave "shoulders" that flare the top corners
// into the screen edge, and the optional glass backdrop.
//
// Glass used to be a Shell.BlurEffect in BACKGROUND mode on the surface. That
// mode re-reads the framebuffer under the actor, so (a) it always paints a
// square rectangle — the blur poked out past the rounded bottom corners — and
// (b) on a partial repaint the pixels it samples outside the clip are last
// frame's notch, so the tint fed back into itself as dark smears that a
// screenshot (a fresh full repaint) never shows. Here the blur instead runs in
// ACTOR mode over a clone of the window group (wallpaper + windows, never the
// notch itself) and a small shader masks it to the island's rounded shape.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Meta from 'gi://Meta';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { makeShaderEffect } from './shadereffect.js';

// Solid island fill. The shoulders are painted in Cairo and must match it.
export const ISLAND_RGB = [0, 0, 0];
// Collapsed pill height (the alert bar is a few px taller).
export const PILL_HEIGHT = 32;
// Box each shoulder is drawn in, and the flare actually drawn: small on the
// closed pill, wide on the open island.
export const SHOULDER_SIZE = 24;
const FLARE_CLOSED = 7;
const FLARE_OPEN = 22;
const FLARE_FULL_AT = 190;   // island height where the flare is widest

export function shoulderFor(height) {
    let p = Math.max(0, Math.min(1, (height - PILL_HEIGHT) / (FLARE_FULL_AT - PILL_HEIGHT)));
    return FLARE_CLOSED + (FLARE_OPEN - FLARE_CLOSED) * p;
}

const MASK_DECLARATIONS = `
uniform vec2 size;
uniform vec2 shape;
uniform float radius;
`;

// Rounded bottom corners only: the island's top edge is flush with the screen.
// The backdrop can be larger than the island (see GlassBackdrop.sync), so
// `shape` is the island's own size inside the `size`-sized texture and
// everything outside it is cut away.
// cogl_color_out is premultiplied, so scaling every channel fades it cleanly.
const MASK_CODE = `
vec2 p = cogl_tex_coord_in[0].xy * size;
if (p.x > shape.x || p.y > shape.y) {
    cogl_color_out = vec4(0.0);
} else if (p.y > shape.y - radius) {
    float cx = clamp(p.x, radius, shape.x - radius);
    float d = length(p - vec2(cx, shape.y - radius)) - radius;
    cogl_color_out *= clamp(0.5 - d, 0.0, 1.0);
}
`;

const RoundedMaskEffect = GObject.registerClass(
class RoundedMaskEffect extends makeShaderEffect('NotchNuxRoundedMaskEffect', MASK_DECLARATIONS, MASK_CODE) {
    setShape(boxWidth, boxHeight, width, height, radius) {
        this.setUniform('size', 2, [boxWidth, boxHeight]);
        this.setUniform('shape', 2, [width, height]);
        this.setUniform('radius', 1, [radius]);
        this.queue_repaint();
    }
});

// One concave corner piece. `side` is -1 (left of the island) or 1 (right).
// setFlare() only redraws a 24 px box, so the flare can follow every frame.
// The filled area is the square minus a quarter circle centred on its outer
// bottom corner, so the island's straight side curves out into the top edge.
export function createShoulder(side) {
    let s = SHOULDER_SIZE;
    let area = new St.DrawingArea({
        width: s, height: s,
        x_expand: true, y_expand: true,
        x_align: side < 0 ? Clutter.ActorAlign.START : Clutter.ActorAlign.END,
        y_align: Clutter.ActorAlign.START,
        translation_x: side * s,
        reactive: false,
    });
    let f = FLARE_CLOSED;
    area.setFlare = size => {
        size = Math.round(size * 2) / 2;
        if (size === f)
            return;
        f = size;
        area.queue_repaint();
    };
    area.connect('repaint', () => {
        let cr = area.get_context();
        let [r, g, b] = ISLAND_RGB;
        cr.setSourceRGBA(r / 255, g / 255, b / 255, 1);
        if (side < 0) {
            cr.moveTo(s - f, 0);
            cr.lineTo(s, 0);
            cr.lineTo(s, f);
            cr.arcNegative(s - f, f, f, 0, -Math.PI / 2);
        } else {
            cr.moveTo(f, 0);
            cr.lineTo(0, 0);
            cr.lineTo(0, f);
            cr.arc(f, f, f, Math.PI, 3 * Math.PI / 2);
        }
        cr.closePath();
        cr.fill();
        cr.$dispose();
    });
    return area;
}

// Blurred copy of whatever is behind the island. Lives under the surface in
// the island's BinLayout, pinned to its top-left corner; the owner calls
// sync() whenever the island moves, resizes or changes corner radius.
//
// The blur keeps offscreen buffers the size of this actor and reallocates
// them whenever that size changes. Following the island's size during a
// spring meant new GPU buffers on every frame of every open/close/peek, which
// is what made the animations stutter with glass on. So while the island is
// in flight the backdrop holds one size big enough for the whole flight
// (setEnvelope) and only the mask uniforms follow the island; once it
// settles the backdrop shrinks back to the island's exact size.
// What a window's own animation (minimise, open, fade) changes.
const FOLLOWED = ['scale-x', 'scale-y', 'translation-x', 'translation-y', 'opacity', 'pivot-point', 'visible'];

// Copies of the wallpaper and of the windows inside one rectangle of the
// screen. One clone of the whole window group had the glass blurred again for
// every change in any window; now only windows that reach it count.
class BehindLayer {
    constructor() {
        this.actor = new Clutter.Actor({ reactive: false });
        this.actor.set_pivot_point(0, 0);
        this._copies = new Map();    // child of the window group -> its clone
        this._watched = new Map();   // child -> signal ids
        this._ids = null;
        this._laterId = 0;
        this._rect = [0, 0, 0, 0];
    }

    start() {
        if (this._ids)
            return;
        let later = () => this._queueSync();
        this._ids = [
            [global.window_group, global.window_group.connect('child-added', later)],
            [global.window_group, global.window_group.connect('child-removed', (g, child) => {
                this._forget(child);
                later();
            })],
            [global.display, global.display.connect('restacked', later)],
        ];
        this._sync();
    }

    stop() {
        for (let [object, id] of this._ids ?? [])
            object.disconnect(id);
        this._ids = null;
        if (this._laterId) {
            global.compositor.get_laters().remove(this._laterId);
            this._laterId = 0;
        }
        for (let child of [...this._watched.keys()])
            this._forget(child);
    }

    // The rectangle to show, in stage pixels, drawn at 1/shrink of its size.
    place(x, y, width, height, shrink) {
        this.actor.set_scale(1 / shrink, 1 / shrink);
        this.actor.translation_x = -x / shrink;
        this.actor.translation_y = -y / shrink;
        let old = this._rect;
        this._rect = [x, y, width, height];
        if (this._ids && old.some((v, i) => v !== this._rect[i]) && this._outOfDate())
            this._sync();
    }

    // The wallpaper is behind everything; a window counts when it overlaps.
    _wanted(child) {
        if (!child.visible)
            return false;
        if (!(child instanceof Meta.WindowActor))
            return true;
        let [x, y, w, h] = this._rect;
        return child.x < x + w && child.x + child.width > x && child.y < y + h && child.y + child.height > y;
    }

    _outOfDate() {
        for (let child of this._watched.keys()) {
            if (this._wanted(child) !== this._copies.has(child))
                return true;
        }
        return false;
    }

    // Many windows can change in one frame; look at them once, before it.
    _queueSync() {
        this._laterId ||= global.compositor.get_laters().add(Meta.LaterType.BEFORE_REDRAW, () => {
            this._laterId = 0;
            this._sync();
            return GLib.SOURCE_REMOVE;
        });
    }

    _sync() {
        let index = 0;
        for (let child of global.window_group.get_children()) {
            if (!this._watched.has(child)) {
                let moved = () => {
                    let copy = this._copies.get(child);
                    if (this._wanted(child) !== !!copy)
                        this._queueSync();
                    else if (copy)
                        copy.set_position(child.x, child.y);
                };
                this._watched.set(child, [child.connect('notify::allocation', moved), child.connect('notify::visible', moved)]);
            }
            let copy = this._copies.get(child);
            if (!this._wanted(child)) {
                copy?.destroy();
                this._copies.delete(child);
                continue;
            }
            if (!copy) {
                copy = new Clutter.Clone({ source: child, reactive: false });
                copy.set_position(child.x, child.y);
                for (let name of FOLLOWED)
                    child.bind_property(name, copy, name, GObject.BindingFlags.SYNC_CREATE);
                this._copies.set(child, copy);
                this.actor.add_child(copy);
            }
            this.actor.set_child_at_index(copy, index++);
        }
    }

    _forget(child) {
        for (let id of this._watched.get(child) ?? [])
            child.disconnect(id);
        this._watched.delete(child);
        this._copies.get(child)?.destroy();
        this._copies.delete(child);
    }
}

export class GlassBackdrop {
    constructor() {
        // BinLayout would clamp the backdrop to the island's size, so it sits
        // in a FixedLayout holder that fills the island and lets it keep its
        // own (possibly larger) size.
        this.actor = new St.Widget({
            x_expand: true, y_expand: true,
            layout_manager: new Clutter.FixedLayout(),
            reactive: false,
            visible: false,
        });
        this._backdrop = new St.Widget({
            clip_to_allocation: true,
            reactive: false,
            // Sized explicitly in sync(); never the clone's full-screen size.
            width: 1, height: 1,
        });
        this.actor.add_child(this._backdrop);
        // Before the copies go with the island: let go of the windows.
        this.actor.connect('destroy', () => this._behind.stop());
        // Everything behind the island, blurred at 1/shrink of its size and
        // scaled back up: a wide blur looks the same from fewer pixels.
        this._small = new St.Widget({ clip_to_allocation: true, reactive: false, width: 1, height: 1 });
        this._small.set_pivot_point(0, 0);
        this._backdrop.add_child(this._small);
        this._behind = new BehindLayer();
        this._small.add_child(this._behind.actor);
        this._shrink = 1;
        this._radius = 0;
        this._mask = new RoundedMaskEffect();
        this._backdrop.add_effect(this._mask);
        this._blur = new Shell.BlurEffect({ mode: Shell.BlurMode.ACTOR, radius: 0, brightness: 1 });
        this._small.add_effect(this._blur);
        this._envelope = null;
        this._shape = [0, 0, 0];
        this._box = [0, 0];
    }

    setBlur(radius, brightness) {
        if (this._radius !== radius) {
            this._radius = radius;
            this._shrink = Math.max(1, Math.min(4, Math.floor(radius / 10)));
            this._blur.radius = Math.round(radius / this._shrink);
            this._box = [0, 0];
            this._place?.();
        }
        if (brightness !== undefined && this._blur.brightness !== brightness)
            this._blur.brightness = brightness;
    }

    start() {
        this._behind.start();
        this._place?.();
    }

    stop() {
        this._behind.stop();
    }

    // Hold a fixed backdrop size for a flight; null returns to exact sizing.
    setEnvelope(width, height) {
        this._envelope = width > 0 && height > 0
            ? [Math.ceil(width), Math.ceil(height)] : null;
    }

    // Stage position and size of the island + its bottom corner radius, and
    // the hover-swell scale. Translation (not position) offsets the clone so
    // moving never relayouts.
    sync(x, y, width, height, radius, scaleX = 1, scaleY = 1) {
        this._place = () => this.sync(x, y, width, height, radius, scaleX, scaleY);
        if (width <= 0 || height <= 0)
            return;
        let [bw, bh] = this._envelope ?? [Math.ceil(width), Math.ceil(height)];
        bw = Math.max(bw, Math.ceil(width));
        bh = Math.max(bh, Math.ceil(height));
        if (bw !== this._box[0] || bh !== this._box[1]) {
            this._box = [bw, bh];
            this._backdrop.set_size(bw, bh);
            // A step wider than the box, as the copy starts on a whole step.
            this._small.set_size(Math.ceil(bw / this._shrink) + 1, Math.ceil(bh / this._shrink) + 1);
            this._small.set_scale(this._shrink, this._shrink);
        }
        // The copy moves in steps of `shrink` pixels, so what is behind falls
        // on the same small pixels wherever the island is and never shimmers.
        let left = Math.floor(x / this._shrink) * this._shrink;
        let top = Math.floor(y / this._shrink) * this._shrink;
        this._small.translation_x = left - x;
        this._small.translation_y = top - y;
        this._behind.place(left, top, bw + this._shrink, bh + this._shrink, this._shrink);
        this._backdrop.set_pivot_point(width / 2 / bw, 0);
        this._backdrop.scale_x = scaleX;
        this._backdrop.scale_y = scaleY;
        let r = Math.min(radius, width / 2, height);
        let [sw, sh, sr] = this._shape;
        if (sw !== width || sh !== height || sr !== r || this._maskBox !== `${bw}x${bh}`) {
            this._shape = [width, height, r];
            this._maskBox = `${bw}x${bh}`;
            this._mask.setShape(bw, bh, width, height, r);
        }
    }

    destroy() {
        this._place = null;
        this._behind.stop();
        this.actor.destroy();
        this._backdrop = null;
        this._mask = null;
        this._blur = null;
    }
}
