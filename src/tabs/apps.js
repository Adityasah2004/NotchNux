// Two list tabs. Apps: time spent per app today, over 7 or 30 days (feature
// `appUsage`, off by default). Devices: connected accessories and their
// batteries.

import Clutter from 'gi://Clutter';
import Pango from 'gi://Pango';
import Shell from 'gi://Shell';
import St from 'gi://St';

import { AppUsage } from '../helpers/appusage.js';
import { addPressFeedback } from '../helpers/motion.js';
import { accentHex } from '../helpers/widgets.js';

const PERIODS = [[1, 'Today'], [7, '7 days'], [30, '30 days']];
const MAX_APPS = 6;
const LOW_BATTERY = 20;
const CENTER = Clutter.ActorAlign.CENTER;
const { VERTICAL } = Clutter.Orientation;

function lbl(text, styleClass, props = {}) {
    return new St.Label({ text, style_class: styleClass, y_align: CENTER, ...props });
}

export function fmtSpent(seconds) {
    let mins = Math.floor(seconds / 60);
    if (mins < 1)
        return '< 1m';
    return mins < 60 ? `${mins}m` : `${Math.floor(mins / 60)}h ${mins % 60}m`;
}

// A bar whose fill is scaled, so drawing it never lays anything out again.
function meter(fraction, color) {
    let track = new St.Widget({ style_class: 'nn-meter', y_align: CENTER, layout_manager: new Clutter.BinLayout() });
    let fill = new St.Widget({ style_class: 'nn-meter-fill', x_expand: true, y_expand: true });
    fill.set_style(`background-color: ${color};`);
    fill.set_pivot_point(0, 0.5);
    fill.scale_x = Math.max(0, Math.min(1, fraction));
    track.add_child(fill);
    return track;
}

function emptyNote(title, sub) {
    let box = new St.BoxLayout({ style_class: 'nn-usage-empty', orientation: VERTICAL, x_expand: true });
    box.add_child(lbl(title, 'nn-usage-empty-title', { x_align: CENTER }));
    box.add_child(lbl(sub, 'nook-empty-sub', { x_align: CENTER }));
    return box;
}

export const AppsFeatures = {
    // Counting runs only while the feature is on.
    _syncAppUsage() {
        let on = this._config.isFeatureEnabled('appUsage');
        if (on && !this._appUsage) {
            this._appUsage = new AppUsage(Shell.WindowTracker.get_default(), global.backend.get_core_idle_monitor());
        } else if (!on) {
            this._destroyAppUsage();
        }
    },

    _destroyAppUsage() {
        this._appUsage?.destroy();
        this._appUsage = null;
    },

    _renderAppsTab() {
        let panel = new St.BoxLayout({ style_class: 'notchnux-panel nn-list-tab', orientation: VERTICAL, x_expand: true });
        let head = new St.BoxLayout({ style_class: 'nook-section-head', x_expand: true });
        head.add_child(lbl('App usage', 'nook-section-title', { x_expand: true }));
        panel.add_child(head);
        if (!this._appUsage) {
            panel.add_child(this._buildAppsOffNotice());
            this._mount(panel);
            return;
        }
        this._appsPeriod ??= 1;
        let totals = this._appUsage.totals(this._appsPeriod);
        let sum = totals.reduce((n, t) => n + t.seconds, 0);
        if (sum)
            head.add_child(lbl(fmtSpent(sum), 'nook-card-meta'));
        let seg = new St.BoxLayout({ style_class: 'nook-segmented', y_align: CENTER });
        for (let [days, text] of PERIODS) {
            let b = new St.Button({ style_class: 'nook-segment', label: text, can_focus: true });
            if (days === this._appsPeriod)
                b.add_style_class_name('nook-segment-active');
            b.connect('clicked', () => {
                this._appsPeriod = days;
                this._renderActiveTab();
            });
            seg.add_child(b);
        }
        head.add_child(seg);

        let list = new St.BoxLayout({ style_class: 'nn-apps', orientation: VERTICAL, x_expand: true });
        let system = Shell.AppSystem.get_default();
        for (let t of totals.slice(0, MAX_APPS)) {
            let app = system.lookup_app(t.id);
            let row = new St.BoxLayout({ style_class: 'nn-app-row', x_expand: true });
            row.add_child(app?.create_icon_texture(20) ??
                new St.Icon({ icon_name: 'application-x-executable-symbolic', icon_size: 20, y_align: CENTER }));
            // Windows without a desktop file get ids like "window:12".
            let name = lbl(app?.get_name() ?? (t.id.startsWith('window:') ? 'Other window' : t.id.replace(/\.desktop$/, '')),
                'nn-row-title', { x_expand: true });
            name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
            row.add_child(name);
            row.add_child(meter(t.seconds / totals[0].seconds, accentHex()));
            row.add_child(lbl(fmtSpent(t.seconds), 'nn-row-value'));
            list.add_child(row);
        }
        if (!totals.length)
            list.add_child(emptyNote('Nothing counted yet', 'Use an app for a minute and it shows here.'));
        panel.add_child(list);
        this._mount(panel);
    },

    _buildAppsOffNotice() {
        let box = new St.BoxLayout({ style_class: 'nn-clip-off', x_expand: true });
        box.add_child(new St.Icon({ icon_name: 'view-list-bullet-symbolic', icon_size: 20, style_class: 'nook-dim', y_align: CENTER }));
        let col = new St.BoxLayout({ orientation: VERTICAL, x_expand: true, y_align: CENTER });
        col.add_child(lbl('App usage is off', 'nn-clip-off-title'));
        let sub = new St.Label({ style_class: 'nook-empty-sub',
            text: 'Counts how long each app has the focus. The times stay on this computer for 30 days.' });
        sub.clutter_text.line_wrap = true;
        col.add_child(sub);
        box.add_child(col);
        let on = new St.Button({ style_class: 'nook-chip nn-clip-on', label: 'Turn on', can_focus: true, y_align: CENTER });
        on.set_style(`color: #0d0d10; background-color: ${accentHex()};`);
        on.connect('clicked', () => this._setFeature('appUsage', true));
        addPressFeedback(on);
        box.add_child(on);
        return box;
    },

    _renderDevicesTab() {
        let panel = new St.BoxLayout({ style_class: 'notchnux-panel nn-list-tab', orientation: VERTICAL, x_expand: true });
        let list = new St.BoxLayout({ style_class: 'nn-devices', orientation: VERTICAL, x_expand: true });
        panel.add_child(list);
        let fill = () => {
            let devices = this._system.getBluetoothDevices(() => {
                if (this._devicesUi?.fill !== fill)
                    return;
                fill();
                if (this.isExpanded && this._activeTab === 'devices')
                    this._resizeToContent();
            }).filter(d => d.connected || Number.isFinite(d.percentage));
            let sig = JSON.stringify(devices.map(d => [d.name, d.icon, d.connected, d.percentage]));
            if (sig === this._devicesUi?.sig)
                return;
            if (this._devicesUi)
                this._devicesUi.sig = sig;
            list.destroy_all_children();
            for (let d of devices)
                list.add_child(this._buildDeviceCard(d));
            if (!devices.length)
                list.add_child(emptyNote('No devices connected', 'Connect a Bluetooth device from the Tray tab.'));
        };
        this._mount(panel);
        this._devicesUi = { fill, sig: null };
        fill();
    },

    _buildDeviceCard(d) {
        let row = new St.BoxLayout({ style_class: 'nn-device', x_expand: true });
        let tile = new St.Bin({ style_class: 'nn-device-icon', y_align: CENTER });
        tile.set_child(new St.Icon({ icon_name: d.icon, icon_size: 16 }));
        row.add_child(tile);
        let col = new St.BoxLayout({ orientation: VERTICAL, x_expand: true, y_align: CENTER });
        let name = lbl(d.name, 'nn-row-title');
        name.clutter_text.ellipsize = Pango.EllipsizeMode.END;
        col.add_child(name);
        col.add_child(lbl(d.connected ? 'Connected' : 'Not connected', 'nn-row-sub'));
        row.add_child(col);
        if (Number.isFinite(d.percentage)) {
            let low = d.percentage <= LOW_BATTERY;
            row.add_child(meter(d.percentage / 100, low ? '#ff453a' : '#30d158'));
            row.add_child(lbl(`${Math.round(d.percentage)}%`, 'nn-row-value'));
        }
        return row;
    },
};

export function installApps(proto) {
    Object.assign(proto, AppsFeatures);
}
