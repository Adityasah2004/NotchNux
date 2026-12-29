// Phone calls: an incoming-call card in the notch, with Answer / Decline,
// and an in-call card with the timer and hang-up.
//
// Two sources feed one call model (`_callPeek`):
//
//   - GSConnect (KDE Connect) turns the phone's call events into ordinary
//     GNOME notifications whose ids are "<deviceId>|ringing|<caller>" and
//     "<deviceId>|talking|<caller>" (locale-independent), sent from the
//     org.gnome.Shell.Extensions.GSConnect app. It knows the contact's name
//     and photo, but can only silence the ringer: KDE Connect has no way to
//     answer or reject a call.
//   - Bluetooth hands-free (PipeWire's org.pipewire.Telephony, see
//     helpers/telephony.js), when the phone is also paired with this computer
//     over Bluetooth. That can really answer and hang up. The call audio is
//     kept on the phone (the computer refuses the audio link); no protocol
//     can switch the phone's loudspeaker on from here.
//
// With only GSConnect, Decline silences the ringer and Answer explains that
// Bluetooth is needed; the call itself stays on the phone.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import St from 'gi://St';

import { addPressFeedback } from '../helpers/motion.js';
import { fmtCountdown } from '../helpers/productivity.js';
import { logError } from '../helpers/log.js';
import { Telephony, RINGING_STATES } from '../helpers/telephony.js';

const GSCONNECT_APP = 'org.gnome.Shell.Extensions.GSConnect';
const CALL_ID = /^([^|]*)\|(ringing|talking)\|(.*)$/;
// A notification GSConnect replaces is destroyed just before its successor
// is added; wait this long before treating a destroy as "the call ended".
const END_GRACE_MS = 400;
const MUTED_LINGER_MS = 1600;
// Collapsing an open dashboard before the call card takes the surface.
const COLLAPSE_SETTLE_MS = 420;
// The call card grows to fit the caller's name, within these bounds.
const CALL_MIN_WIDTH = 360;
const CALL_MAX_WIDTH = 540;
// Avatar tints for callers without a photo, picked by name so the same
// person always gets the same colour. [top, bottom] of a vertical gradient.
const AVATAR_TINTS = [
    ['#5e8bff', '#3a5bd9'], ['#34c77b', '#1f9a5a'], ['#ff8a5c', '#e5583a'],
    ['#b47cff', '#8352e0'], ['#ff6b9a', '#d9437a'], ['#3cc4d9', '#2192b0'],
    ['#f5b83d', '#d98b1f'],
];

// "Jane Doe" -> "JD", "Resonera. ai Private" -> "RA"; '' for phone numbers.
export function callerInitials(caller) {
    let s = String(caller ?? '').trim();
    if (!s || /^[+\d\s().\-#*]+$/.test(s))
        return '';
    let words = s.split(/\s+/).map(w => w.replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean);
    return words.slice(0, 2).map(w => w[0].toUpperCase()).join('');
}

function tintFor(caller) {
    let h = 0;
    for (let ch of String(caller ?? ''))
        h = (h * 31 + ch.codePointAt(0)) >>> 0;
    return AVATAR_TINTS[h % AVATAR_TINTS.length];
}

// { deviceId, event, caller } for a GSConnect call notification, else null.
export function parseCallNotification(source, notification) {
    let appId = source?._appId ?? notification?.source?._appId ?? '';
    if (appId !== GSCONNECT_APP)
        return null;
    let m = CALL_ID.exec(String(notification?.id ?? ''));
    if (!m)
        return null;
    return { deviceId: m[1], event: m[2], caller: m[3] };
}

function newCall(fields) {
    return {
        // What the peek shows (`_peekNotification`) while this call is on
        // the island; a GSConnect notification can come and go under it.
        token: {},
        notification: null,     // GSConnect "ringing" notification, if any
        gicon: null,
        info: { deviceId: '', caller: '' },
        hfpPath: null,          // PipeWire Call1 object, if any
        phase: 'ringing',       // 'ringing' | 'active'
        since: 0,
        answeredHere: false,
        muted: false,
        dismissed: false,
        hint: '',
        ...fields,
    };
}

export const PhoneFeatures = {
    _initPhone() {
        this._callPeek = null;      // the call on (or behind) the island
        this._phoneCall = null;     // { notification, caller, since, hfpPath } — pill timer
        this._callTickId = 0;
        this._callEndId = 0;
        this._callShowId = 0;
        this._callPeekWidth = 0;
        this._phoneNames = new Map();   // deviceId -> phone name
        this._buildPillCall();
        try {
            this._telephony = new Telephony();
            this._telephony.onChanged = (path, call, prev) => this._onHfpChanged(path, call, prev);
            this._telephony.setKeepAudioOnPhone(this._config.isFeatureEnabled('phoneCalls'));
        } catch (e) {
            this._telephony = null;
            logError('Bluetooth telephony unavailable', e);
        }
    },

    _destroyPhone() {
        for (let id of ['_callTickId', '_callEndId', '_callShowId']) {
            if (this[id]) {
                GLib.Source.remove(this[id]);
                this[id] = 0;
            }
        }
        this._telephony?.destroy();
        this._telephony = null;
        this._callPeek = null;
        this._phoneCall = null;
    },

    // The shell banner for a call notification is always ours to replace
    // (while the feature is on) — even an urgent ringing one, even in DND.
    _isPhoneCallNotification(notification) {
        if (!notification || !this._config.isFeatureEnabled('phoneCalls'))
            return false;
        return parseCallNotification(notification.source, notification) !== null;
    },

    // Called first for every new notification. Returns true when it was a
    // call notification and has been handled here.
    _onPhoneNotification(source, notification) {
        if (!this._config.isFeatureEnabled('phoneCalls'))
            return false;
        let info = parseCallNotification(source, notification);
        if (!info)
            return false;
        try {
            if (info.event === 'ringing')
                this._onRinging(notification, info);
            else
                this._onTalking(notification, info);
        } catch (e) {
            logError('phone call handling failed', e);
        }
        return true;
    },

    // ------------------------------------------------------------ GSConnect

    _onRinging(notification, info) {
        this._lookupPhoneName(info.deviceId);
        // A re-sent ringing notification for the same call just takes over.
        if (this._callEndId) {
            GLib.Source.remove(this._callEndId);
            this._callEndId = 0;
        }
        let peek = this._callPeek;
        let gicon = notification.gicon ?? notification.icon ?? null;
        if (peek && peek.phase === 'ringing' && (!peek.notification || peek.info.caller === info.caller)) {
            // Same call: GSConnect re-sent it, or Bluetooth reported it first
            // (GSConnect knows the contact's name and photo, so it wins).
            peek.notification = notification;
            peek.gicon = gicon;
            peek.info = info;
        } else {
            peek = newCall({ notification, gicon, info });
            let hfp = this._telephony?.findCall(RINGING_STATES);
            if (hfp)
                peek.hfpPath = hfp[0];
            this._callPeek = peek;
        }
        notification.connect('destroy', () => this._onCallNotificationGone(notification));
        this._showCallCard();
    },

    _onTalking(notification, info) {
        let peek = this._callPeek;
        // Answered on the phone: the ringing card goes. One answered here
        // stays — it turns into the in-call card.
        if (peek && peek.phase === 'ringing' && !peek.answeredHere && !peek.hfpPath) {
            let showing = this._callCardShowing();
            this._callPeek = null;
            if (showing)
                this._hideNotificationPeek();
        }
        let c = this._phoneCall;
        if (c?.hfpPath) {
            c.notification = notification;
        } else {
            let same = c?.caller === info.caller;
            this._phoneCall = { notification, caller: info.caller, since: same ? c.since : Date.now(), hfpPath: null };
        }
        notification.connect('destroy', () => this._onCallNotificationGone(notification));
        this._syncPillCall();
    },

    _onCallNotificationGone(notification) {
        if (this._destroyed)
            return;
        let peek = this._callPeek;
        if (peek?.notification === notification) {
            if (peek.hfpPath && this._telephony?.getCall(peek.hfpPath)) {
                // Bluetooth still has the call; it decides when it ends.
                peek.notification = null;
            } else {
                if (this._callEndId)
                    GLib.Source.remove(this._callEndId);
                // Silencing withdraws GSConnect's notification; keep the card
                // a moment longer so "Ringer silenced" is actually seen.
                let grace = peek.muted ? MUTED_LINGER_MS : END_GRACE_MS;
                this._callEndId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, grace, () => {
                    this._callEndId = 0;
                    if (this._callPeek !== peek || peek.notification !== notification)
                        return GLib.SOURCE_REMOVE;
                    if (peek.hfpPath && this._telephony?.getCall(peek.hfpPath))
                        return GLib.SOURCE_REMOVE;
                    let showing = this._callCardShowing();
                    this._callPeek = null;
                    if (showing)
                        this._hideNotificationPeek();
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
        let c = this._phoneCall;
        if (c?.notification === notification) {
            if (c.hfpPath && this._telephony?.getCall(c.hfpPath)) {
                c.notification = null;
            } else {
                GLib.timeout_add(GLib.PRIORITY_DEFAULT, END_GRACE_MS, () => {
                    if (this._phoneCall === c && c.notification === notification)
                        this._endPhoneCall();
                    return GLib.SOURCE_REMOVE;
                });
            }
        }
    },

    // ------------------------------------------------------------ Bluetooth

    _onHfpChanged(path, call, prev) {
        if (this._destroyed || !this._config.isFeatureEnabled('phoneCalls'))
            return;
        // A gateway changed: the phone connected or disconnected.
        if (path === null) {
            if (this._callCardShowing())
                this._refreshCallCard();
            return;
        }
        if (!call || call.state === 'disconnected') {
            this._onHfpCallGone(path);
            return;
        }
        let peek = this._callPeek;
        let caller = this._telephony.callerOf(call);
        if (RINGING_STATES.includes(call.state)) {
            if (peek?.hfpPath === path) {
                if (!peek.notification && caller && caller !== peek.info.caller) {
                    peek.info = { ...peek.info, caller };
                    if (this._callCardShowing())
                        this._presentCallCard();
                }
                return;
            }
            if (peek?.phase === 'ringing' && !peek.hfpPath) {
                peek.hfpPath = path;
                return;
            }
            // A second call waiting while one is in progress: leave the
            // island to the current call; the phone handles call waiting.
            if (peek?.phase === 'active' && this._telephony.getCall(peek.hfpPath))
                return;
            this._callPeek = newCall({ hfpPath: path, info: { deviceId: '', caller: caller || 'Unknown caller' } });
            this._showCallCard();
            return;
        }
        if (call.state !== 'active')
            return;    // dialing / alerting / held: nothing to show yet

        let ours = peek && (peek.hfpPath === path ||
            (peek.phase === 'ringing' && !peek.hfpPath && RINGING_STATES.includes(prev)));
        if (ours) {
            peek.hfpPath = path;
            if (peek.phase !== 'active') {
                peek.phase = 'active';
                peek.since = Date.now();
                peek.hint = '';
                if (!peek.answeredHere && this._callCardShowing()) {
                    // Picked up on the phone: get out of the way; the pill's
                    // call timer opens the in-call card.
                    this._hideNotificationPeek();
                }
            }
        } else {
            // An outgoing call, or one answered before the card existed.
            peek = this._callPeek = newCall({ hfpPath: path, phase: 'active', since: Date.now(), dismissed: true,
                info: { deviceId: '', caller: caller || 'Call' } });
        }
        let c = this._phoneCall;
        if (c?.hfpPath !== path) {
            this._phoneCall = { notification: c?.notification ?? null, caller: peek.info.caller,
                since: c?.since ?? peek.since, hfpPath: path };
        }
        peek.since = this._phoneCall.since;
        this._syncPillCall();
        if (this._callCardShowing())
            this._refreshCallCard();
    },

    _onHfpCallGone(path) {
        let peek = this._callPeek;
        if (peek?.hfpPath === path) {
            let showing = this._callCardShowing();
            this._callPeek = null;
            if (showing)
                this._hideNotificationPeek();
        }
        if (this._phoneCall?.hfpPath === path)
            this._endPhoneCall();
    },

    // The Bluetooth call to act on: the card's own, else whatever is ringing.
    _ringingHfpPath(peek) {
        let t = this._telephony;
        if (!t)
            return null;
        if (peek.hfpPath && RINGING_STATES.includes(t.getCall(peek.hfpPath)?.state))
            return peek.hfpPath;
        return t.findCall(RINGING_STATES)?.[0] ?? null;
    },

    // ------------------------------------------------------------ the card

    _showCallCard() {
        if (this.isExpanded) {
            // A ringing phone beats whatever was open in the dashboard.
            this.collapse();
            if (this._callShowId)
                GLib.Source.remove(this._callShowId);
            this._callShowId = GLib.timeout_add(GLib.PRIORITY_DEFAULT, COLLAPSE_SETTLE_MS, () => {
                this._callShowId = 0;
                this._presentCallCard();
                return GLib.SOURCE_REMOVE;
            });
            return;
        }
        this._presentCallCard();
    },

    _presentCallCard() {
        let peek = this._callPeek;
        if (!peek || this._destroyed)
            return;
        peek.dismissed = false;
        this._showNotificationPeek(peek.info.caller, this._callSubtitle(), peek.gicon, peek.token, []);
        if (!this._peekActive)
            return;
        this._clearPeekDismissTimer();
        // Call layout: the island *is* the call — a round avatar, a small
        // caption over the caller's name, and round buttons on the right.
        // The pill's clock/status steps aside for it.
        this._surface.add_style_class_name('nn-call-island');
        this._notifBanner.add_style_class_name('nn-call-peek');
        this._ensureCallAvatar();
        this._fillCallAvatar(peek.info.caller, peek.gicon);
        this._notifPeekIconBin.visible = false;
        this._callAvatar.visible = true;
        // Caption above the name, as on a phone.
        let col = this._notifPeekTitle.get_parent();
        col?.set_child_below_sibling(this._notifPeekBody, this._notifPeekTitle);
        this._pill.remove_all_transitions();
        this._pill.visible = false;
        this._refreshCallCard();
    },

    // Re-render the card's caption and buttons in place.
    _refreshCallCard() {
        let peek = this._callPeek;
        if (!peek || !this._callCardShowing())
            return;
        this._notifPeekTitle.set_text(peek.info.caller);
        this._notifPeekBody.set_text(this._callSubtitle());
        this._notifPeekBody.visible = true;
        this._syncCallMutedLook();
        this._renderCallActions();
        this._fitCallWidth();
        this._resizePeekToContent();
    },

    _ensureCallAvatar() {
        if (this._callAvatar)
            return;
        let face = new St.Bin({ style_class: 'nn-call-avatar nn-call-face', y_align: Clutter.ActorAlign.CENTER,
            visible: false });
        let row = this._notifPeekIconBin.get_parent();
        row.insert_child_above(face, this._notifPeekIconBin);
        this._callAvatar = this._callFace = face;
        face.connect('destroy', () => {
            this._callAvatar = null;
            this._callFace = null;
        });
    },

    // The caller's photo when GSConnect sent one, else their initials on a
    // per-name tint, else (a bare number) a phone glyph.
    _fillCallAvatar(caller, gicon) {
        let face = this._callFace;
        face.set_child(null);
        let photo = this._callPhotoPath(gicon);
        if (photo) {
            face.style = `background-image: url("${photo}"); background-size: cover;`;
            return;
        }
        let [top, bottom] = tintFor(caller);
        face.style = `background-gradient-direction: vertical; background-gradient-start: ${top}; ` +
            `background-gradient-end: ${bottom};`;
        let initials = callerInitials(caller);
        face.set_child(initials
            ? new St.Label({ text: initials, style_class: 'nn-call-initials',
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER })
            : new St.Icon({ icon_name: 'call-start-symbolic', icon_size: 20, style_class: 'nn-call-face-icon',
                x_align: Clutter.ActorAlign.CENTER, y_align: Clutter.ActorAlign.CENTER }));
    },

    // A file path St can draw (clipped round) as the caller's photo. Themed
    // icons — GSConnect's app icon, call-start-symbolic — are not photos.
    _callPhotoPath(gicon) {
        try {
            if (gicon instanceof Gio.FileIcon)
                return gicon.get_file().get_path();
            if (gicon instanceof Gio.BytesIcon) {
                let bytes = gicon.get_bytes();
                let sum = GLib.compute_checksum_for_bytes(GLib.ChecksumType.MD5, bytes);
                let dir = GLib.build_filenamev([GLib.get_user_runtime_dir(), 'notchnux']);
                GLib.mkdir_with_parents(dir, 0o700);
                let path = GLib.build_filenamev([dir, `caller-${sum}`]);
                if (!GLib.file_test(path, GLib.FileTest.EXISTS))
                    GLib.file_set_contents(path, bytes.toArray());
                return path;
            }
        } catch (e) {
            logError('reading the caller photo failed', e);
        }
        return null;
    },

    _fitCallWidth() {
        let [, natTitle] = this._notifPeekTitle.get_preferred_width(-1);
        let [, natBody] = this._notifPeekBody.get_preferred_width(-1);
        let [, natAvatar] = this._callAvatar.get_preferred_width(-1);
        let [, natBtns] = this._notifCallButtons.get_preferred_width(-1);
        let node = this._surface.get_theme_node();
        let pad = node.get_horizontal_padding();
        let gap = this._notifPeekIconBin.get_parent().get_theme_node().get_length('spacing');
        let want = Math.ceil(pad + natAvatar + gap + Math.max(natTitle, natBody) + natBtns + 8);
        let scale = St.ThemeContext.get_for_stage(global.stage).scale_factor;
        this._callPeekWidth = Math.max(CALL_MIN_WIDTH * scale, Math.min(CALL_MAX_WIDTH * scale, want));
    },

    _syncCallMutedLook() {
        let quiet = !!this._callPeek?.muted || !!this._callPeek?.hint;
        if (quiet)
            this._notifBanner.add_style_class_name('nn-call-muted');
        else
            this._notifBanner.remove_style_class_name('nn-call-muted');
    },

    // True while the call card is what the island shows.
    _callCardShowing() {
        let peek = this._callPeek;
        return !!(peek && !peek.dismissed && this._peekActive && this._peekNotification === peek.token);
    },

    _callSubtitle() {
        let peek = this._callPeek;
        if (!peek)
            return '';
        if (peek.phase === 'active') {
            let time = fmtCountdown(Date.now() - peek.since);
            return peek.hfpPath ? `${time} · On phone` : time;
        }
        if (peek.hint)
            return peek.hint;
        let phone = this._phoneNames.get(peek.info.deviceId);
        let what = peek.muted ? 'Ringer silenced' : 'Incoming call';
        return phone ? `${what} · ${phone}` : what;
    },

    // Round buttons on the right of the card. Ringing: red Decline and green
    // Answer. In a call: Hide (back to the pill timer) and red Hang up.
    _renderCallActions() {
        let box = this._notifCallButtons;
        box.destroy_all_children();
        let peek = this._callPeek;
        let mk = (icon, name, styleClass, fn) => {
            let btn = new St.Button({ style_class: `nn-call-btn ${styleClass}`, accessible_name: name,
                can_focus: false, reactive: true, y_align: Clutter.ActorAlign.CENTER });
            btn.set_child(new St.Icon({ icon_name: icon, icon_size: 18 }));
            btn.connect('clicked', () => {
                try {
                    fn();
                } catch (e) {
                    logError(`call ${name} failed`, e);
                }
            });
            addPressFeedback(btn);
            box.add_child(btn);
            return btn;
        };
        if (peek.phase === 'active') {
            mk('go-up-symbolic', 'Hide', 'nn-call-hide', () => {
                peek.dismissed = true;
                this._hideNotificationPeek();
            });
            if (peek.hfpPath)
                mk('call-stop-symbolic', 'Hang up', 'nn-call-decline', () => this._telephony?.hangup(peek.hfpPath));
        } else if (!peek.muted) {
            mk('call-stop-symbolic', 'Decline', 'nn-call-decline', () => this._declineCall(peek));
            mk('call-start-symbolic', 'Answer', 'nn-call-answer', () => this._answerCall(peek));
        }
        box.visible = box.get_n_children() > 0;
    },

    _answerCall(peek) {
        let path = this._ringingHfpPath(peek);
        if (path) {
            peek.hfpPath = path;
            peek.answeredHere = true;
            peek.hint = '';
            this._telephony.answer(path);
            this._notifPeekBody.set_text('Connecting…');
            return;
        }
        // GSConnect alone can't pick up.
        peek.hint = this._telephony?.available
            ? 'Answer on the phone'
            : 'Pair the phone over Bluetooth to answer here';
        this._refreshCallCard();
    },

    _declineCall(peek) {
        let path = this._ringingHfpPath(peek);
        if (path) {
            peek.hfpPath = path;
            this._telephony.hangup(path);
            peek.hint = 'Declined';
            this._refreshCallCard();
            return;
        }
        // GSConnect alone: the best it can do is stop the phone ringing
        // (its "Mute" action). Activating it withdraws the notification, so
        // mark it first — the end-of-call handler reads `muted` to decide
        // how long the card lingers.
        let mute = (peek.notification?.actions ?? [])[0];
        if (!mute) {
            peek.dismissed = true;
            this._hideNotificationPeek();
            return;
        }
        peek.muted = true;
        this._refreshCallCard();
        try {
            if (typeof mute.activate === 'function') mute.activate();
            else mute.callback?.();
        } catch (e) {
            logError('muting the phone ringer failed', e);
        }
    },

    // The peek is going away (dismissed, or the call ended).
    _clearCallPeekState() {
        if (this._callPeek && !this._callPeek.dismissed)
            this._callPeek.dismissed = true;
    },

    // Undo the call layout. Run once the banner has faded out (or before an
    // ordinary notification takes the banner), so a closing card keeps its
    // look until it is gone.
    _resetCallLook() {
        this._notifBanner?.remove_style_class_name('nn-call-peek');
        this._notifBanner?.remove_style_class_name('nn-call-muted');
        this._callPeekWidth = 0;
        if (this._callAvatar)
            this._callAvatar.visible = false;
        this._surface?.remove_style_class_name('nn-call-island');
        if (this._notifCallButtons) {
            this._notifCallButtons.visible = false;
            this._notifCallButtons.destroy_all_children();
        }
        if (this._notifPeekActions) {
            this._notifPeekActions.visible = false;
            this._notifPeekActions.destroy_all_children();
        }
        if (this._notifPeekIconBin)
            this._notifPeekIconBin.visible = true;
        let col = this._notifPeekTitle?.get_parent();
        col?.set_child_below_sibling(this._notifPeekTitle, this._notifPeekBody);
    },

    // ------------------------------------------------------------ pill timer

    _endPhoneCall() {
        this._phoneCall = null;
        this._syncPillCall();
    },

    _buildPillCall() {
        this._pillCallBox = new St.Button({ style_class: 'nn-pill-sw nn-pill-call', reactive: true, can_focus: false,
            y_align: Clutter.ActorAlign.CENTER, visible: false });
        let row = new St.BoxLayout({ y_align: Clutter.ActorAlign.CENTER });
        row.add_child(new St.Icon({ icon_name: 'call-start-symbolic', icon_size: 13, style_class: 'nn-pill-call-icon',
            y_align: Clutter.ActorAlign.CENTER }));
        this._pillCallLabel = new St.Label({ style_class: 'nn-pill-call-time', y_align: Clutter.ActorAlign.CENTER });
        row.add_child(this._pillCallLabel);
        this._pillCallBox.set_child(row);
        this._pillCallBox.connect('clicked', () => {
            let c = this._phoneCall;
            if (!c)
                return;
            // A Bluetooth call reopens the in-call card (hang up).
            if (c.hfpPath && this._callPeek?.hfpPath === c.hfpPath) {
                this._showCallCard();
                return;
            }
            this._pushAlert({ kind: 'app', icon: 'call-start-symbolic', color: '#30d158',
                title: c.caller, value: fmtCountdown(Date.now() - c.since) });
        });
        this._pill.insert_child_at_index(this._pillCallBox, 1);
    },

    _syncPillCall() {
        if (!this._pillCallBox)
            return;
        let show = !!this._phoneCall;
        let changed = show !== this._pillCallBox.visible;
        this._pillCallBox.visible = show;
        if (show) {
            this._pillCallLabel.set_text(fmtCountdown(Date.now() - this._phoneCall.since));
            this._callTickId ||= GLib.timeout_add_seconds(GLib.PRIORITY_DEFAULT, 1, () => {
                if (!this._phoneCall) {
                    this._callTickId = 0;
                    return GLib.SOURCE_REMOVE;
                }
                this._pillCallLabel.set_text(fmtCountdown(Date.now() - this._phoneCall.since));
                if (this._callPeek?.phase === 'active' && this._callCardShowing())
                    this._notifPeekBody.set_text(this._callSubtitle());
                return GLib.SOURCE_CONTINUE;
            });
        } else if (this._callTickId) {
            GLib.Source.remove(this._callTickId);
            this._callTickId = 0;
        }
        if (changed) {
            this._refreshLive();
            if (!this.isExpanded && !this._alertShowing && !this._peekActive)
                this._applyPillWidth();
            this._updateTuck();
        }
    },

    // ------------------------------------------------------------ helpers

    // The phone's name for "Incoming call · Pixel 8", from GSConnect's
    // device list (async; the card updates when it arrives).
    _lookupPhoneName(deviceId) {
        if (!deviceId || this._phoneNames.has(deviceId) || !this._shelf)
            return;
        this._shelf.getShareDevicesAsync(({ devices }) => {
            if (this._destroyed)
                return;
            for (let d of devices)
                this._phoneNames.set(d.id, d.name);
            if (this._callPeek?.info.deviceId === deviceId && this._callCardShowing())
                this._refreshCallCard();
        });
    },

    _onPhoneFeatureToggled(on) {
        this._telephony?.setKeepAudioOnPhone(on);
        if (on)
            return;
        let showing = this._callCardShowing();
        this._callPeek = null;
        if (showing)
            this._hideNotificationPeek();
        this._endPhoneCall();
    },
};

export function installPhone(proto) {
    Object.assign(proto, PhoneFeatures);
}
