// Bluetooth hands-free telephony through PipeWire.
//
// When a phone is paired with this computer over Bluetooth (with "Phone
// calls" allowed on the phone), PipeWire acts as a hands-free kit — like a
// car stereo — and publishes the phone's calls on the session bus as
// org.pipewire.Telephony. That is the only path that can actually answer or
// reject a call from the desktop: KDE Connect / GSConnect can just silence
// the ringer.
//
//   /org/pipewire/Telephony/<ag>          AudioGateway1 (+ AudioGatewayTransport1)
//   /org/pipewire/Telephony/<ag>/callN    Call1: Answer(), Hangup(), State, ...
//
// Call audio stays on the phone. A phone answering through a hands-free
// unit normally hands the call audio over to it (an SCO link), so while
// `keepAudioOnPhone` is set we refuse that link (AudioGatewayTransport1.
// RejectSCO) and the phone keeps the call on its own earpiece / speaker.
// Nothing in HFP (or KDE Connect) can switch the phone's loudspeaker on.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import { logError } from './log.js';

const BUS = 'org.pipewire.Telephony';
const ROOT = '/org/pipewire/Telephony';
const AG_IFACE = 'org.pipewire.Telephony.AudioGateway1';
const TRANSPORT_IFACE = 'org.pipewire.Telephony.AudioGatewayTransport1';
const CALL_IFACE = 'org.pipewire.Telephony.Call1';
const OM_IFACE = 'org.freedesktop.DBus.ObjectManager';
const PROPS_IFACE = 'org.freedesktop.DBus.Properties';

export const RINGING_STATES = ['incoming', 'waiting'];

export class Telephony {
    constructor() {
        this._gateways = new Map();   // path -> { address, transport, rejectSCO, ours }
        this._calls = new Map();      // path -> { gateway, state, line, name }
        this._keepOnPhone = false;
        this._subs = [];
        this._cancellable = new Gio.Cancellable();
        // Fires (path, call, previousState) when a call appears, changes or
        // goes away (call = null), and (null) when a gateway changes.
        this.onChanged = null;

        this._watchId = Gio.bus_watch_name(Gio.BusType.SESSION, BUS, Gio.BusNameWatcherFlags.NONE,
            () => this._onAppeared(), () => this._onVanished());
        let bus = Gio.DBus.session;
        this._subs.push(bus.signal_subscribe(BUS, OM_IFACE, null, null, null, Gio.DBusSignalFlags.NONE,
            (c, s, path, iface, signal, params) => this._onObjectManagerSignal(signal, params)));
        this._subs.push(bus.signal_subscribe(BUS, PROPS_IFACE, 'PropertiesChanged', null, null,
            Gio.DBusSignalFlags.NONE, (c, s, path, iface, signal, params) => this._onPropsChanged(path, params)));
    }

    destroy() {
        this.onChanged = null;
        this.setKeepAudioOnPhone(false);
        this._cancellable.cancel();
        if (this._watchId) {
            Gio.bus_unwatch_name(this._watchId);
            this._watchId = 0;
        }
        for (let id of this._subs)
            Gio.DBus.session.signal_unsubscribe(id);
        this._subs = [];
        this._gateways.clear();
        this._calls.clear();
    }

    // ------------------------------------------------------------ state

    // True while a phone is connected as a Bluetooth hands-free gateway.
    get available() {
        return this._gateways.size > 0;
    }

    getCall(path) {
        return this._calls.get(path) ?? null;
    }

    // [path, call] of the first call in one of `states`, or null.
    findCall(states) {
        for (let [path, call] of this._calls) {
            if (states.includes(call.state))
                return [path, call];
        }
        return null;
    }

    callerOf(call) {
        return (call?.name || call?.line || '').trim();
    }

    // ------------------------------------------------------------ actions

    answer(path) {
        let call = this._calls.get(path);
        if (!call)
            return;
        // Make sure the audio can't follow the answer over to the computer.
        let gw = this._gateways.get(call.gateway);
        if (this._keepOnPhone && gw && !gw.rejectSCO) {
            gw.ours = true;
            this._setRejectSCO(call.gateway, true);
        }
        this._call(path, CALL_IFACE, 'Answer');
    }

    hangup(path) {
        if (this._calls.has(path))
            this._call(path, CALL_IFACE, 'Hangup');
    }

    // Refuse (or stop refusing) the phone's call-audio link on every
    // connected phone. Only RejectSCO values set here are ever reset.
    setKeepAudioOnPhone(on) {
        this._keepOnPhone = on;
        for (let [path, gw] of this._gateways) {
            if (on && !gw.rejectSCO) {
                gw.ours = true;
                this._setRejectSCO(path, true);
            } else if (!on && gw.ours) {
                gw.ours = false;
                this._setRejectSCO(path, false);
            }
        }
    }

    // ------------------------------------------------------------ D-Bus

    _call(path, iface, method, params = null, cancellable = this._cancellable) {
        Gio.DBus.session.call(BUS, path, iface, method, params, null, Gio.DBusCallFlags.NONE, -1,
            cancellable, (conn, res) => {
                try {
                    conn.call_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError(`telephony ${method} failed`, e);
                }
            });
    }

    // Not cancellable: the reset in destroy() must still reach PipeWire.
    _setRejectSCO(gwPath, value) {
        let gw = this._gateways.get(gwPath);
        if (gw)
            gw.rejectSCO = value;
        this._call(gwPath, PROPS_IFACE, 'Set',
            new GLib.Variant('(ssv)', [TRANSPORT_IFACE, 'RejectSCO', GLib.Variant.new_boolean(value)]), null);
    }

    _onAppeared() {
        Gio.DBus.session.call(BUS, ROOT, OM_IFACE, 'GetManagedObjects', null, null, Gio.DBusCallFlags.NONE, -1,
            this._cancellable, (conn, res) => {
                try {
                    let [objects] = conn.call_finish(res).recursiveUnpack();
                    for (let [path, ifaces] of Object.entries(objects))
                        this._addObject(path, ifaces);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        logError('reading phone calls from PipeWire failed', e);
                }
            });
    }

    _onVanished() {
        let paths = [...this._calls.keys()];
        this._calls.clear();
        this._gateways.clear();
        for (let path of paths)
            this._emit(path, null, null);
        this._emit(null);
    }

    _onObjectManagerSignal(signal, params) {
        try {
            if (signal === 'InterfacesAdded') {
                let [path, ifaces] = params.recursiveUnpack();
                this._addObject(path, ifaces);
            } else if (signal === 'InterfacesRemoved') {
                let [path] = params.recursiveUnpack();
                this._removeObject(path);
            }
        } catch (e) {
            logError('phone call update failed', e);
        }
    }

    _addObject(path, ifaces) {
        if (ifaces[AG_IFACE] || ifaces[TRANSPORT_IFACE]) {
            let gw = this._gateways.get(path) ?? { address: '', transport: 'idle', rejectSCO: false };
            if (ifaces[AG_IFACE]?.Address)
                gw.address = ifaces[AG_IFACE].Address;
            if (ifaces[TRANSPORT_IFACE]) {
                gw.transport = ifaces[TRANSPORT_IFACE].State ?? gw.transport;
                gw.rejectSCO = !!ifaces[TRANSPORT_IFACE].RejectSCO;
            }
            this._gateways.set(path, gw);
            if (this._keepOnPhone && !gw.rejectSCO && ifaces[TRANSPORT_IFACE]) {
                gw.ours = true;
                this._setRejectSCO(path, true);
            }
            this._emit(null);
        }
        if (ifaces[CALL_IFACE]) {
            let p = ifaces[CALL_IFACE];
            let call = { gateway: path.replace(/\/[^/]+$/, ''), state: p.State ?? '',
                line: p.LineIdentification ?? '', name: p.Name ?? '' };
            this._calls.set(path, call);
            this._emit(path, call, null);
        }
    }

    _removeObject(path) {
        if (this._calls.delete(path))
            this._emit(path, null, null);
        if (this._gateways.delete(path)) {
            for (let [callPath, call] of [...this._calls]) {
                if (call.gateway === path) {
                    this._calls.delete(callPath);
                    this._emit(callPath, null, null);
                }
            }
            this._emit(null);
        }
    }

    _onPropsChanged(path, params) {
        try {
            let [iface, changed] = params.recursiveUnpack();
            if (iface === CALL_IFACE) {
                let call = this._calls.get(path);
                if (!call)
                    return;
                let prev = call.state;
                if (changed.State !== undefined)
                    call.state = changed.State;
                if (changed.LineIdentification !== undefined)
                    call.line = changed.LineIdentification;
                if (changed.Name !== undefined)
                    call.name = changed.Name;
                this._emit(path, call, prev);
            } else if (iface === TRANSPORT_IFACE) {
                let gw = this._gateways.get(path);
                if (!gw)
                    return;
                if (changed.State !== undefined)
                    gw.transport = changed.State;
                if (changed.RejectSCO !== undefined)
                    gw.rejectSCO = !!changed.RejectSCO;
                this._emit(null);
            }
        } catch (e) {
            logError('phone call property update failed', e);
        }
    }

    _emit(path, call = null, prev = null) {
        try {
            this.onChanged?.(path, call, prev);
        } catch (e) {
            logError('phone call handler failed', e);
        }
    }
}
