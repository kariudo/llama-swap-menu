// SPDX-License-Identifier: GPL-3.0-or-later
//
// The top bar button and its menu.

import Clutter from 'gi://Clutter';
import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Animation from 'resource:///org/gnome/shell/ui/animation.js';
import * as BarLevel from 'resource:///org/gnome/shell/ui/barLevel.js';
import * as PanelMenu from 'resource:///org/gnome/shell/ui/panelMenu.js';
import * as PopupMenu from 'resource:///org/gnome/shell/ui/popupMenu.js';
import * as QuickSettings from 'resource:///org/gnome/shell/ui/quickSettings.js';
import {gettext as _, ngettext} from 'resource:///org/gnome/shell/extensions/extension.js';

import {ConnectionState} from './monitor.js';
import * as Util from './util.js';

const ROW_ICON_SIZE = 16;
const BADGE_ICON_SIZE = 14;
const FILTER_THRESHOLD = 5;
const PULSE_DURATION_MS = 900;
const PULSE_MIN_OPACITY = 90;
// Where the panel dot's centre sits, as a fraction of the icon's size: the
// corner the llama leaves free.
const DOT_CENTRE = 13.2 / 16;

// Every colour a state dot can take, as style classes.
const DOT_STATES = ['ok', 'busy', 'error', 'stopped', 'idle', 'loading', 'prompt', 'working'];

/**
 * @param {St.Widget} dot - a dot, or anything else styled by state
 * @param {string|null} state - one of DOT_STATES; null for none of them
 */
function setDotState(dot, state) {
    for (const name of DOT_STATES) {
        if (name !== state)
            dot.remove_style_class_name(name);
    }
    if (state)
        dot.add_style_class_name(state);
}

/**
 * Fade a dot in and out, or stop doing so.
 *
 * @param {Clutter.Actor} dot - the dot
 * @param {boolean} pulsing - whether it should pulse; it only does while
 *   it is on screen, as the shell ends animations on hidden actors at once
 */
function syncDotPulse(dot, pulsing) {
    const running = dot.get_transition('opacity') !== null;
    if (pulsing && dot.mapped) {
        if (running)
            return;
        dot.opacity = 255;
        dot.ease({
            opacity: PULSE_MIN_OPACITY,
            duration: PULSE_DURATION_MS,
            mode: Clutter.AnimationMode.EASE_IN_OUT_SINE,
            repeatCount: -1,
            autoReverse: true,
        });
    } else if (running || dot.opacity !== 255) {
        dot.remove_all_transitions();
        dot.opacity = 255;
    }
}

function iconButton(iconName, accessibleName) {
    return new St.Button({
        style_class: 'icon-button flat llama-swap-row-button',
        child: new St.Icon({icon_name: iconName, icon_size: ROW_ICON_SIZE}),
        accessible_name: accessibleName,
        can_focus: true,
        y_align: Clutter.ActorAlign.CENTER,
    });
}

// Badges for what a model can do. There are no tooltips in shell menus, so
// each one also carries its meaning for screen readers.
const TRAIT_BADGES = {
    tools: ['applications-engineering-symbolic', () => _('Tool calling')],
    vision: ['view-reveal-symbolic', () => _('Vision')],
    image: ['image-x-generic-symbolic', () => _('Image generation')],
    speech: ['audio-speakers-symbolic', () => _('Speech')],
    transcription: ['audio-input-microphone-symbolic', () => _('Transcription')],
    embeddings: ['view-grid-symbolic', () => _('Embeddings')],
    reranker: ['view-sort-descending-symbolic', () => _('Reranker')],
};

function formatUptime(since) {
    const elapsed = Date.now() - since;
    return Util.coarseDuration(elapsed).unit === 'seconds'
        ? _('just now')
        : formatElapsed(elapsed);
}

function modelStateText(model) {
    switch (model.state) {
    case 'ready':
        // Translators: %s is a duration such as "14 min"
        return model.readySince
            ? _('Ready · up %s').format(formatUptime(model.readySince))
            : _('Ready');
    case 'starting':
        return _('Loading…');
    case 'stopping':
        return _('Unloading…');
    default:
        return model.state;
    }
}

function formatElapsed(ms) {
    const {value, unit} = Util.coarseDuration(ms);
    switch (unit) {
    case 'seconds':
        return ngettext('%d s', '%d s', value).format(value);
    case 'minutes':
        return ngettext('%d min', '%d min', value).format(value);
    case 'hours':
        return ngettext('%d hour', '%d hours', value).format(value);
    default:
        return ngettext('%d day', '%d days', value).format(value);
    }
}

/**
 * @param {object[]} requests - requests in flight for one model, oldest first
 * @returns {string} empty when there are none
 */
function requestsText(requests) {
    const count = requests.length;
    if (count === 0)
        return '';
    // Until the model starts answering, a request is queued behind others
    // or waiting for the model to load.
    const text = requests.some(request => request.responding)
        ? ngettext('%d active request', '%d active requests', count).format(count)
        : ngettext('%d waiting request', '%d waiting requests', count).format(count);
    const elapsed = formatElapsed(Date.now() - requests[0].startedAt);
    // Translators: %s is how long the oldest request has run, such as "12 s"
    return `${text} · ${count > 1 ? _('oldest %s').format(elapsed) : elapsed}`;
}

/**
 * @param {number} rate - tokens per second
 * @returns {string}
 */
function formatRate(rate) {
    const digits = rate >= 100 ? 0 : 1;
    // Translators: %s is a number of tokens per second, such as "12.7"
    return _('%s tok/s').format(rate.toLocaleString(undefined, {
        minimumFractionDigits: digits,
        maximumFractionDigits: digits,
    }));
}

function serviceStateText(service) {
    if (service.error)
        return _('Unavailable');
    if (service.loadState === 'not-found')
        return _('Unit not found');

    switch (service.activeState) {
    case 'active':
    case 'reloading':
        return _('Active');
    case 'activating':
        return _('Starting…');
    case 'deactivating':
        return _('Stopping…');
    case 'failed':
        return _('Failed');
    case 'inactive':
        return _('Stopped');
    default:
        return _('Unknown');
    }
}

const SectionTitle = GObject.registerClass(
class LlamaSwapSectionTitle extends PopupMenu.PopupBaseMenuItem {
    _init(text) {
        super._init({
            reactive: false,
            can_focus: false,
            style_class: 'llama-swap-section-title',
        });

        this.label = new St.Label({
            text,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label);
        this.label_actor = this.label;

        this.detail = new St.Label({y_align: Clutter.ActorAlign.CENTER});
        this.add_child(this.detail);
    }
});

const HeaderItem = GObject.registerClass(
class LlamaSwapHeaderItem extends PopupMenu.PopupBaseMenuItem {
    _init(gicon, onSettings) {
        // Not reactive:false, which the theme renders dimmed.
        super._init({
            activate: false,
            hover: false,
            can_focus: false,
            style_class: 'llama-swap-header',
        });
        // Not clickable as a whole, so it must not light up under the pointer.
        this.track_hover = false;

        this.add_child(new St.Icon({
            gicon,
            style_class: 'llama-swap-header-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(text);

        text.add_child(new St.Label({
            text: 'llama-swap',
            style_class: 'llama-swap-header-title',
        }));

        const status = new St.BoxLayout({style_class: 'llama-swap-status'});
        text.add_child(status);
        this._dot = new St.Widget({
            style_class: 'llama-swap-dot',
            y_align: Clutter.ActorAlign.CENTER,
        });
        status.add_child(this._dot);
        this._status = new St.Label({
            style_class: 'llama-swap-subtitle',
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        status.add_child(this._status);

        const settings = iconButton('cog-wheel-symbolic', _('Settings'));
        settings.connect('clicked', onSettings);
        this.add_child(settings);
    }

    setStatus(level, text) {
        setDotState(this._dot, level);
        this._status.text = text;
    }
});

const RunningRow = GObject.registerClass(
class LlamaSwapRunningRow extends PopupMenu.PopupBaseMenuItem {
    _init(model, onUnload) {
        super._init({
            activate: false,
            hover: false,
            can_focus: false,
            style_class: 'llama-swap-row',
        });
        this.track_hover = false;

        this._dot = null;
        this._pulsing = false;
        if (model.state === 'ready') {
            this._dot = new St.Widget({
                style_class: 'llama-swap-dot idle',
                x_align: Clutter.ActorAlign.CENTER,
                y_align: Clutter.ActorAlign.CENTER,
            });
            // Same footprint as the spinner, so names line up.
            this.add_child(new St.Bin({
                style_class: 'llama-swap-row-state',
                y_align: Clutter.ActorAlign.CENTER,
                child: this._dot,
            }));
            // The shell skips animations on actors that are not on screen,
            // jumping straight to the end; start the pulse once it shows.
            this._dot.connect('notify::mapped', () => this._syncPulse());
        } else {
            const spinner = new Animation.Spinner(ROW_ICON_SIZE);
            spinner.y_align = Clutter.ActorAlign.CENTER;
            this.add_child(spinner);
            spinner.play();
        }

        const text = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(text);

        this.label = new St.Label({
            text: model.label ?? model.id,
            style_class: 'llama-swap-row-title',
        });
        text.add_child(this.label);
        // One line either way, so the row keeps its height as requests come
        // and go and nothing moves under the pointer.
        this._state = model.state;
        this._stateText = modelStateText(model);
        const subtitleBox = new St.BoxLayout({style_class: 'llama-swap-subtitle-box'});
        text.add_child(subtitleBox);
        this._subtitle = new St.Label({
            text: this._stateText,
            style_class: 'llama-swap-subtitle',
            y_align: Clutter.ActorAlign.CENTER,
        });
        subtitleBox.add_child(this._subtitle);
        // While the prompt is read: how far along, and how long to go.
        this._progress = new BarLevel.BarLevel({
            style_class: 'llama-swap-progress',
            accessible_name: _('Prompt progress'),
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        subtitleBox.add_child(this._progress);
        this._eta = new St.Label({
            style_class: 'llama-swap-subtitle',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        subtitleBox.add_child(this._eta);
        this.label_actor = this.label;

        const loading = model.state === 'starting';
        const button = loading
            // Translators: %s is a model name
            ? iconButton('process-stop-symbolic', _('Cancel loading %s').format(model.label ?? model.id))
            // Translators: %s is a model name
            : iconButton('media-eject-symbolic', _('Unload %s').format(model.label ?? model.id));
        button.reactive = model.state !== 'stopping';
        button.connect('clicked', () => onUnload(model.id));
        this.add_child(button);
    }

    /**
     * @param {object} activity - what the model is doing
     * @param {object[]} activity.requests - requests in flight, oldest first
     * @param {object|null} activity.live - live progress, see
     *   Monitor.liveFor()
     * @param {object|null} activity.rate - rates of the last finished
     *   request, see Monitor.rateFor()
     * @param {boolean} activity.showTimeLeft - whether to guess the time
     *   left to read a prompt
     * @param {boolean} activity.pulse - whether the dot may pulse
     */
    setActivity({requests, live, rate, showTimeLeft, pulse}) {
        const busy = requests.length > 0;
        if (this._dot) {
            setDotState(this._dot,
                Util.modelActivity(this._state, requests.length, live));
        }
        this._setPulsing(busy && pulse);

        const reading = busy && live?.phase === 'prompt';
        const estimate = reading ? Util.promptProgress(live, Date.now()) : null;
        this._progress.visible = estimate !== null;
        if (estimate)
            this._progress.value = estimate.progress;

        // The bar holds up well; the time left is often off, so only on request.
        const left = showTimeLeft ? estimate?.left ?? 0 : 0;
        this._eta.visible = left >= 1000;
        if (left >= 1000)
            // Translators: %s is a duration such as "40 s"
            this._eta.text = _('~%s').format(formatElapsed(left));

        this._subtitle.text = this._subtitleText(requests, live, rate, reading);
    }

    _subtitleText(requests, live, rate, reading) {
        if (requests.length === 0) {
            return this._state === 'ready' && rate?.genRate > 0
                ? `${this._stateText} · ${formatRate(rate.genRate)}`
                : this._stateText;
        }

        let text;
        if (reading) {
            // The bar and the estimate beside it tell the rest.
            text = requests.length > 1
                // Translators: %d is a number of requests in flight
                ? ngettext('Reading prompt · %d request', 'Reading prompt · %d requests',
                    requests.length).format(requests.length)
                : _('Reading prompt');
        } else {
            text = requestsText(requests);
            if (live?.phase === 'generating' && live.rate > 0)
                text += ` · ${formatRate(live.rate)}`;
        }
        // While it works, what it is doing matters more than its uptime;
        // loading or unloading is worth knowing about before anything else.
        return this._state === 'ready' ? text : `${this._stateText} · ${text}`;
    }

    /**
     * Pulse the dot while the model works, on top of its colour.
     *
     * @param {boolean} pulsing - whether to pulse
     */
    _setPulsing(pulsing) {
        // Without animations, the colour says it alone.
        pulsing &&= St.Settings.get().enable_animations;
        if (!this._dot || pulsing === this._pulsing)
            return;
        this._pulsing = pulsing;
        this._syncPulse();
    }

    _syncPulse() {
        syncDotPulse(this._dot, this._pulsing);
    }
});

const ModelRow = GObject.registerClass(
class LlamaSwapModelRow extends PopupMenu.PopupBaseMenuItem {
    _init(model, {pinned, onLoad, onTogglePin}) {
        super._init({style_class: 'llama-swap-row'});

        this._onLoad = () => onLoad(model.id);

        this._pinButton = iconButton(
            pinned ? 'starred-symbolic' : 'non-starred-symbolic',
            // Translators: %s is a model name
            (pinned ? _('Unpin %s') : _('Pin %s')).format(model.label ?? model.id));
        if (!pinned)
            this._pinButton.add_style_class_name('llama-swap-unpinned');
        this._pinButton.connect('clicked', () => onTogglePin(model.id));
        this.add_child(this._pinButton);

        this.label = new St.Label({
            text: model.label ?? model.id,
            x_expand: true,
            y_align: Clutter.ActorAlign.CENTER,
        });
        this.add_child(this.label);
        this.label_actor = this.label;

        const badges = new St.BoxLayout({
            style_class: 'llama-swap-badges',
            y_align: Clutter.ActorAlign.CENTER,
        });
        for (const trait of model.traits ?? []) {
            const [iconName, describe] = TRAIT_BADGES[trait] ?? [];
            if (!iconName)
                continue;
            badges.add_child(new St.Icon({
                icon_name: iconName,
                icon_size: BADGE_ICON_SIZE,
                accessible_name: describe(),
            }));
        }
        const context = Util.formatContextLength(model.contextLength);
        if (context) {
            badges.add_child(new St.Label({
                text: context,
                // Translators: %s is a context window size such as "8K"
                accessible_name: _('%s context').format(context),
                y_align: Clutter.ActorAlign.CENTER,
            }));
        }
        if (badges.get_n_children() > 0)
            this.add_child(badges);
        else
            badges.destroy();

        this.add_child(new St.Icon({
            icon_name: 'media-playback-start-symbolic',
            style_class: 'popup-menu-icon',
            y_align: Clutter.ActorAlign.CENTER,
        }));
    }

    activate(_event) {
        // A click on the pin button must not also load the model.
        if (this._pinButton.hover)
            return;
        // Deliberately not chaining up: emitting "activate" would close the
        // menu, and staying open lets the model be seen moving to Running.
        this._onLoad();
    }
});

/**
 * The service as a Quick Settings style pill: the main part starts or stops
 * the unit and shows its state, the trailing button restarts it.
 */
const ServicePill = GObject.registerClass(
class LlamaSwapServicePill extends St.BoxLayout {
    _init(actions) {
        // Borrow the shell's split-toggle styling.
        super._init({style_class: 'quick-toggle-has-menu', x_expand: true});

        this._active = false;
        this._toggle = new QuickSettings.QuickToggle({
            iconName: 'system-run-symbolic',
            x_expand: true,
        });
        this._toggle.connect('clicked', () => {
            if (this._active)
                actions.stopService();
            else
                actions.startService();
        });
        this.add_child(this._toggle);

        this._separator = new St.Widget({style_class: 'quick-toggle-separator'});
        this.add_child(this._separator);

        this._restart = new St.Button({
            style_class: 'quick-toggle-menu-button icon-button',
            child: new St.Icon({icon_name: 'view-refresh-symbolic'}),
            accessible_name: _('Restart service'),
            can_focus: true,
            y_expand: true,
            // Only shown while the unit is active, and lit to match.
            checked: true,
        });
        this._restart.connect('clicked', () => actions.restartService());
        this.add_child(this._restart);
    }

    _showRestart(show) {
        this._separator.visible = show;
        this._restart.visible = show;
        // The theme squares off the main part's trailing edge to meet the
        // restart button; round it again when that button is hidden.
        if (show)
            this._toggle.remove_style_class_name('llama-swap-pill-alone');
        else
            this._toggle.add_style_class_name('llama-swap-pill-alone');
    }

    update(service) {
        const usable = service.available && !service.isBusy;
        this._active = service.isActive;

        this._toggle.title = service.unit.replace(/\.service$/u, '');
        this._toggle.subtitle = serviceStateText(service);
        this._toggle.checked = service.isActive;
        this._toggle.reactive = usable;
        this._toggle.accessible_name = service.isActive
            // Translators: %s is a systemd unit name
            ? _('Stop %s').format(service.unit)
            // Translators: %s is a systemd unit name
            : _('Start %s').format(service.unit);

        this._showRestart(service.isActive);
        this._restart.reactive = usable;
    }
});

export const Indicator = GObject.registerClass(
class LlamaSwapIndicator extends PanelMenu.Button {
    /**
     * @param {object} params - collaborators
     * @param {string} params.path - extension directory
     * @param {Gio.Settings} params.settings - extension settings
     * @param {import('./monitor.js').Monitor} params.monitor - server state
     * @param {import('./service.js').ServiceController} params.service - unit state
     * @param {import('./configHints.js').ConfigHints} params.hints - guesses
     *   from the configuration file
     * @param {object} params.actions - callbacks implemented by the extension
     */
    _init({path, settings, monitor, service, hints, actions}) {
        super._init(0.5, _('llama-swap'));

        this._settings = settings;
        this._monitor = monitor;
        this._service = service;
        this._hints = hints;
        this._actions = actions;
        this._filter = '';
        this._pulsing = false;
        this._tinted = false;
        this._runningRows = new Map();
        this._activityTickId = 0;
        this._panelTickId = 0;
        this._slidingTransition = null;
        this._slidingId = 0;

        const loadIcon = (context, name) => Gio.icon_new_for_string(
            GLib.build_filenamev(
                [path, 'icons', 'hicolor', 'scalable', context, `${name}.svg`]));
        this._icons = {
            idle: loadIcon('status', 'llama-swap-symbolic'),
            // The same llama, moved aside to leave a corner for the dot.
            panel: loadIcon('status', 'llama-swap-panel-symbolic'),
            // "t/s" drawn into one square, narrower than the letters.
            rate: loadIcon('status', 'llama-swap-rate-symbolic'),
            catalog: loadIcon('actions', 'llama-swap-catalog-symbolic'),
            // Bundled because themes draw "web-browser-symbolic" differently,
            // often as a pointer or compass rather than a globe.
            globe: loadIcon('actions', 'llama-swap-globe-symbolic'),
        };

        const box = new St.BoxLayout({style_class: 'panel-status-indicators-box'});
        this.add_child(box);
        // The icon, and over its bottom right corner a dot whose colour
        // says what the server is doing.
        const iconBin = new St.Widget({layout_manager: new Clutter.BinLayout()});
        box.add_child(iconBin);
        this._icon = new St.Icon({
            gicon: this._icons.panel,
            style_class: 'system-status-icon llama-swap-panel-icon',
        });
        iconBin.add_child(this._icon);
        this._dot = new St.Widget({
            style_class: 'llama-swap-dot llama-swap-panel-dot stopped',
        });
        // Placed by hand: the theme pads the icon, and the dot belongs in
        // the corner of the drawing, not of the padding around it.
        iconBin.add_child(this._dot);
        this._icon.connect('notify::allocation', () => this._placeDot());
        this._dot.connect('notify::allocation', () => this._placeDot());
        // The shell skips animations on actors that are not on screen (a
        // fullscreen window, the overview, the lock screen), ending them at
        // once; pick the pulse up again when the dot is back.
        this._dot.connect('notify::mapped', () => this._syncPulse());
        this._icon.connect('notify::mapped', () => this._syncPulse());
        // Model name, token speed and a count of requests, each shown only
        // when wanted and when there is something to say.
        this._panelText = new St.BoxLayout({
            style_class: 'llama-swap-panel-text',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        box.add_child(this._panelText);
        this._label = new St.Label({
            style_class: 'llama-swap-panel-name',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._panelText.add_child(this._label);
        // The speed and its unit sit closer together than the rest.
        this._speedBox = new St.BoxLayout({
            style_class: 'llama-swap-panel-rate',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._panelText.add_child(this._speedBox);
        this._speed = new St.Label({
            style_class: 'llama-swap-panel-speed',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._speedBox.add_child(this._speed);
        this._rateIcon = new St.Icon({
            gicon: this._icons.rate,
            style_class: 'llama-swap-panel-rate-icon',
            y_align: Clutter.ActorAlign.CENTER,
        });
        this._speedBox.add_child(this._rateIcon);
        this._badge = new St.Label({
            style_class: 'llama-swap-panel-badge',
            y_align: Clutter.ActorAlign.CENTER,
            visible: false,
        });
        this._panelText.add_child(this._badge);

        this._buildMenu();

        this._monitorId = monitor.connect('changed', () => this._sync());
        this._activityId = monitor.connect('activity-changed',
            () => this._syncActivity());
        this._serviceId = service.connect('changed', () => this._sync());
        this._hintsId = hints.connect('changed', () => this._sync());
        settings.connectObject('changed', () => this._sync(), this);
        this.menu.connect('open-state-changed', (_menu, open) => {
            // Live progress is only fetched while someone is looking.
            this._monitor.setLiveWatch(open);
            if (open) {
                // Uptimes are only refreshed while someone is looking.
                this._sync();
            } else {
                this._stopActivityTick();
                if (this._filter)
                    this._filterEntry.text = '';
            }
        });

        this._sync();
    }

    _buildMenu() {
        this.menu.box.add_style_class_name('llama-swap-menu');

        this._header = new HeaderItem(
            this._icons.idle, () => this._runAction('openPreferences'));
        this.menu.addMenuItem(this._header);

        this._message = new PopupMenu.PopupMenuItem('', {
            reactive: false,
            can_focus: false,
            style_class: 'llama-swap-message',
        });
        this._message.label.clutter_text.line_wrap = true;
        this._message.label.x_expand = true;
        this.menu.addMenuItem(this._message);

        this._apiKeyItem = new PopupMenu.PopupImageMenuItem(
            _('Enter API Key…'), 'dialog-password-symbolic');
        this._apiKeyItem.connect('activate', () => this._runAction(
            this._actions.isKeyringLocked() ? 'unlockKeyring' : 'enterApiKey'));
        this.menu.addMenuItem(this._apiKeyItem);

        this._runningSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._runningSeparator);
        this._runningTitle = new SectionTitle(_('Running'));
        this.menu.addMenuItem(this._runningTitle);
        this._runningSection = new PopupMenu.PopupMenuSection();
        this.menu.addMenuItem(this._runningSection);

        // Models that are not loaded live in a submenu, collapsed until
        // someone wants to load one.
        this._modelsSeparator = new PopupMenu.PopupSeparatorMenuItem();
        this.menu.addMenuItem(this._modelsSeparator);
        this._modelsItem = new PopupMenu.PopupSubMenuMenuItem(_('Load a Model'), true);
        this._modelsItem.icon.gicon = this._icons.catalog;
        this.menu.addMenuItem(this._modelsItem);

        const submenu = this._modelsItem.menu;

        this._filterItem = new PopupMenu.PopupBaseMenuItem({
            reactive: false,
            can_focus: false,
            style_class: 'llama-swap-filter-item',
        });
        this._filterEntry = new St.Entry({
            hint_text: _('Filter models'),
            style_class: 'llama-swap-filter',
            can_focus: true,
            track_hover: true,
            x_expand: true,
        });
        this._filterEntry.set_primary_icon(new St.Icon({
            icon_name: 'edit-find-symbolic',
            icon_size: ROW_ICON_SIZE,
        }));
        this._filterEntry.clutter_text.connect('text-changed', () => {
            this._filter = this._filterEntry.text;
            this._rebuildModels();
        });
        this._filterItem.add_child(this._filterEntry);
        submenu.addMenuItem(this._filterItem);

        // The rows scroll in a view of our own, below the filter, once they
        // pass the configured height. (The submenu itself only scrolls when
        // the whole menu outgrows the screen.)
        this._modelsSection = new PopupMenu.PopupMenuSection();
        this._modelsScroll = new St.ScrollView({
            hscrollbar_policy: St.PolicyType.NEVER,
            vscrollbar_policy: St.PolicyType.NEVER,
            child: this._modelsSection.actor,
        });
        const scrollSection = new PopupMenu.PopupMenuSection();
        scrollSection.actor.add_child(this._modelsScroll);
        submenu.addMenuItem(scrollSection);
        // Sizes are only known once the rows are on screen.
        this._modelsScroll.connect('notify::mapped', () => this._syncModelsScroll());

        this.menu.addMenuItem(new PopupMenu.PopupSeparatorMenuItem());

        // Actions in the style of Quick Settings: a pill for unloading, round
        // buttons for the two shortcuts, and a full-width pill for the unit.
        this._unloadAllPill = new QuickSettings.QuickToggle({
            title: _('Unload All'),
            iconName: 'media-eject-symbolic',
            x_expand: true,
        });
        this._unloadAllPill.connect('clicked', () => this._runAction('unloadAll'));

        const roundButton = (icon, accessibleName, action) => {
            const button = new St.Button({
                style_class: 'icon-button llama-swap-round-button',
                child: new St.Icon(icon),
                accessible_name: accessibleName,
                can_focus: true,
                y_align: Clutter.ActorAlign.CENTER,
            });
            button.connect('clicked', () => this._runAction(action));
            return button;
        };
        this._webUiButton = roundButton(
            {gicon: this._icons.globe}, _('Open Web UI'), 'openWebUi');
        this._editButton = roundButton(
            {icon_name: 'document-edit-symbolic'}, _('Edit Configuration'), 'editConfig');

        this._servicePill = new ServicePill({
            startService: () => this._runAction('startService'),
            stopService: () => this._runAction('stopService'),
            restartService: () => this._runAction('restartService'),
        });

        const actionsRow = new St.BoxLayout({style_class: 'llama-swap-pills-row'});
        actionsRow.add_child(this._unloadAllPill);
        actionsRow.add_child(this._webUiButton);
        actionsRow.add_child(this._editButton);

        const pills = new St.BoxLayout({
            orientation: Clutter.Orientation.VERTICAL,
            style_class: 'llama-swap-pills',
            x_expand: true,
        });
        pills.add_child(actionsRow);
        pills.add_child(this._servicePill);

        // A bare section rather than a menu item, so nothing behind the
        // pills reacts to the pointer.
        const pillsSection = new PopupMenu.PopupMenuSection();
        pillsSection.actor.add_child(pills);
        this.menu.addMenuItem(pillsSection);
    }

    /** Re-read state that lives outside the monitor and settings. */
    refresh() {
        this._sync();
    }

    _runAction(name) {
        // Header and row buttons are not menu items, so the menu does not
        // close by itself; anything that opens a window or dialog should.
        const opensSomething = [
            'openPreferences', 'openWebUi', 'editConfig',
            'stopService', 'restartService',
        ].includes(name) ||
            (name === 'unloadAll' && this._settings.get_boolean('confirm-unload-all'));
        if (opensSomething)
            this.menu.close();
        this._actions[name]();
    }

    get _serviceManaged() {
        return this._settings.get_boolean('manage-service') &&
            this._service.configured;
    }

    get _serviceStopped() {
        return this._serviceManaged && this._service.available &&
            !this._service.isActive;
    }

    _sync() {
        this._syncHeader();

        const connected = this._monitor.connection === ConnectionState.CONNECTED;
        for (const item of [
            this._runningSeparator, this._runningTitle, this._runningSection.actor,
            this._modelsSeparator, this._modelsItem,
        ])
            item.visible = connected;

        this._message.visible = !connected;
        this._message.label.text = this._describeProblem();
        this._apiKeyItem.visible =
            this._monitor.connection === ConnectionState.UNAUTHORIZED;
        this._apiKeyItem.label.text = this._actions.isKeyringLocked()
            ? _('Unlock Keyring…')
            : _('Enter API Key…');
        // Lit while there is something to unload, greyed out otherwise.
        const loaded = connected ? this._runningModels().length : 0;
        this._unloadAllPill.reactive = loaded > 0;
        this._unloadAllPill.checked = loaded > 0;
        // null, not an empty string: an empty subtitle still takes up its
        // line and pushes the title off centre.
        this._unloadAllPill.subtitle = loaded > 0
            ? ngettext('%d loaded', '%d loaded', loaded).format(loaded)
            : null;

        this._webUiButton.visible = Boolean(
            Util.normalizeBaseUrl(this._settings.get_string('server-url')));

        const managed = this._serviceManaged;
        this._servicePill.visible = managed;
        if (managed)
            this._servicePill.update(this._service);

        this._modelsScroll.style =
            `max-height: ${this._settings.get_int('models-max-height')}px;`;

        // The rows are only seen while the menu is open, and opening it
        // syncs again; rebuilding them for a closed menu is wasted work.
        if (connected && this.menu.isOpen) {
            this._rebuildRunning();
            this._rebuildModels();
        }
        this._syncActivity();
    }

    _describeProblem() {
        switch (this._monitor.connection) {
        case ConnectionState.UNAUTHORIZED:
            return this._actions.isKeyringLocked()
                ? _('The API key is in a locked keyring.')
                : _('The server needs a valid API key.');
        case ConnectionState.UNREACHABLE:
            if (this._serviceStopped)
                return _('The llama-swap service is not running.');
            return this._monitor.error ?? _('The server cannot be reached.');
        case ConnectionState.CONNECTING:
            return _('Connecting to the server…');
        default:
            return _('No server address is configured. Set one in Settings.');
        }
    }

    _syncHeader() {
        const host = Util.serverHost(this._settings.get_string('server-url'));

        switch (this._monitor.connection) {
        case ConnectionState.CONNECTED: {
            const parts = [_('Connected'), host];
            if (this._monitor.version)
                parts.push(this._monitor.version);
            this._header.setStatus('ok', parts.join(' · '));
            break;
        }
        case ConnectionState.CONNECTING:
            this._header.setStatus('busy', `${_('Connecting…')} · ${host}`);
            break;
        case ConnectionState.UNAUTHORIZED:
            this._header.setStatus('error', this._actions.isKeyringLocked()
                ? `${_('Keyring locked')} · ${host}`
                : `${_('API key required')} · ${host}`);
            break;
        case ConnectionState.UNREACHABLE:
            this._header.setStatus('error', this._serviceStopped
                ? _('Service stopped')
                : `${_('Unreachable')} · ${host}`);
            break;
        default:
            this._header.setStatus('error', _('Not configured'));
        }
    }

    /** Models to show as running, including loads the server has not reported yet. */
    _runningModels() {
        const active = this._monitor.activeModels;
        const known = new Set(active.map(model => model.id));
        const pending = this._monitor.models
            .filter(model => !known.has(model.id) && this._monitor.isLoadPending(model.id))
            .map(model => ({...model, state: 'starting'}));
        return this._withLabels([...pending, ...active]);
    }

    /**
     * Attach the name to show for each model (its alias, if it has one).
     *
     * @param {object[]} models - models from the monitor
     * @returns {object[]} copies with a `label`
     */
    _withLabels(models) {
        const aliases = this._settings.get_value('model-aliases').deepUnpack();
        return models.map(model => ({
            ...model,
            label: Util.displayName(model.id, aliases),
        }));
    }

    _syncPanel() {
        const connection = this._monitor.connection;
        const connected = connection === ConnectionState.CONNECTED;
        const running = this._runningModels();
        const requests = new Map(running.map(model =>
            [model.id, this._monitor.requestsFor(model.id).length]));
        // Whatever is working comes first, so the name matches the speed.
        const ordered = [
            ...running.filter(model => requests.get(model.id) > 0),
            ...running.filter(model => !(requests.get(model.id) > 0)),
        ];
        const inFlight = [...requests.values()].reduce((sum, n) => sum + n, 0);

        let state = 'stopped';
        if (connection === ConnectionState.UNREACHABLE ||
            connection === ConnectionState.UNAUTHORIZED) {
            state = 'error';
        } else if (connected) {
            state = Util.panelActivity(running.map(model => Util.modelActivity(
                model.state, requests.get(model.id), this._monitor.liveFor(model.id))));
        }
        // The colour goes on the dot, or on the icon in place of one; an
        // icon without a loaded model is left as the theme draws it.
        this._tinted = this._settings.get_string('panel-status-style') === 'icon';
        this._dot.visible = !this._tinted;
        this._icon.gicon = this._tinted ? this._icons.idle : this._icons.panel;
        setDotState(this._dot, state);
        setDotState(this._icon, this._tinted && state !== 'stopped' ? state : null);
        this._setPulsing(['loading', 'prompt', 'working'].includes(state) &&
            this._settings.get_boolean('panel-pulse-busy'));

        const name = this._settings.get_boolean('show-label')
            ? Util.panelLabel(
                ordered.map(model => model.label),
                this._settings.get_int('label-max-length'))
            : '';
        this._label.text = name;
        this._label.visible = name !== '';

        if (this._settings.get_boolean('panel-compact'))
            this._panelText.add_style_class_name('llama-swap-panel-compact');
        else
            this._panelText.remove_style_class_name('llama-swap-panel-compact');

        // While the prompt is read there is no speed to show; how far along
        // it is says more.
        const reading = connected ? this._panelReading(ordered, requests) : null;
        const promptParts = [];
        if (reading && this._settings.get_boolean('panel-prompt-percent'))
            promptParts.push(`${Math.round(reading.progress * 100)}%`);
        if (reading?.left >= 1000 && this._settings.get_boolean('prompt-time-left'))
            // Translators: %s is a duration such as "40 s"
            promptParts.push(_('~%s').format(formatElapsed(reading.left)));

        if (promptParts.length > 0) {
            this._speed.text = promptParts.join(' · ');
            this._speed.accessible_name = null;
            this._speedBox.visible = true;
            this._rateIcon.visible = false;
        } else {
            const rate = connected ? this._panelRate(ordered, inFlight > 0) : 0;
            this._speedBox.visible = rate > 0;
            this._rateIcon.visible = rate > 0;
            if (rate > 0) {
                // The unit is drawn beside the number; screen readers get
                // it in words.
                this._speed.text = String(Math.round(rate));
                // Translators: tokens per second, read out for the top bar
                this._speed.accessible_name = _('%d t/s').format(Math.round(rate));
            }
        }

        // It moves on between samples.
        if (promptParts.length > 0)
            this._startPanelTick();
        else
            this._stopPanelTick();

        // One request is implied by the speed; more means they queue.
        const count = connected && this._settings.get_boolean('panel-requests')
            ? inFlight : 0;
        this._badge.visible = count >= 2;
        if (count >= 2) {
            this._badge.text = String(count);
            this._badge.accessible_name = ngettext(
                '%d request in flight', '%d requests in flight', count).format(count);
        }

        this._panelText.visible =
            this._label.visible || this._speedBox.visible || this._badge.visible;
    }

    /**
     * @param {object[]} ordered - running models, busy ones first
     * @param {Map<string, number>} requests - model id to requests in flight
     * @returns {object|null} see Util.promptProgress(), for the first model
     *   reading a prompt; the same rule as the menu rows use
     */
    _panelReading(ordered, requests) {
        if (!this._settings.get_boolean('panel-prompt-percent') &&
            !this._settings.get_boolean('prompt-time-left'))
            return null;
        const now = Date.now();
        for (const model of ordered) {
            if (!(requests.get(model.id) > 0))
                continue;
            const estimate = Util.promptProgress(this._monitor.liveFor(model.id), now);
            if (estimate)
                return estimate;
        }
        return null;
    }

    _startPanelTick() {
        if (this._panelTickId)
            return;
        this._panelTickId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 1, () => {
                this._panelTickId = 0;
                this._syncPanel();
                return GLib.SOURCE_REMOVE;
            });
    }

    _stopPanelTick() {
        if (this._panelTickId) {
            GLib.source_remove(this._panelTickId);
            this._panelTickId = 0;
        }
    }

    /**
     * @param {object[]} ordered - running models, busy ones first
     * @param {boolean} busy - whether any requests are in flight
     * @returns {number} tokens per second to show, 0 for none
     */
    _panelRate(ordered, busy) {
        const mode = this._settings.get_string('panel-speed');
        const last = ordered.length > 0
            ? this._monitor.rateFor(ordered[0].id)?.genRate ?? 0
            : 0;
        if (mode === 'last')
            return last;
        if (mode !== 'live' || !busy)
            return 0;

        let live = 0;
        for (const model of ordered) {
            const progress = this._monitor.liveFor(model.id);
            if (progress?.phase === 'generating' && progress.rate > 0)
                live += progress.rate;
        }
        // Before the first samples, while a prompt is read, or for servers
        // without live figures, the last request's speed stands in.
        return live > 0 ? live : last;
    }

    /** Centre the dot on its spot near the icon's bottom right corner. */
    _placeDot() {
        const icon = this._icon.get_allocation_box();
        // Relative to the icon itself, unlike the allocations.
        const content = this._icon.get_theme_node().get_content_box(icon);
        const centre = box => [(box.x1 + box.x2) / 2, (box.y1 + box.y2) / 2];
        const x = icon.x1 + content.x1 + DOT_CENTRE * content.get_width();
        const y = icon.y1 + content.y1 + DOT_CENTRE * content.get_height();
        // Shifting the dot by the difference works wherever the layout
        // happened to put it.
        const [dotX, dotY] = centre(this._dot.get_allocation_box());
        this._dot.translation_x = Math.round(x - dotX);
        this._dot.translation_y = Math.round(y - dotY);
    }

    _setPulsing(pulsing) {
        // A repeating transition needs animations; without them the
        // colour alone has to carry the state.
        this._pulsing = pulsing && St.Settings.get().enable_animations;
        this._syncPulse();
    }

    /** Make whatever carries the colour match `_pulsing`. */
    _syncPulse() {
        syncDotPulse(this._dot, this._pulsing && !this._tinted);
        syncDotPulse(this._icon, this._pulsing && this._tinted);
    }

    _rebuildRunning() {
        this._runningSection.removeAll();
        this._runningRows.clear();

        const running = this._runningModels();
        if (running.length === 0) {
            const empty = new PopupMenu.PopupMenuItem(_('No models loaded'), {
                reactive: false,
                can_focus: false,
                style_class: 'llama-swap-message',
            });
            this._runningSection.addMenuItem(empty);
            return;
        }

        for (const model of running) {
            const row = new RunningRow(model, id => this._monitor.unloadModel(id));
            this._runningRows.set(model.id, row);
            this._runningSection.addMenuItem(row);
        }
    }

    /**
     * Show what running models are doing. Updated in place, as progress
     * changes every second and rebuilding would pull the rows out from
     * under the pointer.
     */
    _syncActivity() {
        // The top bar is outside the menu and can always follow.
        this._syncPanel();

        // A relayout in the middle of the model list sliding open or shut
        // makes it stutter; catch up once it has finished.
        const sliding = this._modelsItem.menu.actor.get_transition('height');
        if (sliding) {
            if (!this._slidingId) {
                this._slidingTransition = sliding;
                this._slidingId = sliding.connect('stopped', () => {
                    this._slidingTransition = null;
                    this._slidingId = 0;
                    this._syncActivity();
                });
            }
            return;
        }

        const showTimeLeft = this._settings.get_boolean('prompt-time-left');
        const pulse = this._settings.get_boolean('panel-pulse-busy');
        let busy = false;
        for (const [id, row] of this._runningRows) {
            const requests = this._monitor.requestsFor(id);
            busy ||= requests.length > 0;
            row.setActivity({
                requests,
                live: this._monitor.liveFor(id),
                rate: this._monitor.rateFor(id),
                showTimeLeft,
                pulse,
            });
        }

        // Keep the elapsed times moving while someone is looking.
        if (busy && this.menu.isOpen)
            this._startActivityTick();
        else
            this._stopActivityTick();
    }

    _startActivityTick() {
        if (this._activityTickId)
            return;
        this._activityTickId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, 1, () => {
                this._activityTickId = 0;
                this._syncActivity();
                return GLib.SOURCE_REMOVE;
            });
    }

    _stopActivityTick() {
        if (this._activityTickId) {
            GLib.source_remove(this._activityTickId);
            this._activityTickId = 0;
        }
    }

    _rebuildModels() {
        this._fillModels();
        this._syncModelsScroll();
    }

    _fillModels() {
        this._modelsSection.removeAll();

        const hidden = new Set(this._settings.get_strv('hidden-models'));
        const pinned = this._settings.get_strv('pinned-models');
        const showUnlisted = this._settings.get_boolean('show-unlisted');

        const listed = this._withLabels(this._monitor.models).filter(model =>
            !hidden.has(model.id) && (showUnlisted || !model.unlisted));
        // Anything loaded or on its way is already in the Running section.
        const loadable = listed.filter(model =>
            model.state === 'stopped' && !this._monitor.isLoadPending(model.id));
        const visible = Util.sortModels(
            loadable.filter(model => Util.matchesFilter(model, this._filter)),
            {order: this._settings.get_string('sort-order'), pinned});

        this._filterItem.visible =
            this._settings.get_boolean('show-filter') &&
            (loadable.length > FILTER_THRESHOLD || this._filter !== '');

        if (visible.length === 0) {
            let text = _('No matching models');
            if (listed.length === 0)
                text = _('No models configured');
            else if (loadable.length === 0)
                text = _('All models are loaded');
            this._modelsSection.addMenuItem(new PopupMenu.PopupMenuItem(text, {
                reactive: false,
                can_focus: false,
                style_class: 'llama-swap-message',
            }));
            return;
        }

        const pinnedSet = new Set(pinned);
        const manual = this._settings.get_value('model-traits').deepUnpack();
        for (const model of visible) {
            const details = Util.resolveDetails(model, {
                manual: manual[model.id] ?? null,
                hint: this._hints.get(model.id),
            });
            this._modelsSection.addMenuItem(new ModelRow({...model, ...details}, {
                pinned: pinnedSet.has(model.id),
                onLoad: id => this._monitor.loadModel(id),
                onTogglePin: id => this._togglePin(id),
            }));
        }
    }

    /**
     * Show the scrollbar only when the rows do not fit. A scroll view set to
     * "automatic" keeps room for its scrollbar even when there is nothing
     * to scroll, which would leave a gap beside a short list.
     */
    _syncModelsScroll() {
        if (!this._modelsScroll.mapped)
            return;
        const {scaleFactor} = St.ThemeContext.get_for_stage(global.stage);
        const limit = this._settings.get_int('models-max-height') * scaleFactor;
        const [, natural] = this._modelsSection.actor.get_preferred_height(-1);
        this._modelsScroll.vscrollbar_policy = natural > limit
            ? St.PolicyType.AUTOMATIC
            : St.PolicyType.NEVER;
    }

    _togglePin(id) {
        const pinned = this._settings.get_strv('pinned-models');
        const next = pinned.includes(id)
            ? pinned.filter(entry => entry !== id)
            : [...pinned, id];
        this._settings.set_strv('pinned-models', next);
    }

    destroy() {
        this._stopActivityTick();
        this._stopPanelTick();
        if (this._slidingId)
            this._slidingTransition.disconnect(this._slidingId);
        this._monitor.disconnect(this._monitorId);
        this._monitor.disconnect(this._activityId);
        this._monitor.setLiveWatch(false);
        this._service.disconnect(this._serviceId);
        this._hints.disconnect(this._hintsId);
        this._settings.disconnectObject(this);
        this._dot.remove_all_transitions();
        this._icon.remove_all_transitions();
        // The scrolled section is our own; the menu does not know it.
        this._modelsSection.destroy();
        super.destroy();
    }
});
