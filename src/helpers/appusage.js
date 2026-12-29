// How long each app has had the focus, per day, for the Apps tab.
//
// Runs only while the `appUsage` feature is on. Time is added when the
// focused app changes, so nothing polls. Counting pauses after five minutes
// without input, and stops while the screen is locked because GNOME disables
// the extension then. Kept in ~/.local/share/notchnux/app-usage.json for 30
// days; app ids and seconds only, no window titles.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { DATA_DIR, readTextAsync, writeText } from './productivity.js';
import { logError } from './log.js';

const PATH = GLib.build_filenamev([DATA_DIR, 'app-usage.json']);
const KEEP_DAYS = 30;
const IDLE_MS = 5 * 60 * 1000;
const SAVE_EVERY_S = 300;

export function dayKey(date) {
    let two = n => String(n).padStart(2, '0');
    return `${date.getFullYear()}-${two(date.getMonth() + 1)}-${two(date.getDate())}`;
}

// The key `n` days before `now`, on the calendar (safe across clock changes).
function dayBefore(now, n) {
    return dayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - n));
}

// Saved text -> { "2026-12-29": { appId: seconds } }, dropping bad and old days.
export function parseUsage(text, now) {
    let out = {};
    let days = null;
    try {
        days = JSON.parse(text ?? 'null');
    } catch (e) {
        logError('app usage file is not readable, starting over', e);
    }
    let oldest = dayBefore(now, KEEP_DAYS - 1);
    for (let [day, apps] of Object.entries(days ?? {})) {
        if (!/^\d{4}-\d\d-\d\d$/.test(day) || day < oldest || !apps || typeof apps !== 'object')
            continue;
        out[day] = Object.fromEntries(Object.entries(apps).filter(([, s]) => Number.isFinite(s) && s > 0));
    }
    return out;
}

// The last `count` days added up: [{ id, seconds }], longest first.
export function usageTotals(days, count, now) {
    let oldest = dayBefore(now, count - 1);
    let sums = new Map();
    for (let [day, apps] of Object.entries(days)) {
        if (day < oldest)
            continue;
        for (let [id, s] of Object.entries(apps))
            sums.set(id, (sums.get(id) ?? 0) + s);
    }
    return [...sums].map(([id, seconds]) => ({ id, seconds })).sort((a, b) => b.seconds - a.seconds);
}

export class AppUsage {
    constructor(tracker, idleMonitor) {
        this._tracker = tracker;
        this._idle = idleMonitor;
        this._days = {};
        this._app = null;       // app being counted, null while idle
        this._since = 0;
        this._loaded = false;
        this._cancellable = new Gio.Cancellable();
        readTextAsync(PATH, this._cancellable, text => {
            let saved = parseUsage(text, new Date());
            // Time counted before the file was read is added to it.
            for (let [day, apps] of Object.entries(this._days)) {
                saved[day] ??= {};
                for (let [id, s] of Object.entries(apps))
                    saved[day][id] = (saved[day][id] ?? 0) + s;
            }
            this._days = saved;
            this._loaded = true;
        });
        this._focusId = tracker.connect('notify::focus-app', () => this._switchTo(this._focusedId()));
        this._idleId = idleMonitor.add_idle_watch(IDLE_MS, () => {
            this._switchTo(null);
            // An active watch fires once, then removes itself.
            this._activeId = idleMonitor.add_user_active_watch(() => {
                this._activeId = 0;
                this._switchTo(this._focusedId());
            });
        });
        this._saveId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, SAVE_EVERY_S, () => {
            this.flush();
            this._save();
            return GLib.SOURCE_CONTINUE;
        });
        this._switchTo(this._focusedId());
    }

    _focusedId() {
        return this._tracker.focus_app?.get_id() ?? null;
    }

    _switchTo(id) {
        this.flush();
        this._app = id;
    }

    // Move the time since the last flush onto the focused app.
    flush() {
        let now = GLib.get_monotonic_time();
        let seconds = (now - this._since) / 1e6;
        this._since = now;
        if (!this._app || seconds <= 0)
            return;
        let day = this._days[dayKey(new Date())] ??= {};
        day[this._app] = (day[this._app] ?? 0) + seconds;
    }

    totals(count) {
        this.flush();
        return usageTotals(this._days, count, new Date());
    }

    _save() {
        if (!this._loaded)
            return;
        let days = parseUsage(JSON.stringify(this._days), new Date());
        for (let apps of Object.values(days)) {
            for (let id in apps)
                apps[id] = Math.round(apps[id]);
        }
        writeText(PATH, JSON.stringify(days));
    }

    destroy() {
        this.flush();
        this._save();
        this._cancellable.cancel();
        this._tracker.disconnect(this._focusId);
        this._idle.remove_watch(this._idleId);
        if (this._activeId)
            this._idle.remove_watch(this._activeId);
        GLib.Source.remove(this._saveId);
    }
}
