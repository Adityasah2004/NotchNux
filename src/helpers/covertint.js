// One readable colour out of an album cover, for the music bars and the seek
// bar. The cover is decoded off the main thread to 24x24 pixels, so this
// costs the shell a loop over 576 pixels per song.

import GdkPixbuf from 'gi://GdkPixbuf';
import Gio from 'gi://Gio';

import { logDebug } from './log.js';

const SIZE = 24;
const BUCKETS = 12;          // hue ranges of 30 degrees
const MIN_LIGHTNESS = 0.62;  // light enough to read on black
const cache = new Map();     // path -> hex or null
const CACHE_MAX = 40;

function toHsl(r, g, b) {
    let max = Math.max(r, g, b), min = Math.min(r, g, b);
    let l = (max + min) / 2, d = max - min;
    if (d === 0)
        return [0, 0, l];
    let s = d / (1 - Math.abs(2 * l - 1));
    let h = max === r ? ((g - b) / d + 6) % 6 : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
    return [h * 60, Math.min(1, s), l];
}

export function hslToHex(h, s, l) {
    let a = s * Math.min(l, 1 - l);
    let channel = n => {
        let k = (n + h / 30) % 12;
        let v = l - a * Math.max(-1, Math.min(k - 3, 9 - k, 1));
        return Math.round(v * 255).toString(16).padStart(2, '0');
    };
    return `#${channel(0)}${channel(8)}${channel(4)}`;
}

// The hue covering the most colourful area, lightened until it reads on
// black. Null for a cover with next to no colour.
export function dominantTint(pixels, channels, stride, width, height) {
    let buckets = Array.from({ length: BUCKETS }, () => ({ weight: 0, x: 0, y: 0, s: 0, l: 0 }));
    for (let row = 0; row < height; row++) {
        for (let col = 0; col < width; col++) {
            let i = row * stride + col * channels;
            let [h, s, l] = toHsl(pixels[i] / 255, pixels[i + 1] / 255, pixels[i + 2] / 255);
            let weight = s * (1 - Math.abs(2 * l - 1));
            if (weight < 0.08)
                continue;
            let b = buckets[Math.floor(h / (360 / BUCKETS)) % BUCKETS];
            let rad = h * Math.PI / 180;
            b.weight += weight;
            b.x += Math.cos(rad) * weight;
            b.y += Math.sin(rad) * weight;
            b.s += s * weight;
            b.l += l * weight;
        }
    }
    let best = buckets.reduce((a, b) => b.weight > a.weight ? b : a);
    if (best.weight < width * height * 0.02)
        return null;
    let hue = (Math.atan2(best.y, best.x) * 180 / Math.PI + 360) % 360;
    return hslToHex(hue, Math.min(0.85, best.s / best.weight), Math.min(0.78, Math.max(MIN_LIGHTNESS, best.l / best.weight)));
}

// Calls back with "#rrggbb", or null when the cover is grey or unreadable.
export function coverTint(path, callback) {
    if (cache.has(path)) {
        callback(cache.get(path));
        return;
    }
    let done = hex => {
        if (cache.size >= CACHE_MAX)
            cache.delete(cache.keys().next().value);
        cache.set(path, hex);
        callback(hex);
    };
    Gio.File.new_for_path(path).read_async(0, null, (file, res) => {
        let stream;
        try {
            stream = file.read_finish(res);
        } catch (e) {
            logDebug('cover tint: open failed', e.message);
            done(null);
            return;
        }
        GdkPixbuf.Pixbuf.new_from_stream_at_scale_async(stream, SIZE, SIZE, false, null, (src, r) => {
            let hex = null;
            try {
                let p = GdkPixbuf.Pixbuf.new_from_stream_finish(r);
                hex = dominantTint(p.get_pixels(), p.get_n_channels(), p.get_rowstride(), p.get_width(), p.get_height());
            } catch (e) {
                logDebug('cover tint: decode failed', e.message);
            }
            stream.close_async(0, null, null);
            done(hex);
        });
    });
}
