// The AI tab: how much of your Claude and Codex plan limits you've used —
// the same numbers Claude Code's /usage and Codex's /status show — as one
// card per plan with a bar per limit and when it resets. A short alert in
// the notch when a limit passes 80 % and 95 %.
//
// Off by default (feature `aiUsage`): it reads the two CLIs' sign-ins and
// talks to Anthropic's and OpenAI's servers. See helpers/aiusage.js.

import Clutter from 'gi://Clutter';
import GLib from 'gi://GLib';
import St from 'gi://St';

import { AiUsage } from '../helpers/aiusage.js';
import { addPressFeedback } from '../helpers/motion.js';
import { accentHex } from '../helpers/widgets.js';
import { logError } from '../helpers/log.js';

const ICON = 'power-profile-performance-symbolic';
const ALERT_LEVELS = [95, 80];
const ORANGE = '#ff9f0a';
const RED = '#ff453a';

function lbl(text, styleClass, props = {}) {
    return new St.Label({ text, style_class: styleClass, y_align: Clutter.ActorAlign.CENTER, ...props });
}

function levelColor(percent) {
    if (percent >= 90)
        return RED;
    if (percent >= 70)
        return ORANGE;
    return accentHex();
}

// "in 2 h 14 m" within a day, else "Tue 7:30 PM".
export function fmtReset(ms, now = Date.now()) {
    let left = ms - now;
    if (left <= 0) {
        let day = new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' });
        return `reset on ${day} · no newer reading`;
    }
    let mins = Math.round(left / 60000);
    if (mins < 60)
        return `resets in ${Math.max(1, mins)} m`;
    if (mins < 24 * 60)
        return `resets in ${Math.floor(mins / 60)} h ${mins % 60} m`;
    let d = new Date(ms);
    let day = d.toLocaleDateString(undefined, { weekday: 'short' });
    let time = d.toLocaleTimeString(undefined, { hour: 'numeric', minute: '2-digit' });
    return `resets ${day} ${time}`;
}

function fmtUpdated(ms, now = Date.now()) {
    if (!ms)
        return '';
    let mins = Math.round((now - ms) / 60000);
    if (mins < 1)
        return 'Updated just now';
    if (mins < 60)
        return `Updated ${mins} min ago`;
    if (mins < 24 * 60)
        return `Updated ${Math.round(mins / 60)} h ago`;
    return `As of ${new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short' })}`;
}

export const UsageFeatures = {
    _initUsage() {
        this._usage = null;
        this._usageAlerted = new Set();
        this._syncUsageService();
    },

    _destroyUsage() {
        if (this._usageRenderId) {
            GLib.Source.remove(this._usageRenderId);
            this._usageRenderId = 0;
        }
        this._usage?.destroy();
        this._usage = null;
    },

    // Running only while the feature is on.
    _syncUsageService() {
        let on = this._config.isFeatureEnabled('aiUsage');
        if (on && !this._usage) {
            this._usage = new AiUsage();
            this._usage.onChanged = () => this._onUsageChanged();
            this._usage.start();
        } else if (!on && this._usage) {
            this._usage.destroy();
            this._usage = null;
        }
    },

    _onUsageFeatureToggled() {
        this._syncUsageService();
        if (this._invalidateTab('usage'))
            this._renderActiveTab();
    },

    _onUsageChanged() {
        if (this._destroyed)
            return;
        try {
            this._checkUsageAlerts();
        } catch (e) {
            logError('AI usage alert failed', e);
        }
        // Coalesce the burst of updates one refresh produces.
        if (this._usageRenderId)
            return;
        this._usageRenderId = GLib.idle_add(GLib.PRIORITY_DEFAULT_IDLE, () => {
            this._usageRenderId = 0;
            if (!this._destroyed && this._invalidateTab('usage'))
                this._renderActiveTab();
            return GLib.SOURCE_REMOVE;
        });
    },

    // Once per limit window per level: 80 %, then 95 %.
    _checkUsageAlerts() {
        let now = Date.now();
        for (let p of this._usage?.providers.values() ?? []) {
            if (p.state !== 'ok')
                continue;
            for (let w of p.windows) {
                if (w.resetsAt && w.resetsAt <= now)
                    continue;
                let level = ALERT_LEVELS.find(l => w.percent >= l);
                if (!level)
                    continue;
                let key = `${p.id}:${w.id}:${level}:${Math.round(w.resetsAt / 600000)}`;
                if (this._usageAlerted.has(key))
                    continue;
                this._usageAlerted.add(key);
                this._pushAlert({ kind: 'usage', icon: ICON, color: level >= 95 ? RED : ORANGE,
                    title: p.name, sub: `${w.label} limit`, value: `${Math.round(w.percent)}%`,
                    level: Math.min(1, w.percent / 100), onClick: () => this._openTab('usage') });
            }
        }
    },

    // ------------------------------------------------------------ the tab

    _renderUsageTab() {
        let panel = new St.BoxLayout({ style_class: 'notchnux-panel nn-usage', orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_expand: true });
        let header = new St.BoxLayout({ style_class: 'nook-section-head nn-usage-head', x_expand: true });
        header.add_child(lbl('AI usage', 'nook-section-title'));
        header.add_child(new St.Widget({ x_expand: true }));
        panel.add_child(header);

        if (!this._config.isFeatureEnabled('aiUsage') || !this._usage) {
            panel.add_child(this._buildUsageOffNotice());
            this._mount(panel);
            return;
        }
        this._usage.refresh();

        let refresh = new St.Button({ style_class: 'nook-weather-icon-btn', can_focus: true, accessible_name: 'Refresh',
            y_align: Clutter.ActorAlign.CENTER });
        refresh.set_child(new St.Icon({ icon_name: 'view-refresh-symbolic', icon_size: 13 }));
        refresh.connect('clicked', () => this._usage?.refresh(true));
        addPressFeedback(refresh);
        header.add_child(refresh);

        let providers = [...this._usage.providers.values()]
            .sort((a, b) => (a.id === 'claude' ? -1 : 1) - (b.id === 'claude' ? -1 : 1));
        if (!providers.length) {
            let empty = new St.BoxLayout({ style_class: 'nn-usage-empty', orientation: Clutter.Orientation.VERTICAL, x_expand: true });
            empty.add_child(lbl(this._usage.loading ? 'Reading usage…' : 'Neither Claude Code nor Codex is signed in here',
                'nn-usage-empty-title', { x_align: Clutter.ActorAlign.CENTER }));
            if (!this._usage.loading) {
                empty.add_child(lbl('Sign in to either CLI and its plan limits show up here.', 'nook-empty-sub',
                    { x_align: Clutter.ActorAlign.CENTER }));
            }
            panel.add_child(empty);
            this._mount(panel);
            return;
        }
        let row = new St.BoxLayout({ style_class: 'nn-usage-row', x_expand: true });
        for (let p of providers)
            row.add_child(this._buildUsageCard(p));
        panel.add_child(row);
        this._mount(panel);
    },

    _buildUsageCard(p) {
        let card = new St.BoxLayout({ style_class: 'nn-usage-card', orientation: Clutter.Orientation.VERTICAL, x_expand: true });
        let head = new St.BoxLayout({ style_class: 'nn-usage-card-head', x_expand: true });
        head.add_child(lbl(p.name, 'nn-usage-name'));
        if (p.plan)
            head.add_child(lbl(p.plan, 'nn-usage-plan'));
        head.add_child(new St.Widget({ x_expand: true }));
        let when = p.state === 'ok' || p.windows.length ? fmtUpdated(p.updated) : '';
        if (when)
            head.add_child(lbl(when, 'nook-card-meta'));
        card.add_child(head);

        let now = Date.now();
        for (let w of p.windows)
            card.add_child(this._buildUsageLimit(w, now, p.state !== 'ok'));
        if (!p.windows.length && p.state === 'ok')
            card.add_child(lbl('No limits reported for this plan', 'nook-card-meta'));
        if (p.note) {
            let note = new St.BoxLayout({ style_class: 'nn-usage-note', x_expand: true });
            note.add_child(new St.Icon({ icon_name: p.state === 'signin' ? 'dialog-password-symbolic' : 'dialog-warning-symbolic',
                icon_size: 12, y_align: Clutter.ActorAlign.CENTER }));
            let text = lbl(p.note, 'nn-usage-note-text', { x_expand: true });
            text.clutter_text.line_wrap = true;
            note.add_child(text);
            card.add_child(note);
        }
        return card;
    },

    // "5-hour  ……  60%", the bar, "resets in 2 h 14 m".
    _buildUsageLimit(w, now, stale) {
        let past = w.resetsAt && w.resetsAt <= now;
        let pct = Math.max(0, Math.min(100, w.percent));
        let box = new St.BoxLayout({ style_class: 'nn-usage-limit', orientation: Clutter.Orientation.VERTICAL, x_expand: true });
        if (stale || past)
            box.opacity = 150;
        let top = new St.BoxLayout({ x_expand: true });
        top.add_child(lbl(w.label, 'nn-usage-label', { x_expand: true }));
        // A window that has reset since the reading: its old number no
        // longer means anything.
        let value = lbl(past ? '—' : `${Math.round(pct)}%`, 'nn-usage-pct');
        if (!past)
            value.set_style(`color: ${pct >= 70 ? levelColor(pct) : '#ffffff'};`);
        top.add_child(value);
        box.add_child(top);

        // Same bar as the Music timeline: a scaled fill, never a relayout.
        // y_expand off on both: an expanding fill would make the bar soak up
        // the card's spare height when the other card is taller.
        let base = new St.Widget({ style_class: 'nn-usage-bar', x_expand: true, y_expand: false,
            layout_manager: new Clutter.BinLayout() });
        let fill = new St.Widget({ style_class: 'nn-usage-fill', x_expand: true, y_expand: false });
        fill.set_style(`background-color: ${levelColor(pct)};`);
        fill.set_pivot_point(0, 0.5);
        fill.scale_x = past ? 0 : pct / 100;
        base.add_child(fill);
        box.add_child(base);
        if (w.resetsAt)
            box.add_child(lbl(fmtReset(w.resetsAt, now), 'nn-usage-reset'));
        return box;
    },

    _buildUsageOffNotice() {
        let box = new St.BoxLayout({ style_class: 'nn-clip-off', orientation: Clutter.Orientation.HORIZONTAL, x_expand: true });
        box.add_child(new St.Icon({ icon_name: ICON, icon_size: 20, style_class: 'nook-dim', y_align: Clutter.ActorAlign.CENTER }));
        let col = new St.BoxLayout({ orientation: Clutter.Orientation.VERTICAL, x_expand: true, y_align: Clutter.ActorAlign.CENTER });
        col.add_child(lbl('AI usage is off', 'nn-clip-off-title'));
        let sub = new St.Label({ style_class: 'nook-empty-sub',
            text: 'See how much of your Claude and Codex plan limits you’ve used. Uses the sign-ins Claude Code and ' +
                'Codex keep on this computer, sent only to Anthropic and OpenAI.' });
        sub.clutter_text.line_wrap = true;
        col.add_child(sub);
        box.add_child(col);
        let on = new St.Button({ style_class: 'nook-chip nn-clip-on', label: 'Turn on', can_focus: true,
            y_align: Clutter.ActorAlign.CENTER });
        on.set_style(`color: #0d0d10; background-color: ${accentHex()};`);
        on.connect('clicked', () => this._setFeature('aiUsage', true));
        addPressFeedback(on);
        box.add_child(on);
        return box;
    },
};

export function installUsage(proto) {
    Object.assign(proto, UsageFeatures);
}
