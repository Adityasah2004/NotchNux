// AI plan usage: how much of Claude's and Codex's limits are used, read
// where each CLI's own /usage (Claude Code) and /status (Codex) read it.
//
//   Claude — the sign-in Claude Code keeps in ~/.claude/.credentials.json
//            (claudeAiOauth.accessToken), sent to Anthropic's own usage
//            endpoint: the 5-hour session limit and the weekly limits.
//   Codex  — the sign-in in ~/.codex/auth.json, sent to ChatGPT's own usage
//            endpoint; when that fails (signed out, token too old) the
//            newest Codex session logs under ~/.codex/sessions, which record
//            the limits after every turn, are read instead (no network).
//
// Tokens are only ever sent to the service that issued them, never logged,
// and never refreshed or written here: refreshing would rotate the CLI's own
// sign-in under it. A token that has expired just shows "open Claude Code /
// Codex to refresh" until the CLI renews it.
//
// Both endpoints are undocumented and may change; any failure leaves the
// last good numbers on screen, marked stale.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup';

import { logDebug } from './log.js';

const CLAUDE_USAGE = 'https://api.anthropic.com/api/oauth/usage';
const CODEX_USAGE = 'https://chatgpt.com/backend-api/wham/usage';
const USER_AGENT = 'NotchNux GNOME Shell extension (+https://github.com/Adityasah2004/NotchNux)';

const POLL_SECONDS = 10 * 60;
// A refresh asked for by opening the tab, at most this often.
const MIN_REFRESH_MS = 2 * 60 * 1000;
// After a failed Claude request, leave its server alone this long.
const BACKOFF_MS = 30 * 60 * 1000;
// Only the end of a Codex log is read: its newest limits are written last.
const CODEX_TAIL = 256 * 1024;
const CODEX_FILES = 6;

const CLAUDE_WINDOWS = [
    ['five_hour', '5-hour'],
    ['seven_day', 'Weekly'],
    ['seven_day_opus', 'Weekly · Opus'],
    ['seven_day_sonnet', 'Weekly · Sonnet'],
];

function home(...parts) {
    return GLib.build_filenamev([GLib.get_home_dir(), ...parts]);
}

function capitalize(s) {
    s = String(s ?? '').trim();
    return s ? s[0].toUpperCase() + s.slice(1) : '';
}

// "5-hour", "Weekly", "Monthly", or "N-day" / "N-hour" for others.
export function windowLabel(minutes) {
    if (!minutes)
        return 'Limit';
    if (minutes === 300)
        return '5-hour';
    if (minutes === 7 * 24 * 60)
        return 'Weekly';
    if (minutes >= 28 * 24 * 60 && minutes <= 31 * 24 * 60)
        return 'Monthly';
    if (minutes % (24 * 60) === 0)
        return `${minutes / (24 * 60)}-day`;
    return `${Math.round(minutes / 60)}-hour`;
}

// Claude's usage JSON -> windows.
export function parseClaudeUsage(json) {
    let windows = [];
    for (let [key, label] of CLAUDE_WINDOWS) {
        let w = json?.[key];
        if (!w || typeof w.utilization !== 'number')
            continue;
        windows.push({ id: key, label, percent: w.utilization, resetsAt: Date.parse(w.resets_at) || 0 });
    }
    return windows;
}

// ChatGPT's usage JSON (Codex /status) -> { plan, windows }.
export function parseCodexUsage(json) {
    let windows = [];
    for (let key of ['primary_window', 'secondary_window']) {
        let w = json?.rate_limit?.[key];
        if (!w || typeof w.used_percent !== 'number')
            continue;
        windows.push({ id: key, label: windowLabel(Math.round((w.limit_window_seconds ?? 0) / 60)),
            percent: w.used_percent, resetsAt: (w.reset_at ?? 0) * 1000 });
    }
    return { plan: json?.plan_type ?? '', windows };
}

// One Codex session-log rate_limits record -> { plan, windows }.
export function parseCodexLog(limits) {
    let windows = [];
    for (let key of ['primary', 'secondary']) {
        let w = limits?.[key];
        if (!w || typeof w.used_percent !== 'number')
            continue;
        windows.push({ id: key, label: windowLabel(w.window_minutes ?? 0),
            percent: w.used_percent, resetsAt: (w.resets_at ?? 0) * 1000 });
    }
    return { plan: limits?.plan_type ?? '', windows };
}

export class AiUsage {
    constructor() {
        this._session = new Soup.Session({ timeout: 12, user_agent: USER_AGENT });
        this._cancellable = new Gio.Cancellable();
        this._pollId = 0;
        this._lastRefresh = 0;
        this._claudeBackoffUntil = 0;
        this._busy = 0;
        // Each provider: { id, name, plan, windows, updated (ms), state, note }.
        // state: 'ok' | 'stale' | 'signin' | 'error'. A provider whose CLI
        // isn't installed is left out.
        this.providers = new Map();
        // Fires after any provider changed.
        this.onChanged = null;
    }

    destroy() {
        this.stop();
        this.onChanged = null;
        this._cancellable.cancel();
        this._session.abort();
    }

    get loading() {
        return this._busy > 0;
    }

    start() {
        if (this._pollId)
            return;
        this.refresh(true);
        this._pollId = GLib.timeout_add_seconds(GLib.PRIORITY_LOW, POLL_SECONDS, () => {
            this.refresh(true);
            return GLib.SOURCE_CONTINUE;
        });
    }

    stop() {
        if (this._pollId) {
            GLib.Source.remove(this._pollId);
            this._pollId = 0;
        }
    }

    // Re-read both. Unless `force`, at most every MIN_REFRESH_MS.
    refresh(force = false) {
        let now = Date.now();
        if (!force && now - this._lastRefresh < MIN_REFRESH_MS)
            return;
        this._lastRefresh = now;
        this._refreshClaude();
        this._refreshCodex();
    }

    // ------------------------------------------------------------ Claude

    _refreshClaude() {
        this._readJson(home('.claude', '.credentials.json'), creds => {
            if (creds === undefined) {
                this._drop('claude');
                return;
            }
            let oauth = creds?.claudeAiOauth;
            let prev = this.providers.get('claude');
            let base = { id: 'claude', name: 'Claude', plan: capitalize(oauth?.subscriptionType),
                windows: prev?.windows ?? [], updated: prev?.updated ?? 0 };
            if (!oauth?.accessToken) {
                this._set({ ...base, state: 'signin', note: 'Sign in to Claude Code to see usage' });
                return;
            }
            if (oauth.expiresAt && oauth.expiresAt < Date.now()) {
                this._set({ ...base, state: 'signin', note: 'Open Claude Code to refresh its sign-in' });
                return;
            }
            if (Date.now() < this._claudeBackoffUntil) {
                if (prev)
                    this._set({ ...prev, state: prev.windows.length ? 'stale' : 'error' });
                return;
            }
            this._getJson(CLAUDE_USAGE, {
                'Authorization': `Bearer ${oauth.accessToken}`,
                'anthropic-beta': 'oauth-2025-04-20',
            }, (status, json) => {
                if (status === 200 && json) {
                    this._claudeBackoffUntil = 0;
                    this._set({ ...base, windows: parseClaudeUsage(json), updated: Date.now(), state: 'ok', note: '' });
                } else if (status === 401 || status === 403) {
                    this._set({ ...base, state: 'signin', note: 'Open Claude Code to refresh its sign-in' });
                } else {
                    this._claudeBackoffUntil = Date.now() + BACKOFF_MS;
                    this._set({ ...base, state: base.windows.length ? 'stale' : 'error',
                        note: status ? `Couldn't reach Claude (HTTP ${status})` : 'Offline' });
                }
            });
        });
    }

    // ------------------------------------------------------------ Codex

    _refreshCodex() {
        this._readJson(home('.codex', 'auth.json'), auth => {
            if (auth === undefined) {
                this._drop('codex');
                return;
            }
            let tokens = auth?.tokens;
            let prev = this.providers.get('codex');
            let fallback = note => this._codexFromLogs(prev, note);
            if (!tokens?.access_token) {
                fallback('Sign in to Codex for live usage');
                return;
            }
            let headers = { 'Authorization': `Bearer ${tokens.access_token}` };
            if (tokens.account_id)
                headers['ChatGPT-Account-Id'] = tokens.account_id;
            this._getJson(CODEX_USAGE, headers, (status, json) => {
                let parsed = status === 200 ? parseCodexUsage(json) : null;
                if (parsed?.windows.length) {
                    this._set({ id: 'codex', name: 'Codex', plan: capitalize(parsed.plan), windows: parsed.windows,
                        updated: Date.now(), state: 'ok', note: '' });
                } else {
                    fallback(status === 401 || status === 403
                        ? 'Open Codex to refresh its sign-in'
                        : 'Couldn’t reach ChatGPT');
                }
            });
        });
    }

    // The newest limits Codex wrote into its session logs.
    _codexFromLogs(prev, note) {
        this._busy++;
        this._newestCodexLogs(files => {
            this._readCodexTail(files, 0, found => {
                this._busy--;
                if (found) {
                    let { plan, windows } = parseCodexLog(found.limits);
                    let newer = !prev || found.at > (prev.updated ?? 0);
                    if (newer) {
                        this._set({ id: 'codex', name: 'Codex', plan: capitalize(plan), windows,
                            updated: found.at, state: 'stale', note });
                        return;
                    }
                }
                if (prev)
                    this._set({ ...prev, state: prev.windows.length ? 'stale' : 'signin', note });
                else
                    this._set({ id: 'codex', name: 'Codex', plan: '', windows: [], updated: 0, state: 'signin', note });
            });
        });
    }

    // Up to CODEX_FILES newest ~/.codex/sessions/YYYY/MM/DD/*.jsonl, walking
    // the dated folders newest first.
    _newestCodexLogs(done) {
        let out = [];
        let walk = (dir, depth, next) => {
            this._listDir(dir, names => {
                names.sort().reverse();
                let i = 0;
                let step = () => {
                    if (out.length >= CODEX_FILES || i >= names.length) {
                        next();
                        return;
                    }
                    let name = names[i++];
                    let child = GLib.build_filenamev([dir, name]);
                    if (depth < 3) {
                        if (/^\d+$/.test(name))
                            walk(child, depth + 1, step);
                        else
                            step();
                    } else {
                        if (name.endsWith('.jsonl'))
                            out.push(child);
                        step();
                    }
                };
                step();
            });
        };
        walk(home('.codex', 'sessions'), 0, () => done(out));
    }

    _readCodexTail(files, index, done) {
        if (index >= files.length) {
            done(null);
            return;
        }
        let file = Gio.File.new_for_path(files[index]);
        file.read_async(GLib.PRIORITY_LOW, this._cancellable, (f, res) => {
            let stream;
            try {
                stream = f.read_finish(res);
                // lseek only: no blocking read.
                if (stream.can_seek()) {
                    let size = stream.query_info('standard::size', null).get_size();
                    if (size > CODEX_TAIL)
                        stream.seek(size - CODEX_TAIL, GLib.SeekType.SET, null);
                }
            } catch (e) {
                if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    this._readCodexTail(files, index + 1, done);
                return;
            }
            stream.read_bytes_async(CODEX_TAIL, GLib.PRIORITY_LOW, this._cancellable, (s, r) => {
                let found = null;
                try {
                    let text = new TextDecoder('utf-8').decode(s.read_bytes_finish(r).toArray());
                    s.close(null);
                    let lines = text.split('\n');
                    for (let i = lines.length - 1; i >= 0 && !found; i--) {
                        if (!lines[i].includes('"rate_limits"'))
                            continue;
                        try {
                            let rec = JSON.parse(lines[i]);
                            let limits = rec?.payload?.rate_limits ?? rec?.rate_limits;
                            if (limits?.primary || limits?.secondary)
                                found = { limits, at: Date.parse(rec.timestamp) || 0 };
                        } catch (e) {
                            // A line cut by the tail window: skip it.
                        }
                    }
                } catch (e) {
                    if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        return;
                }
                if (found)
                    done(found);
                else
                    this._readCodexTail(files, index + 1, done);
            });
        });
    }

    // ------------------------------------------------------------ plumbing

    _set(provider) {
        this.providers.set(provider.id, provider);
        this.onChanged?.();
    }

    _drop(id) {
        if (this.providers.delete(id))
            this.onChanged?.();
    }

    // done(json), done(null) when unreadable, done(undefined) when missing.
    _readJson(path, done) {
        this._busy++;
        Gio.File.new_for_path(path).load_contents_async(this._cancellable, (f, res) => {
            this._busy--;
            let json = null;
            try {
                let [, bytes] = f.load_contents_finish(res);
                json = JSON.parse(new TextDecoder('utf-8').decode(bytes));
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND)) {
                    done(undefined);
                    return;
                }
            }
            done(json);
        });
    }

    _listDir(path, done) {
        Gio.File.new_for_path(path).enumerate_children_async('standard::name', Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_LOW, this._cancellable, (f, res) => {
                let en;
                try {
                    en = f.enumerate_children_finish(res);
                } catch (e) {
                    if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                        done([]);
                    return;
                }
                let names = [];
                let more = () => en.next_files_async(64, GLib.PRIORITY_LOW, this._cancellable, (e2, r2) => {
                    let infos;
                    try {
                        infos = e2.next_files_finish(r2);
                    } catch (e) {
                        if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                            done(names);
                        return;
                    }
                    if (!infos.length) {
                        en.close_async(GLib.PRIORITY_LOW, null, null);
                        done(names);
                        return;
                    }
                    for (let info of infos)
                        names.push(info.get_name());
                    more();
                });
                more();
            });
    }

    // GET with headers; done(status, json | null). Status 0 = no response.
    _getJson(url, headers, done) {
        this._busy++;
        let msg = Soup.Message.new('GET', url);
        for (let [k, v] of Object.entries(headers))
            msg.request_headers.append(k, v);
        this._session.send_and_read_async(msg, GLib.PRIORITY_DEFAULT, this._cancellable, (session, res) => {
            this._busy--;
            let status = 0, json = null;
            try {
                let bytes = session.send_and_read_finish(res);
                status = msg.get_status();
                if (status === 200)
                    json = JSON.parse(new TextDecoder('utf-8').decode(bytes.get_data()));
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
                logDebug(`AI usage request failed: ${e.message}`);
            }
            done(status, json);
        });
    }
}
