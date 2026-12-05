// SPDX-License-Identifier: GPL-3.0-or-later

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as Main from 'resource:///org/gnome/shell/ui/main.js';
import * as MessageTray from 'resource:///org/gnome/shell/ui/messageTray.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as ShellUtil from 'resource:///org/gnome/shell/misc/util.js';
import {Extension, gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ErrorKind, LlamaSwapClient} from './lib/client.js';
import {ConfigHints} from './lib/configHints.js';
import {DetailsCache} from './lib/detailsCache.js';
import {Indicator} from './lib/indicator.js';
import {ApiKeyDialog} from './lib/keyDialog.js';
import {ConnectionState, Monitor} from './lib/monitor.js';
import {lookupApiKey, storeApiKey, watchKeyring} from './lib/secret.js';
import {ServiceController, detectUnits} from './lib/service.js';
import * as Util from './lib/util.js';

const CONNECTION_KEYS = [
    'server-url', 'api-key-revision', 'tls-verify', 'request-timeout',
    'use-events', 'poll-interval',
];
const SERVICE_KEYS = ['manage-service', 'service-scope', 'service-unit'];
const PLACEMENT_KEYS = ['panel-position', 'panel-index'];
const SAMPLING_KEYS = [
    'panel-speed', 'panel-prompt-percent', 'prompt-time-left', 'live-interval',
];

export default class LlamaSwapExtension extends Extension {
    enable() {
        this._settings = this.getSettings();
        this._cancellable = new Gio.Cancellable();
        this._source = null;
        this._dialog = null;
        this._lastConnection = null;
        this._wasActive = false;
        this._apiKey = '';
        this._keyringLocked = false;
        this._keyringWatch = null;

        this._client = new LlamaSwapClient();
        this._monitor = new Monitor(this._client);
        this._service = new ServiceController();
        this._hints = new ConfigHints();
        this._detailsCache = new DetailsCache(this.uuid);
        this._cacheLoaded = this._detailsCache.load(this._cancellable);

        this._monitorIds = [
            this._monitor.connect('model-ready', model => this._onModelReady(model)),
            this._monitor.connect('load-failed', (id, error) => this._onLoadFailed(id, error)),
            this._monitor.connect('action-failed', error => {
                this._notify(_('llama-swap request failed'), error.message);
            }),
            this._monitor.connect('changed', () => this._onMonitorChanged()),
            this._monitor.connect('details-changed', () => {
                const server = this._client.baseUrl;
                if (server)
                    this._detailsCache.set(server, this._monitor.exportDetails());
            }),
        ];
        this._serviceId = this._service.connect('changed', () => this._onServiceChanged());
        // While the server refuses us, look in the keyring again before each
        // retry: the key may have become readable or changed meanwhile.
        this._monitor.refreshCredentials = () => this._refreshCredentials();

        for (const key of CONNECTION_KEYS) {
            this._settings.connectObject(
                `changed::${key}`, () => this._applyConnection(), this);
        }
        for (const key of SERVICE_KEYS) {
            this._settings.connectObject(
                `changed::${key}`, () => this._applyService(), this);
        }
        for (const key of PLACEMENT_KEYS) {
            this._settings.connectObject(
                `changed::${key}`, () => this._createIndicator(), this);
        }

        for (const key of SAMPLING_KEYS) {
            this._settings.connectObject(
                `changed::${key}`, () => this._applySampling(), this);
        }
        this._applySampling();

        this._settings.connectObject(
            'changed::config-path', () => this._applyConfigPath(), this);
        this._applyConfigPath();

        this._createIndicator();
        this._firstRun().finally(() => {
            // disable() may have run while detection was in flight.
            if (!this._settings)
                return;
            this._applyService();
            this._applyConnection();
        });
        this._watchKeyring();
    }

    disable() {
        this._cancellable.cancel();
        this._cancellable = null;

        this._settings.disconnectObject(this);
        this._keyringWatch?.stop();
        this._keyringWatch = null;

        this._dialog?.disconnectObject(this);
        this._dialog?.destroy();
        this._dialog = null;
        this._source?.disconnectObject(this);
        this._source?.destroy();
        this._source = null;

        this._indicator?.destroy();
        this._indicator = null;

        for (const id of this._monitorIds)
            this._monitor.disconnect(id);
        this._monitorIds = null;
        this._monitor.destroy();
        this._monitor = null;
        this._service.disconnect(this._serviceId);
        this._serviceId = null;
        this._service.destroy();
        this._service = null;
        this._client.destroy();
        this._client = null;
        this._detailsCache = null;
        this._cacheLoaded = null;
        this._hints.destroy();
        this._hints = null;

        this._settings = null;
    }

    _createIndicator() {
        this._indicator?.destroy();
        this._indicator = new Indicator({
            path: this.path,
            settings: this._settings,
            monitor: this._monitor,
            service: this._service,
            hints: this._hints,
            actions: {
                openPreferences: () => this._openPreferences(),
                enterApiKey: () => this._promptForApiKey(),
                unlockKeyring: () => this._unlockKeyring(),
                isKeyringLocked: () => this._keyringLocked,
                unloadAll: () => this._unloadAll(),
                openWebUi: () => this._openWebUi(),
                editConfig: () => this._editConfig(),
                startService: () => this._serviceJob('start'),
                stopService: () => this._stopService(),
                restartService: () => this._restartService(),
            },
        });
        Main.panel.addToStatusArea(
            this.uuid, this._indicator,
            this._settings.get_int('panel-index'),
            this._settings.get_string('panel-position'));
    }

    /**
     * On the very first run, look for a llama-swap unit and adopt what it
     * tells us, so the extension works without visiting the settings.
     */
    async _firstRun() {
        const settings = this._settings;
        if (settings.get_boolean('first-run-done'))
            return;

        let units = [];
        try {
            units = await detectUnits();
        } catch (e) {
            console.debug(`llama-swap: unit detection failed: ${e.message}`);
        }
        if (!this._settings)
            return;

        settings.set_boolean('first-run-done', true);
        const [found] = units;
        if (!found)
            return;

        // Only fill in what the user has not set themselves.
        if (!settings.get_user_value('service-unit')) {
            settings.set_string('service-scope', found.scope);
            settings.set_string('service-unit', found.unit);
            settings.set_boolean('manage-service', true);
        }
        if (found.serverUrl && !settings.get_user_value('server-url'))
            settings.set_string('server-url', found.serverUrl);
        if (found.configPath && !settings.get_user_value('config-path'))
            settings.set_string('config-path', found.configPath);
    }

    /**
     * Open the settings, or bring them to the front if they are already
     * open: asking for them again does not raise a window that is covered.
     */
    _openPreferences() {
        const existing = global.get_window_actors()
            .map(actor => actor.meta_window)
            .find(window =>
                window.get_wm_class()?.includes('org.gnome.Shell.Extensions') &&
                window.get_title() === this.metadata.name);
        if (existing)
            Main.activateWindow(existing);
        else
            this.openPreferences();
    }

    /** The configuration file doubles as a source of hints about models. */
    _applyConfigPath() {
        this._hints.setPath(
            Util.expandPath(this._settings.get_string('config-path')) ||
            Util.defaultConfigPath());
    }

    async _applyConnection() {
        const settings = this._settings;
        const cancellable = this._cancellable;

        const {key: apiKey, locked} = await this._readKey();
        if (cancellable.is_cancelled())
            return;
        this._apiKey = apiKey;
        this._setKeyringLocked(locked);

        // Badges from an earlier session show at once; the server's own
        // answers replace them as they arrive.
        await this._cacheLoaded;
        if (cancellable.is_cancelled())
            return;

        const baseUrl = Util.normalizeBaseUrl(settings.get_string('server-url'));
        this._monitor.stop();
        this._monitor.seedDetails(baseUrl ? this._detailsCache.get(baseUrl) : {});
        this._client.configure({
            baseUrl,
            apiKey,
            timeout: settings.get_int('request-timeout'),
            tlsVerify: settings.get_boolean('tls-verify'),
        });
        this._monitor.configure({
            useEvents: settings.get_boolean('use-events'),
            pollInterval: settings.get_int('poll-interval'),
        });
        if (baseUrl)
            this._monitor.start();
    }

    /** Keep live figures coming for the top bar, if it shows any. */
    _applySampling() {
        const live = this._settings.get_string('panel-speed') === 'live' ||
            this._settings.get_boolean('panel-prompt-percent') ||
            this._settings.get_boolean('prompt-time-left');
        this._monitor.setBackgroundSampling(
            live ? this._settings.get_int('live-interval') : 0);
    }

    /**
     * Read the key without ever prompting; failures count as "no key".
     *
     * @param {object} [options] - passed on to lookupApiKey()
     * @returns {Promise<{key: string, locked: boolean}>}
     */
    async _readKey(options = {}) {
        try {
            return await lookupApiKey({cancellable: this._cancellable, ...options});
        } catch (e) {
            if (!this._cancellable?.is_cancelled())
                console.warn(`llama-swap: reading the API key failed: ${e.message}`);
            return {key: '', locked: false};
        }
    }

    _setKeyringLocked(locked) {
        if (locked === this._keyringLocked)
            return;
        this._keyringLocked = locked;
        this._indicator?.refresh();
    }

    /**
     * At login the extension can start before the keyring is unlocked.
     * Reconnect the moment it opens instead of waiting for a retry.
     */
    async _watchKeyring() {
        const cancellable = this._cancellable;
        try {
            const watch = await watchKeyring(() => {
                if (this._keyringLocked ||
                    this._monitor?.connection === ConnectionState.UNAUTHORIZED)
                    this._applyConnection();
            }, cancellable);
            if (cancellable.is_cancelled())
                watch.stop();
            else
                this._keyringWatch = watch;
        } catch (e) {
            if (!cancellable.is_cancelled())
                console.debug(`llama-swap: cannot watch the keyring: ${e.message}`);
        }
    }

    /** Called by the monitor before it retries after a 401. */
    async _refreshCredentials() {
        const cancellable = this._cancellable;
        const {key, locked} = await this._readKey();
        if (!cancellable || cancellable.is_cancelled())
            return;

        this._setKeyringLocked(locked);
        if (key === this._apiKey)
            return;
        this._apiKey = key;
        const settings = this._settings;
        this._client.configure({
            baseUrl: Util.normalizeBaseUrl(settings.get_string('server-url')),
            apiKey: key,
            timeout: settings.get_int('request-timeout'),
            tlsVerify: settings.get_boolean('tls-verify'),
        });
    }

    /** Ask the user to unlock the keyring, then reconnect. */
    async _unlockKeyring() {
        const cancellable = this._cancellable;
        await this._readKey({unlock: true});
        if (cancellable.is_cancelled())
            return;
        this._applyConnection();
    }

    _applyService() {
        const settings = this._settings;
        const unit = settings.get_boolean('manage-service')
            ? settings.get_string('service-unit')
            : '';
        this._wasActive = false;
        this._service.configure(settings.get_string('service-scope'), unit)
            .catch(e => console.warn(`llama-swap: watching the unit failed: ${e.message}`));
    }

    _onServiceChanged() {
        // Reconnect as soon as the service comes up instead of waiting for
        // the next retry.
        const active = this._service.activeState === 'active';
        if (active && !this._wasActive &&
            this._monitor.connection === ConnectionState.UNREACHABLE)
            this._monitor.restart();
        this._wasActive = active;
    }

    _onMonitorChanged() {
        const {connection} = this._monitor;
        const previous = this._lastConnection;
        if (connection === previous)
            return;

        const settled = [
            ConnectionState.CONNECTED,
            ConnectionState.UNREACHABLE,
            ConnectionState.UNAUTHORIZED,
        ];
        if (!settled.includes(connection))
            return;
        this._lastConnection = connection;

        // Always say so when a key is needed: nothing works until it is
        // entered, and the notification is the way to enter it.
        if (connection === ConnectionState.UNAUTHORIZED) {
            // A locked keyring is not a missing key. It usually opens by
            // itself moments after login, so stay quiet; the menu offers
            // to unlock it and we reconnect as soon as it opens.
            if (this._keyringLocked)
                return;
            this._notify(
                _('llama-swap needs an API key'),
                _('The server rejected the request. Enter the key to connect.'),
                [[_('Enter API Key'), () => this._promptForApiKey()]],
                {persistent: true});
            return;
        }

        if (!this._settings.get_boolean('notify-connection') || previous === null)
            return;
        if (connection === ConnectionState.CONNECTED) {
            this._notify(_('llama-swap is reachable again'));
        } else if (previous === ConnectionState.CONNECTED) {
            this._notify(_('Lost connection to llama-swap'),
                this._monitor.error ?? '');
        }
    }

    _displayName(id) {
        return Util.displayName(
            id, this._settings.get_value('model-aliases').deepUnpack());
    }

    _onModelReady(model) {
        if (!this._settings.get_boolean('notify-model-ready'))
            return;
        // Translators: %s is a model name
        this._notify(_('%s is ready').format(this._displayName(model.id)));
    }

    _onLoadFailed(id, error) {
        if (!this._settings.get_boolean('notify-load-failed'))
            return;
        // Translators: %s is a model name
        this._notify(_('%s failed to load').format(this._displayName(id)), error.message);
    }

    _notify(title, body = '', actions = [], {persistent = false} = {}) {
        if (!this._source) {
            this._source = new MessageTray.Source({
                title: 'llama-swap',
                icon: Gio.icon_new_for_string(GLib.build_filenamev([
                    this.path, 'icons', 'hicolor', 'scalable', 'status',
                    'llama-swap-symbolic.svg',
                ])),
            });
            this._source.connectObject('destroy', () => (this._source = null), this);
            Main.messageTray.add(this._source);
        }

        const notification = new MessageTray.Notification({
            source: this._source,
            title,
            body,
            isTransient: !persistent,
        });
        for (const [label, callback] of actions)
            notification.addAction(label, callback);
        this._source.addNotification(notification);
    }

    _confirm({title, description, confirmLabel, onConfirm}) {
        const dialog = new ModalDialog.ModalDialog({destroyOnClose: true});
        dialog.contentLayout.add_child(
            new Dialog.MessageDialogContent({title, description}));
        dialog.setButtons([
            {
                label: _('Cancel'),
                action: () => dialog.close(),
                key: Clutter.KEY_Escape,
                default: true,
            },
            {
                label: confirmLabel,
                action: () => {
                    dialog.close();
                    onConfirm();
                },
            },
        ]);
        this._showDialog(dialog);
    }

    _showDialog(dialog) {
        this._dialog?.destroy();
        dialog.connectObject('destroy', () => {
            if (this._dialog === dialog)
                this._dialog = null;
        }, this);
        this._dialog = dialog;
        dialog.open();
    }

    _promptForApiKey() {
        const server = this._settings.get_string('server-url')
            .replace(/^[a-z]+:\/\//iu, '');
        this._showDialog(new ApiKeyDialog({
            server,
            onSubmit: key => this._saveApiKey(key),
        }));
    }

    /**
     * Check a key against the server, then keep it in the keyring.
     * Rejects with a message meant for the user.
     *
     * @param {string} key - the key as typed
     */
    async _saveApiKey(key) {
        const settings = this._settings;
        const probe = new LlamaSwapClient();
        probe.configure({
            baseUrl: Util.normalizeBaseUrl(settings.get_string('server-url')),
            apiKey: key,
            timeout: settings.get_int('request-timeout'),
            tlsVerify: settings.get_boolean('tls-verify'),
        });
        try {
            await probe.getModels();
        } catch (e) {
            if (e.kind === ErrorKind.UNAUTHORIZED)
                throw new Error(_('The server rejected that key.'), {cause: e});
            // Translators: %s is a technical error message
            throw new Error(_('Could not check the key: %s').format(e.message), {cause: e});
        } finally {
            probe.destroy();
        }

        try {
            await storeApiKey(key);
        } catch (e) {
            // Translators: %s is a technical error message
            throw new Error(
                _('Could not save the key to the keyring: %s').format(e.message), {cause: e});
        }

        // disable() may have run while we were waiting.
        if (this._settings !== settings)
            return;
        this._source?.destroy();
        // Makes _applyConnection() read the key again and reconnect.
        settings.set_uint('api-key-revision',
            settings.get_uint('api-key-revision') + 1);
    }

    _unloadAll() {
        if (!this._settings.get_boolean('confirm-unload-all')) {
            this._monitor.unloadAll();
            return;
        }
        this._confirm({
            title: _('Unload all models?'),
            description: _('Requests that are still running will be interrupted.'),
            confirmLabel: _('Unload All'),
            onConfirm: () => this._monitor.unloadAll(),
        });
    }

    _serviceJob(method) {
        this._service[method]().catch(e => {
            this._notify(_('Could not control the llama-swap service'), e.message);
        });
    }

    _stopService() {
        if (!this._settings.get_boolean('confirm-stop-service')) {
            this._serviceJob('stop');
            return;
        }
        this._confirm({
            // Translators: %s is a systemd unit name
            title: _('Stop %s?').format(this._service.unit),
            description: _('All loaded models will be unloaded and the server will stop answering requests.'),
            confirmLabel: _('Stop'),
            onConfirm: () => this._serviceJob('stop'),
        });
    }

    _restartService() {
        if (!this._settings.get_boolean('confirm-stop-service')) {
            this._serviceJob('restart');
            return;
        }
        this._confirm({
            // Translators: %s is a systemd unit name
            title: _('Restart %s?').format(this._service.unit),
            description: _('All loaded models will be unloaded.'),
            confirmLabel: _('Restart'),
            onConfirm: () => this._serviceJob('restart'),
        });
    }

    _openWebUi() {
        const baseUrl = Util.normalizeBaseUrl(this._settings.get_string('server-url'));
        if (!baseUrl)
            return;
        try {
            Gio.AppInfo.launch_default_for_uri(
                `${baseUrl}/ui/`, global.create_app_launch_context(0, -1));
        } catch (e) {
            this._notify(_('Could not open the web UI'), e.message);
        }
    }

    _editConfig() {
        const settingsAction = [_('Open Settings'), () => this._openPreferences()];
        const path = Util.expandPath(this._settings.get_string('config-path')) ||
            Util.defaultConfigPath();
        const file = Gio.File.new_for_path(path);
        const cancellable = this._cancellable;

        file.query_info_async(
            Gio.FILE_ATTRIBUTE_STANDARD_TYPE, Gio.FileQueryInfoFlags.NONE,
            GLib.PRIORITY_DEFAULT, cancellable, (source, result) => {
                try {
                    source.query_info_finish(result);
                } catch (e) {
                    if (cancellable.is_cancelled())
                        return;
                    this._notify(
                        _('Configuration file not found'),
                        // Translators: %s is a file path
                        _('%s does not exist. Set the path in Settings.').format(path),
                        [settingsAction]);
                    return;
                }

                try {
                    if (this._settings.get_string('editor-mode') === 'custom') {
                        ShellUtil.trySpawn(Util.buildEditorArgv(
                            this._settings.get_string('editor-command'), path));
                    } else {
                        Gio.AppInfo.launch_default_for_uri(
                            file.get_uri(), global.create_app_launch_context(0, -1));
                    }
                } catch (e) {
                    this._notify(
                        _('Could not open the configuration file'), e.message,
                        [settingsAction]);
                }
            });
    }
}
