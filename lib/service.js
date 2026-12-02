// SPDX-License-Identifier: GPL-3.0-or-later
//
// Talks to systemd over D-Bus to watch, start and stop the unit that runs
// llama-swap. Shared by the shell process and the preferences window.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {Emitter} from './util.js';

const SYSTEMD_NAME = 'org.freedesktop.systemd1';
const SYSTEMD_PATH = '/org/freedesktop/systemd1';
const MANAGER_IFACE = 'org.freedesktop.systemd1.Manager';
const UNIT_IFACE = 'org.freedesktop.systemd1.Unit';
const SERVICE_IFACE = 'org.freedesktop.systemd1.Service';
const PROPERTIES_IFACE = 'org.freedesktop.DBus.Properties';

const DETECT_PATTERNS = ['*llama-swap*.service', '*llama_swap*.service', '*llamaswap*.service'];
const CALL_TIMEOUT_MS = 30000;
const WATCHED_PROPERTIES = ['LoadState', 'ActiveState', 'SubState'];

export const Scope = {
    USER: 'user',
    SYSTEM: 'system',
};

/**
 * @param {string} scope - one of Scope
 * @returns {Promise<Gio.DBusConnection>}
 */
function getBus(scope) {
    const type = scope === Scope.SYSTEM ? Gio.BusType.SYSTEM : Gio.BusType.SESSION;
    return new Promise((resolve, reject) => {
        Gio.bus_get(type, null, (source, result) => {
            try {
                resolve(Gio.bus_get_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/**
 * @param {Gio.DBusConnection} bus - connection to call on
 * @param {string} path - object path
 * @param {string} iface - interface name
 * @param {string} method - method name
 * @param {GLib.Variant|null} params - arguments tuple
 * @param {object} [options] - call options
 * @param {boolean} [options.interactive] - allow a polkit prompt
 * @param {Gio.Cancellable} [options.cancellable] - cancellable
 * @returns {Promise<any[]>} the unpacked reply
 */
function call(bus, path, iface, method, params, {interactive = false, cancellable = null} = {}) {
    const flags = interactive
        ? Gio.DBusCallFlags.ALLOW_INTERACTIVE_AUTHORIZATION
        : Gio.DBusCallFlags.NONE;
    return new Promise((resolve, reject) => {
        bus.call(SYSTEMD_NAME, path, iface, method, params, null, flags,
            CALL_TIMEOUT_MS, cancellable, (connection, result) => {
                try {
                    resolve(connection.call_finish(result).recursiveUnpack());
                } catch (e) {
                    if (e instanceof GLib.Error)
                        Gio.DBusError.strip_remote_error(e);
                    reject(e);
                }
            });
    });
}

function normalizeUnitName(name) {
    const trimmed = (name ?? '').trim();
    if (!trimmed)
        return '';
    return /\.[a-z]+$/u.test(trimmed) ? trimmed : `${trimmed}.service`;
}

/**
 * Work out what llama-swap was started with.
 *
 * @param {string[]} argv - the unit's command line
 * @returns {{serverUrl: string|null, configPath: string|null}}
 */
export function parseExecStart(argv) {
    const options = {};
    for (let i = 0; i < argv.length; i++) {
        const match = /^--?([a-z-]+)(?:=(.*))?$/u.exec(argv[i]);
        if (!match)
            continue;
        const [, key, inline] = match;
        if (inline !== undefined)
            options[key] = inline;
        else if (i + 1 < argv.length && !argv[i + 1].startsWith('-'))
            options[key] = argv[++i];
        else
            options[key] = '';
    }

    let serverUrl = null;
    const tls = Boolean(options['tls-cert-file']);
    const listen = options.listen ?? null;
    if (listen !== null) {
        const match = /^(.*):(\d+)$/u.exec(listen);
        if (match) {
            let [, host] = match;
            const [, , port] = match;
            if (!host || host === '0.0.0.0')
                host = '127.0.0.1';
            else if (host === '[::]' || host === '::')
                host = '[::1]';
            serverUrl = `${tls ? 'https' : 'http'}://${host}:${port}`;
        }
    }

    return {serverUrl, configPath: options.config || null};
}

/**
 * Look for units that run llama-swap in one scope.
 *
 * @param {string} scope - one of Scope
 * @returns {Promise<object[]>}
 */
async function detectInScope(scope) {
    const bus = await getBus(scope);
    const names = new Set();

    const [files] = await call(bus, SYSTEMD_PATH, MANAGER_IFACE,
        'ListUnitFilesByPatterns',
        new GLib.Variant('(asas)', [[], DETECT_PATTERNS]));
    for (const [path] of files)
        names.add(GLib.path_get_basename(path));

    const [units] = await call(bus, SYSTEMD_PATH, MANAGER_IFACE,
        'ListUnitsByPatterns',
        new GLib.Variant('(asas)', [[], DETECT_PATTERNS]));
    for (const [name] of units)
        names.add(name);

    const found = [];
    for (const name of names) {
        // Template units cannot be controlled without an instance name.
        if (name.includes('@.'))
            continue;

        const entry = {scope, unit: name, activeState: 'unknown', serverUrl: null, configPath: null};
        try {
            // eslint-disable-next-line no-await-in-loop
            const [unitPath] = await call(bus, SYSTEMD_PATH, MANAGER_IFACE,
                'LoadUnit', new GLib.Variant('(s)', [name]));
            // eslint-disable-next-line no-await-in-loop
            const [activeState] = await call(bus, unitPath, PROPERTIES_IFACE,
                'Get', new GLib.Variant('(ss)', [UNIT_IFACE, 'ActiveState']));
            entry.activeState = activeState;
            // eslint-disable-next-line no-await-in-loop
            const [execStart] = await call(bus, unitPath, PROPERTIES_IFACE,
                'Get', new GLib.Variant('(ss)', [SERVICE_IFACE, 'ExecStart']));
            if (execStart?.[0]?.[1])
                Object.assign(entry, parseExecStart(execStart[0][1]));
        } catch (e) {
            console.debug(`llama-swap: could not inspect ${name}: ${e.message}`);
        }
        found.push(entry);
    }
    return found;
}

/**
 * Look for llama-swap units in the user and system scope.
 * Running units come first, then user units before system ones.
 *
 * @returns {Promise<object[]>} entries of
 *   `{scope, unit, activeState, serverUrl, configPath}`
 */
export async function detectUnits() {
    const results = await Promise.allSettled(
        [Scope.USER, Scope.SYSTEM].map(detectInScope));

    const rank = entry =>
        (entry.activeState === 'active' ? 0 : 2) +
        (entry.scope === Scope.USER ? 0 : 1);
    return results
        .filter(result => result.status === 'fulfilled')
        .flatMap(result => result.value)
        .sort((a, b) => rank(a) - rank(b));
}

/**
 * Watches one systemd unit.
 *
 * Signals:
 *  - `changed`: `loadState`, `activeState` or `subState` changed
 */
export class ServiceController extends Emitter {
    constructor() {
        super();
        this._bus = null;
        this._scope = Scope.USER;
        this._unit = '';
        this._unitPath = null;
        this._signalId = 0;
        this._reloadSignalId = 0;
        this._subscribed = false;
        this._cancellable = null;

        this._reset();
    }

    _reset() {
        this.loadState = 'unknown';
        this.activeState = 'unknown';
        this.subState = 'unknown';
        this.error = null;
    }

    get scope() {
        return this._scope;
    }

    get unit() {
        return this._unit;
    }

    /** Whether a unit is configured at all. */
    get configured() {
        return Boolean(this._unit);
    }

    /** Whether the unit exists and can be controlled. */
    get available() {
        return this.configured && this.error === null &&
            this.loadState !== 'not-found' && this.loadState !== 'unknown';
    }

    get isActive() {
        return ['active', 'activating', 'reloading'].includes(this.activeState);
    }

    get isBusy() {
        return ['activating', 'deactivating', 'reloading'].includes(this.activeState);
    }

    /**
     * Start watching a unit; an empty unit name stops watching.
     *
     * @param {string} scope - one of Scope
     * @param {string} unit - unit name, `.service` is implied
     */
    async configure(scope, unit) {
        this._teardown();
        this._scope = scope === Scope.SYSTEM ? Scope.SYSTEM : Scope.USER;
        this._unit = normalizeUnitName(unit);
        this._reset();
        this.emit('changed');

        if (!this._unit)
            return;

        const cancellable = new Gio.Cancellable();
        this._cancellable = cancellable;
        try {
            const bus = await getBus(this._scope);
            if (cancellable.is_cancelled())
                return;
            this._bus = bus;

            // Without a subscription systemd does not announce changes.
            await call(bus, SYSTEMD_PATH, MANAGER_IFACE, 'Subscribe', null, {cancellable});
            this._subscribed = true;

            // Unit files can appear or change; follow daemon reloads.
            this._reloadSignalId = bus.signal_subscribe(
                SYSTEMD_NAME, MANAGER_IFACE, 'Reloading', SYSTEMD_PATH, null,
                Gio.DBusSignalFlags.NONE, (_c, _s, _p, _i, _n, params) => {
                    const [active] = params.deepUnpack();
                    if (!active)
                        this._refresh();
                });

            await this._bind(cancellable);
        } catch (e) {
            if (cancellable.is_cancelled())
                return;
            this.error = e.message;
            this.emit('changed');
        }
    }

    async _bind(cancellable) {
        const [unitPath] = await call(this._bus, SYSTEMD_PATH, MANAGER_IFACE,
            'LoadUnit', new GLib.Variant('(s)', [this._unit]), {cancellable});
        if (cancellable.is_cancelled())
            return;

        if (this._signalId)
            this._bus.signal_unsubscribe(this._signalId);
        this._unitPath = unitPath;
        this._signalId = this._bus.signal_subscribe(
            SYSTEMD_NAME, PROPERTIES_IFACE, 'PropertiesChanged', unitPath,
            UNIT_IFACE, Gio.DBusSignalFlags.NONE,
            (_c, _s, _p, _i, _n, params) => {
                // Only unpack what we need: the dictionary also carries
                // 64-bit counters that do not fit a JS number.
                const [, changed] = params.deepUnpack();
                const wanted = {};
                for (const property of WATCHED_PROPERTIES) {
                    if (changed[property])
                        wanted[property] = changed[property].unpack();
                }
                this._apply(wanted);
            });

        const values = await Promise.all(WATCHED_PROPERTIES.map(
            property => call(this._bus, unitPath, PROPERTIES_IFACE, 'Get',
                new GLib.Variant('(ss)', [UNIT_IFACE, property]), {cancellable})));
        if (cancellable.is_cancelled())
            return;
        this._apply(Object.fromEntries(
            WATCHED_PROPERTIES.map((property, i) => [property, values[i][0]])));
    }

    async _refresh() {
        const cancellable = this._cancellable;
        if (!cancellable || !this._bus)
            return;
        try {
            await this._bind(cancellable);
        } catch (e) {
            if (!cancellable.is_cancelled())
                console.debug(`llama-swap: refreshing unit state failed: ${e.message}`);
        }
    }

    _apply(properties) {
        let changed = this.error !== null;
        this.error = null;
        for (const [property, key] of [
            ['LoadState', 'loadState'],
            ['ActiveState', 'activeState'],
            ['SubState', 'subState'],
        ]) {
            const value = properties[property];
            if (typeof value !== 'string' || this[key] === value)
                continue;
            this[key] = value;
            changed = true;
        }
        if (changed)
            this.emit('changed');
    }

    _job(method) {
        if (!this._bus || !this._unit)
            return Promise.reject(new Error('No service configured'));
        // Controlling system units needs authorisation; let polkit ask.
        return call(this._bus, SYSTEMD_PATH, MANAGER_IFACE, method,
            new GLib.Variant('(ss)', [this._unit, 'replace']),
            {interactive: true});
    }

    start() {
        return this._job('StartUnit');
    }

    stop() {
        return this._job('StopUnit');
    }

    restart() {
        return this._job('RestartUnit');
    }

    _teardown() {
        this._cancellable?.cancel();
        this._cancellable = null;

        if (this._bus) {
            if (this._signalId)
                this._bus.signal_unsubscribe(this._signalId);
            if (this._reloadSignalId)
                this._bus.signal_unsubscribe(this._reloadSignalId);
            if (this._subscribed) {
                this._bus.call(SYSTEMD_NAME, SYSTEMD_PATH, MANAGER_IFACE,
                    'Unsubscribe', null, null, Gio.DBusCallFlags.NONE, -1,
                    null, null);
            }
        }
        this._signalId = 0;
        this._reloadSignalId = 0;
        this._subscribed = false;
        this._unitPath = null;
        this._bus = null;
    }

    destroy() {
        this._teardown();
        this.disconnectAll();
    }
}
