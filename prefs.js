// SPDX-License-Identifier: GPL-3.0-or-later

import Adw from 'gi://Adw';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import Gtk from 'gi://Gtk';

import {ExtensionPreferences, gettext as _, ngettext} from 'resource:///org/gnome/Shell/Extensions/js/extensions/prefs.js';

import {ErrorKind, LlamaSwapClient} from './lib/client.js';
import {ConfigHints} from './lib/configHints.js';
import {DetailsCache} from './lib/detailsCache.js';
import {lookupApiKey, storeApiKey} from './lib/secret.js';
import {Scope, ServiceController, detectUnits} from './lib/service.js';
import * as Util from './lib/util.js';

/**
 * Bind an Adw.ComboRow to a string (enum) setting.
 *
 * @param {Gio.Settings} settings - extension settings
 * @param {string} key - settings key
 * @param {Array<[string, string]>} choices - `[value, label]` pairs
 * @param {object} properties - row properties
 * @returns {Adw.ComboRow}
 */
function comboRow(settings, key, choices, properties) {
    const row = new Adw.ComboRow({
        ...properties,
        model: Gtk.StringList.new(choices.map(([, label]) => label)),
    });
    const values = choices.map(([value]) => value);
    const sync = () => {
        const index = values.indexOf(settings.get_string(key));
        if (index >= 0 && row.selected !== index)
            row.selected = index;
    };
    sync();
    const id = settings.connect(`changed::${key}`, sync);
    row.connect('destroy', () => settings.disconnect(id));
    row.connect('notify::selected', () => {
        const value = values[row.selected];
        if (value !== undefined && settings.get_string(key) !== value)
            settings.set_string(key, value);
    });
    return row;
}

function switchRow(settings, key, properties) {
    const row = new Adw.SwitchRow(properties);
    settings.bind(key, row, 'active', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

function spinRow(settings, key, {lower, upper, step = 1, ...properties}) {
    const row = new Adw.SpinRow({
        ...properties,
        adjustment: new Gtk.Adjustment({
            lower, upper, step_increment: step, page_increment: step * 10,
        }),
    });
    settings.bind(key, row, 'value', Gio.SettingsBindFlags.DEFAULT);
    return row;
}

// What each status colour stands for; the colours are those of the state
// dots in stylesheet.css, which the settings window cannot read.
const STATUS_LEGEND = [
    ['#9a9996', () => _('No Model Loaded'), () => _('Also while connecting to the server')],
    ['#57e389', () => _('Idle'), () => _('A model is loaded and has nothing to do')],
    ['#f8e45c', () => _('Loading'), () => _('A model is starting')],
    ['#dc8add', () => _('Reading a Prompt'),
        () => _('Needs live figures from llama.cpp; other busy models show as answering')],
    ['#62a0ea', () => _('Answering'), () => _('A model is generating')],
    ['#ff7b63', () => _('Unreachable'),
        () => _('The server cannot be reached or needs an API key')],
];

/**
 * @returns {Adw.ExpanderRow} the status colours and what they mean
 */
function legendRow() {
    const legend = new Adw.ExpanderRow({
        title: _('Colour Legend'),
        subtitle: _('What each status colour means'),
    });
    for (const [colour, title, subtitle] of STATUS_LEGEND) {
        const row = new Adw.ActionRow({title: title(), subtitle: subtitle()});
        row.add_prefix(new Gtk.Label({
            use_markup: true,
            label: `<span foreground="${colour}" size="x-large">●</span>`,
            valign: Gtk.Align.CENTER,
        }));
        legend.add_row(row);
    }
    return legend;
}

function flatButton(iconName, tooltip) {
    return new Gtk.Button({
        icon_name: iconName,
        tooltip_text: tooltip,
        valign: Gtk.Align.CENTER,
        css_classes: ['flat'],
    });
}

// Names of the capability badges, in the order of Util.TRAITS.
const TRAIT_LABELS = {
    tools: () => _('Tool calling'),
    vision: () => _('Vision'),
    image: () => _('Image generation'),
    speech: () => _('Speech'),
    transcription: () => _('Transcription'),
    embeddings: () => _('Embeddings'),
    reranker: () => _('Reranker'),
};

function describeError(error) {
    switch (error?.kind) {
    case ErrorKind.UNAUTHORIZED:
        return _('The server rejected the API key');
    case ErrorKind.NOT_CONFIGURED:
        return _('The server address is not valid');
    case ErrorKind.UNREACHABLE:
        // Translators: %s is a technical error message
        return _('Cannot reach the server: %s').format(error.message);
    default:
        return error?.message ?? String(error);
    }
}

export default class LlamaSwapPreferences extends ExtensionPreferences {
    async fillPreferencesWindow(window) {
        const settings = this.getSettings();
        window.set_search_enabled(true);
        window.set_default_size(680, 760);

        // Collaborators that must not outlive the window.
        const context = {
            window,
            settings,
            client: new LlamaSwapClient(),
            service: new ServiceController(),
            hints: new ConfigHints(),
            apiKey: '',
        };
        window.connect('close-request', () => {
            context.client.destroy();
            context.service.destroy();
            context.hints.destroy();
            return false;
        });

        try {
            // Opening the settings is a deliberate act, so unlocking is fine.
            context.apiKey = (await lookupApiKey({unlock: true})).key;
        } catch (e) {
            console.warn(`llama-swap: reading the API key failed: ${e.message}`);
        }

        window.add(this._connectionPage(context));
        window.add(this._appearancePage(context));
        window.add(this._behaviorPage(context));
        window.add(this._servicePage(context));
    }

    _toast(context, title) {
        context.window.add_toast(new Adw.Toast({title}));
    }

    _configureClient(context) {
        context.client.configure(
            Util.connectionConfig(context.settings, context.apiKey));
    }

    // ---- Connection ------------------------------------------------------

    _connectionPage(context) {
        const {settings} = context;
        const page = new Adw.PreferencesPage({
            title: _('Connection'),
            icon_name: 'network-server-symbolic',
        });

        const server = new Adw.PreferencesGroup({
            title: _('Server'),
            description: _('Where llama-swap is listening.'),
        });
        page.add(server);

        const urlRow = new Adw.EntryRow({
            title: _('Address'),
            text: settings.get_string('server-url'),
            show_apply_button: true,
            input_purpose: Gtk.InputPurpose.URL,
        });
        urlRow.connect('changed', () => urlRow.remove_css_class('error'));
        urlRow.connect('apply', () => {
            const url = Util.normalizeBaseUrl(urlRow.text);
            if (!url) {
                urlRow.add_css_class('error');
                this._toast(context, _('Enter an address such as http://127.0.0.1:8080'));
                return;
            }
            urlRow.text = url;
            settings.set_string('server-url', url);
        });
        const urlId = settings.connect('changed::server-url', () => {
            if (urlRow.text !== settings.get_string('server-url'))
                urlRow.text = settings.get_string('server-url');
        });
        urlRow.connect('destroy', () => settings.disconnect(urlId));
        server.add(urlRow);

        const keyRow = new Adw.PasswordEntryRow({
            title: _('API Key'),
            text: context.apiKey,
            show_apply_button: true,
        });
        keyRow.connect('apply', async () => {
            const key = keyRow.text.trim();
            try {
                await storeApiKey(key);
                context.apiKey = key;
                // The key lives in the keyring; this tells the extension to
                // read it again.
                settings.set_uint('api-key-revision',
                    settings.get_uint('api-key-revision') + 1);
                this._toast(context, key
                    ? _('API key saved to the keyring')
                    : _('API key removed'));
            } catch (e) {
                // Translators: %s is a technical error message
                this._toast(context, _('Could not save the API key: %s').format(e.message));
            }
        });
        server.add(keyRow);

        const testRow = new Adw.ActionRow({
            title: _('Test Connection'),
            subtitle: _('Uses the saved address and API key'),
        });
        const spinner = new Adw.Spinner({visible: false, valign: Gtk.Align.CENTER});
        const testButton = new Gtk.Button({
            label: _('Test'),
            valign: Gtk.Align.CENTER,
        });
        testRow.add_suffix(spinner);
        testRow.add_suffix(testButton);
        testRow.activatable_widget = testButton;
        testButton.connect('clicked', async () => {
            testButton.sensitive = false;
            spinner.visible = true;
            for (const name of ['success', 'error'])
                testRow.remove_css_class(name);
            this._configureClient(context);
            try {
                const [version, models] = await Promise.all([
                    context.client.getVersion(),
                    context.client.getModels(),
                ]);
                const count = ngettext('%d model', '%d models', models.length)
                    .format(models.length);
                testRow.subtitle = version
                    // Translators: first %s is a version, second "3 models"
                    ? _('Connected to llama-swap %s · %s').format(version, count)
                    // Translators: %s is "3 models"
                    : _('Connected · %s').format(count);
                testRow.add_css_class('success');
            } catch (e) {
                testRow.subtitle = describeError(e);
                testRow.add_css_class('error');
            } finally {
                spinner.visible = false;
                testButton.sensitive = true;
            }
        });
        server.add(testRow);

        const advanced = new Adw.PreferencesGroup({title: _('Network')});
        page.add(advanced);
        advanced.add(switchRow(settings, 'tls-verify', {
            title: _('Verify TLS Certificates'),
            subtitle: _('Turn off only for self-signed certificates you trust'),
        }));
        advanced.add(spinRow(settings, 'request-timeout', {
            title: _('Request Timeout'),
            subtitle: _('Seconds to wait for an answer'),
            lower: 1, upper: 120,
        }));

        const updates = new Adw.PreferencesGroup({title: _('Updates')});
        page.add(updates);
        updates.add(switchRow(settings, 'use-events', {
            title: _('Live Updates'),
            subtitle: _('Follow the server’s event stream; polling is the fallback'),
        }));
        updates.add(spinRow(settings, 'poll-interval', {
            title: _('Polling Interval'),
            subtitle: _('Seconds between checks when live updates are unavailable'),
            lower: 1, upper: 300,
        }));

        return page;
    }

    // ---- Appearance ------------------------------------------------------

    _appearancePage(context) {
        const {settings} = context;
        const page = new Adw.PreferencesPage({
            title: _('Appearance'),
            icon_name: 'applications-graphics-symbolic',
        });

        const panel = new Adw.PreferencesGroup({title: _('Top Bar')});
        page.add(panel);
        panel.add(comboRow(settings, 'panel-position', [
            ['left', _('Left')],
            ['center', _('Center')],
            ['right', _('Right')],
        ], {title: _('Position')}));
        panel.add(spinRow(settings, 'panel-index', {
            title: _('Order'),
            subtitle: _('0 places the icon first in its section'),
            lower: 0, upper: 50,
        }));
        panel.add(comboRow(settings, 'panel-status-style', [
            ['dot', _('Dot')],
            ['icon', _('Icon')],
        ], {
            title: _('Status Colour'),
            subtitle: _('On a dot in the icon\'s corner, or on the icon itself'),
        }));
        panel.add(legendRow());
        const showLabel = switchRow(settings, 'show-label', {
            title: _('Show Model Name'),
            subtitle: _('Next to the icon while a model is loaded'),
        });
        panel.add(showLabel);
        const maxLength = spinRow(settings, 'label-max-length', {
            title: _('Maximum Name Length'),
            subtitle: _('Longer names end in an ellipsis'),
            lower: 4, upper: 40,
        });
        showLabel.bind_property('active', maxLength, 'sensitive',
            GObject.BindingFlags.SYNC_CREATE);
        panel.add(maxLength);
        panel.add(switchRow(settings, 'panel-compact', {
            title: _('Compact Text'),
            subtitle: _('Smaller text next to the icon, to fit more in'),
        }));

        const activity = new Adw.PreferencesGroup({
            title: _('Top Bar Activity'),
            description: _('Shown only while models answer requests, so the top bar stays quiet otherwise'),
        });
        page.add(activity);
        activity.add(comboRow(settings, 'panel-speed', [
            ['off', _('Off')],
            ['last', _('Last Request')],
            ['live', _('Live')],
        ], {
            title: _('Token Speed'),
            subtitle: _('Live speed needs llama.cpp; other servers show their last request'),
        }));
        activity.add(switchRow(settings, 'panel-prompt-percent', {
            title: _('Prompt Percentage'),
            subtitle: _('How far along a llama.cpp model is with a long prompt, in place of the token speed'),
        }));
        activity.add(switchRow(settings, 'prompt-time-left', {
            title: _('Prompt Time Left'),
            subtitle: _('Experimental: guess the time left while a prompt is read, in the menu and the top bar. Accuracy may be low.'),
        }));
        const interval = spinRow(settings, 'live-interval', {
            title: _('Live Update Interval'),
            subtitle: _('Seconds between updates while the menu is closed'),
            lower: 1, upper: 30,
        });
        const syncInterval = () => {
            interval.sensitive = Util.wantsLiveSampling(settings);
        };
        syncInterval();
        const ids = ['changed::panel-speed', 'changed::panel-prompt-percent', 'changed::prompt-time-left']
            .map(signal => settings.connect(signal, syncInterval));
        interval.connect('destroy', () => ids.forEach(id => settings.disconnect(id)));
        activity.add(interval);
        activity.add(switchRow(settings, 'panel-requests', {
            title: _('Request Count'),
            subtitle: _('When two or more requests are in flight'),
        }));
        activity.add(switchRow(settings, 'panel-pulse-busy', {
            title: _('Pulse While Working'),
            subtitle: _('The status colour fades in and out while models load or answer requests'),
        }));

        const menu = new Adw.PreferencesGroup({title: _('Menu')});
        page.add(menu);
        menu.add(comboRow(settings, 'sort-order', [
            ['server', _('Server Order')],
            ['name', _('By Name')],
            ['running-first', _('Running First')],
        ], {
            title: _('Model Order'),
            subtitle: _('Pinned models always come first'),
        }));
        menu.add(switchRow(settings, 'show-filter', {
            title: _('Filter Field'),
            subtitle: _('Shown when there are more than a few models'),
        }));
        menu.add(switchRow(settings, 'show-unlisted', {
            title: _('Show Unlisted Models'),
            subtitle: _('Models marked “unlisted” in the llama-swap configuration'),
        }));
        menu.add(spinRow(settings, 'models-max-height', {
            title: _('Model List Height'),
            subtitle: _('Pixels after which the list scrolls'),
            lower: 120, upper: 1200, step: 20,
        }));

        page.add(this._modelsGroup(context));
        return page;
    }

    _modelsGroup(context) {
        const {settings} = context;
        const group = new Adw.PreferencesGroup({
            title: _('Models'),
            description: _('Give models a friendlier name, choose the badges that say what they can do, pin them to the top of the menu or hide them from it.'),
        });
        const refresh = flatButton('view-refresh-symbolic', _('Reload from server'));
        group.set_header_suffix(refresh);

        let rows = [];
        let serverModels = [];

        const {hints} = context;
        const syncHintsPath = () => hints.setPath(Util.configPath(settings));
        const getManual = () => settings.get_value('model-traits').deepUnpack();
        const setManual = manual => settings.set_value(
            'model-traits', new GLib.Variant('a{sas}', manual));
        const getAliases = () => settings.get_value('model-aliases').deepUnpack();
        const setAlias = (id, alias) => {
            const aliases = getAliases();
            if (alias)
                aliases[id] = alias;
            else
                delete aliases[id];
            settings.set_value('model-aliases', new GLib.Variant('a{ss}', aliases));
        };
        const resolve = model => Util.resolveDetails(model, {
            manual: getManual()[model.id] ?? null,
            hint: hints.get(model.id),
        });

        // What the menu will show for a model, in words.
        const describeBadges = model => {
            const details = resolve(model);
            const parts = details.traits.map(trait => TRAIT_LABELS[trait]());
            const context_ = Util.formatContextLength(details.contextLength);
            if (context_) {
                // Translators: %s is a context window size such as "8K"
                parts.push(_('%s context').format(context_));
            }
            if (details.source === 'manual')
                parts.push(parts.length ? _('set by hand') : _('no badges, set by hand'));
            else if (details.source === 'guessed')
                parts.push(_('guessed'));
            return parts.join(' · ');
        };

        // A popover to choose a model's badges, or leave them automatic.
        const badgeButton = (model, onChanged) => {
            const box = new Gtk.Box({
                orientation: Gtk.Orientation.VERTICAL,
                spacing: 6,
                margin_top: 6, margin_bottom: 6, margin_start: 6, margin_end: 6,
            });
            const alias = new Gtk.Entry({
                placeholder_text: _('Alias'),
                tooltip_text: _('Shown in place of the model’s id. Leave empty to show the id.'),
                text: getAliases()[model.id] ?? '',
                width_chars: 24,
            });
            // Saved when done rather than on every keystroke: each change
            // makes the shell redo its menu.
            const saveAlias = () => {
                const text = alias.text.trim();
                if (text === (getAliases()[model.id] ?? ''))
                    return;
                setAlias(model.id, text);
                onChanged();
            };
            alias.connect('activate', saveAlias);
            box.append(alias);
            box.append(new Gtk.Separator());

            const automatic = new Gtk.CheckButton({
                label: _('Detect badges automatically'),
                active: !(model.id in getManual()),
            });
            box.append(automatic);
            box.append(new Gtk.Separator());

            const checks = new Map();
            let updating = false;
            const show = () => {
                updating = true;
                const {traits} = resolve(model);
                for (const [trait, check] of checks) {
                    check.active = traits.includes(trait);
                    check.sensitive = !automatic.active;
                }
                updating = false;
            };
            const store = () => {
                if (updating)
                    return;
                const manual = getManual();
                if (automatic.active) {
                    delete manual[model.id];
                } else {
                    manual[model.id] = Util.TRAITS.filter(
                        trait => checks.get(trait).active);
                }
                setManual(manual);
                show();
                onChanged();
            };

            for (const trait of Util.TRAITS) {
                const check = new Gtk.CheckButton({label: TRAIT_LABELS[trait]()});
                check.connect('toggled', store);
                checks.set(trait, check);
                box.append(check);
            }
            // Switching to manual starts from what was detected.
            automatic.connect('toggled', store);
            show();

            const popover = new Gtk.Popover({child: box});
            popover.connect('closed', saveAlias);
            return new Gtk.MenuButton({
                icon_name: 'document-properties-symbolic',
                tooltip_text: _('Alias and badges'),
                valign: Gtk.Align.CENTER,
                css_classes: ['flat'],
                popover,
            });
        };

        const toggle = (key, id, active) => {
            const current = settings.get_strv(key);
            const has = current.includes(id);
            if (active && !has)
                settings.set_strv(key, [...current, id]);
            else if (!active && has)
                settings.set_strv(key, current.filter(entry => entry !== id));
        };

        const rebuild = () => {
            rows.forEach(row => group.remove(row));
            rows = [];

            const pinned = settings.get_strv('pinned-models');
            const hidden = settings.get_strv('hidden-models');
            const known = new Set(serverModels.map(model => model.id));
            // Keep entries for models the server no longer reports, so they
            // can still be un-pinned or un-hidden.
            const stale = [...new Set([
                ...pinned, ...hidden,
                ...Object.keys(getManual()), ...Object.keys(getAliases()),
            ])]
                .filter(id => !known.has(id))
                .map(id => ({id, name: '', stale: true}));
            const models = [...serverModels, ...stale];

            if (models.length === 0) {
                const empty = new Adw.ActionRow({
                    title: _('No Models'),
                    subtitle: _('Connect to a server to manage its models here'),
                });
                group.add(empty);
                rows.push(empty);
                return;
            }

            for (const model of models) {
                const row = new Adw.ActionRow({use_markup: false});
                const syncSubtitle = () => {
                    // With an alias the id moves to the subtitle, so it is
                    // always clear which model a row is about.
                    const label = Util.displayName(model.id, getAliases());
                    const details = model.stale
                        ? _('Not reported by the server')
                        : describeBadges(model);
                    row.title = label;
                    row.subtitle = [label === model.id ? '' : model.id, details]
                        .filter(Boolean).join(' · ');
                };
                syncSubtitle();

                const pin = new Gtk.ToggleButton({
                    icon_name: 'starred-symbolic',
                    tooltip_text: _('Pin to the top'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    active: pinned.includes(model.id),
                });
                pin.connect('toggled', () => toggle('pinned-models', model.id, pin.active));
                const hide = new Gtk.ToggleButton({
                    icon_name: 'view-conceal-symbolic',
                    tooltip_text: _('Hide from the menu'),
                    valign: Gtk.Align.CENTER,
                    css_classes: ['flat'],
                    active: hidden.includes(model.id),
                });
                hide.connect('toggled', () => toggle('hidden-models', model.id, hide.active));
                row.add_suffix(badgeButton(model, syncSubtitle));
                row.add_suffix(pin);
                row.add_suffix(hide);

                group.add(row);
                rows.push(row);
            }
        };

        const load = async () => {
            refresh.sensitive = false;
            this._configureClient(context);
            try {
                const listed = await context.client.getModels();
                // What the extension learned earlier (first loads, probes)
                // fills in for models the server is silent about right now.
                const cache = new DetailsCache(this.uuid);
                await cache.load();
                const remembered = cache.get(context.client.baseUrl);
                for (const model of listed) {
                    const known = remembered[model.id];
                    if (!model.traits.length && known?.traits?.length)
                        model.traits = known.traits;
                    model.contextLength ||= known?.contextLength ?? 0;
                }
                serverModels = Util.sortModels(listed, {order: 'name'});
            } catch (e) {
                console.warn(`llama-swap: listing the models failed: ${e.message}`);
                serverModels = [];
            }
            refresh.sensitive = true;
            rebuild();
        };

        // Guesses come from the configuration file; redo the rows when it is
        // (re)read or another one is chosen.
        const hintsId = hints.connect('changed', rebuild);
        const pathId = settings.connect('changed::config-path', syncHintsPath);
        group.connect('destroy', () => {
            hints.disconnect(hintsId);
            settings.disconnect(pathId);
        });
        syncHintsPath();

        refresh.connect('clicked', load);
        rebuild();
        load();
        return group;
    }

    // ---- Behavior --------------------------------------------------------

    _behaviorPage(context) {
        const {settings} = context;
        const page = new Adw.PreferencesPage({
            title: _('Behavior'),
            icon_name: 'preferences-system-symbolic',
        });

        const notifications = new Adw.PreferencesGroup({title: _('Notifications')});
        page.add(notifications);
        notifications.add(switchRow(settings, 'notify-model-ready', {
            title: _('Model Ready'),
            subtitle: _('When a model has finished loading'),
        }));
        notifications.add(switchRow(settings, 'notify-load-failed', {
            title: _('Load Failed'),
            subtitle: _('When a model could not be loaded'),
        }));
        notifications.add(switchRow(settings, 'notify-connection', {
            title: _('Connection Changes'),
            subtitle: _('When the server becomes unreachable or comes back'),
        }));

        const confirmations = new Adw.PreferencesGroup({title: _('Confirmations')});
        page.add(confirmations);
        confirmations.add(switchRow(settings, 'confirm-unload-all', {
            title: _('Unloading All Models'),
            subtitle: _('Ask before unloading everything at once'),
        }));
        confirmations.add(switchRow(settings, 'confirm-stop-service', {
            title: _('Stopping the Service'),
            subtitle: _('Ask before stopping or restarting the systemd unit'),
        }));

        return page;
    }

    // ---- Service ---------------------------------------------------------

    _servicePage(context) {
        const {settings, service} = context;
        const page = new Adw.PreferencesPage({
            title: _('Service'),
            icon_name: 'system-run-symbolic',
        });

        const group = new Adw.PreferencesGroup({
            title: _('systemd Unit'),
            description: _('Start, stop and restart llama-swap from the menu.'),
        });
        page.add(group);

        const manage = new Adw.ExpanderRow({
            title: _('Manage Service'),
            subtitle: _('Show the unit and its controls in the menu'),
            show_enable_switch: true,
        });
        settings.bind('manage-service', manage, 'enable-expansion',
            Gio.SettingsBindFlags.DEFAULT);
        manage.expanded = settings.get_boolean('manage-service');
        group.add(manage);

        manage.add_row(comboRow(settings, 'service-scope', [
            [Scope.USER, _('User')],
            [Scope.SYSTEM, _('System')],
        ], {
            title: _('Scope'),
            subtitle: _('System units ask for authentication'),
        }));

        const unitRow = new Adw.EntryRow({
            title: _('Unit Name'),
            text: settings.get_string('service-unit'),
            show_apply_button: true,
        });
        unitRow.connect('apply', () => {
            settings.set_string('service-unit', unitRow.text.trim());
        });
        const unitId = settings.connect('changed::service-unit', () => {
            if (unitRow.text !== settings.get_string('service-unit'))
                unitRow.text = settings.get_string('service-unit');
        });
        unitRow.connect('destroy', () => settings.disconnect(unitId));
        manage.add_row(unitRow);

        const statusRow = new Adw.ActionRow({title: _('Status')});
        const detect = new Gtk.Button({
            label: _('Detect'),
            tooltip_text: _('Look for a llama-swap unit'),
            valign: Gtk.Align.CENTER,
        });
        statusRow.add_suffix(detect);
        manage.add_row(statusRow);

        const describe = () => {
            if (!service.configured)
                return _('No unit set');
            if (service.error)
                return service.error;
            if (service.loadState === 'not-found')
                return _('Unit not found in this scope');
            if (service.loadState === 'unknown')
                return _('Checking…');
            // Translators: systemd states, e.g. "active (running)"
            return _('%s (%s)').format(service.activeState, service.subState);
        };
        const serviceId = service.connect('changed', () => (statusRow.subtitle = describe()));
        statusRow.connect('destroy', () => service.disconnect(serviceId));

        const watch = () => {
            service.configure(
                settings.get_string('service-scope'),
                settings.get_string('service-unit')).catch(() => {});
        };
        const watchIds = ['service-scope', 'service-unit'].map(
            key => settings.connect(`changed::${key}`, watch));
        statusRow.connect('destroy', () => watchIds.forEach(id => settings.disconnect(id)));
        statusRow.subtitle = describe();
        watch();

        detect.connect('clicked', async () => {
            detect.sensitive = false;
            let units = [];
            try {
                units = await detectUnits();
            } catch (e) {
                console.warn(`llama-swap: unit detection failed: ${e.message}`);
            }
            detect.sensitive = true;

            if (units.length === 0) {
                this._toast(context, _('No llama-swap unit found'));
                return;
            }
            if (units.length === 1) {
                this._adoptUnit(context, units[0]);
                return;
            }
            this._chooseUnit(context, units);
        });

        page.add(this._configGroup(context));
        return page;
    }

    _adoptUnit(context, found) {
        const {settings} = context;
        settings.set_string('service-scope', found.scope);
        settings.set_string('service-unit', found.unit);

        // Offer what the unit's command line tells us instead of silently
        // overwriting the user's choices.
        const changes = [];
        if (found.serverUrl && found.serverUrl !== settings.get_string('server-url'))
            changes.push(() => settings.set_string('server-url', found.serverUrl));
        if (found.configPath && found.configPath !== settings.get_string('config-path'))
            changes.push(() => settings.set_string('config-path', found.configPath));

        // Translators: %s is a systemd unit name
        const toast = new Adw.Toast({title: _('Using %s').format(found.unit)});
        if (changes.length > 0) {
            toast.title = _('Using %s. Also use its address and config file?').format(found.unit);
            toast.button_label = _('Apply');
            toast.timeout = 10;
            toast.connect('button-clicked', () => changes.forEach(apply => apply()));
        }
        context.window.add_toast(toast);
    }

    _chooseUnit(context, units) {
        const dialog = new Adw.AlertDialog({
            heading: _('Several Units Found'),
            body: _('Choose the unit that runs llama-swap.'),
        });
        units.forEach((unit, index) => {
            const scope = unit.scope === Scope.SYSTEM ? _('system') : _('user');
            dialog.add_response(String(index), `${unit.unit} (${scope})`);
        });
        dialog.add_response('cancel', _('Cancel'));
        dialog.set_close_response('cancel');
        dialog.connect('response', (_dialog, response) => {
            const unit = units[Number(response)];
            if (unit)
                this._adoptUnit(context, unit);
        });
        dialog.present(context.window);
    }

    _configGroup(context) {
        const {settings, window} = context;
        const group = new Adw.PreferencesGroup({
            title: _('Configuration File'),
            description: _('Opened by “Edit Configuration” in the menu.'),
        });

        const pathRow = new Adw.ActionRow({
            title: _('File'),
            subtitle_selectable: true,
        });
        const reset = flatButton('edit-undo-symbolic', _('Use the default location'));
        reset.connect('clicked', () => settings.reset('config-path'));
        const syncPath = () => {
            const custom = settings.get_string('config-path');
            pathRow.subtitle = custom || Util.defaultConfigPath();
            reset.visible = custom !== '';
        };
        const choose = flatButton('document-open-symbolic', _('Choose a file'));
        choose.connect('clicked', () => {
            const dialog = new Gtk.FileDialog({title: _('llama-swap Configuration')});
            const current = Gio.File.new_for_path(Util.configPath(settings));
            if (current.query_exists(null))
                dialog.initial_file = current;
            dialog.open(window, null, (_dialog, result) => {
                try {
                    const path = dialog.open_finish(result)?.get_path();
                    if (path)
                        settings.set_string('config-path', path);
                } catch {
                    // dismissed
                }
            });
        });
        pathRow.add_suffix(reset);
        pathRow.add_suffix(choose);
        const pathId = settings.connect('changed::config-path', syncPath);
        pathRow.connect('destroy', () => settings.disconnect(pathId));
        syncPath();
        group.add(pathRow);

        const editor = comboRow(settings, 'editor-mode', [
            ['default', _('Default Application')],
            ['custom', _('Custom Command')],
        ], {title: _('Open With')});
        group.add(editor);

        const commandRow = new Adw.EntryRow({
            title: _('Command (%f is the file)'),
            text: settings.get_string('editor-command'),
            show_apply_button: true,
        });
        commandRow.connect('changed', () => commandRow.remove_css_class('error'));
        commandRow.connect('apply', () => {
            try {
                Util.buildEditorArgv(commandRow.text, '/dev/null');
            } catch {
                commandRow.add_css_class('error');
                this._toast(context, _('That command cannot be parsed'));
                return;
            }
            settings.set_string('editor-command', commandRow.text.trim());
        });
        const syncEditor = () => {
            commandRow.visible = settings.get_string('editor-mode') === 'custom';
        };
        const editorId = settings.connect('changed::editor-mode', syncEditor);
        commandRow.connect('destroy', () => settings.disconnect(editorId));
        syncEditor();
        group.add(commandRow);

        return group;
    }
}
