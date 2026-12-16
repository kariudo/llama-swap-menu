// SPDX-License-Identifier: GPL-3.0-or-later
//
// Keeps an up-to-date picture of a llama-swap server: connection state,
// version and models. Prefers the live event stream and falls back to
// polling. Independent of the shell so it can be exercised with plain gjs.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

import {ErrorKind} from './client.js';
import {Emitter, LiveTracker, PromptLog, backoffDelay, summarizeSlots} from './util.js';

export const ConnectionState = {
    DISABLED: 'disabled',
    CONNECTING: 'connecting',
    CONNECTED: 'connected',
    UNAUTHORIZED: 'unauthorized',
    UNREACHABLE: 'unreachable',
};

const UNAUTHORIZED_RETRY_SECONDS = 30;
const LOAD_FOLLOW_UP_SECONDS = 1;
const MAX_STREAM_DROPS = 3;
// llama-swap learns what a model can do when it first becomes ready; give
// it a moment before asking.
const DETAILS_REFRESH_SECONDS = 2;
const LIVE_SAMPLE_SECONDS = 1;
// How many recently finished requests to look through for one of them.
const ACTIVITY_LOOKUP_LIMIT = 20;

/**
 * Signals:
 *  - `changed`: connection state, version or models changed
 *  - `model-ready` (model): a model finished loading while we watched
 *  - `load-failed` (id, error): a load we requested failed
 *  - `action-failed` (error): an unload request failed
 *  - `details-changed`: something new was learned about a model
 *  - `activity-changed`: requests in flight, live progress or token rates
 *    changed (kept apart from `changed`, as it fires every second while
 *    a model works)
 */
export class Monitor extends Emitter {
    /**
     * @param {import('./client.js').LlamaSwapClient} client - configured client
     */
    constructor(client) {
        super();
        this._client = client;
        this._useEvents = true;
        this._pollInterval = 5;

        this._running = false;
        this._generation = 0;
        this._attempt = 0;
        this._timeoutId = 0;
        this._followUpId = 0;
        this._detailsId = 0;
        this._stream = null;
        this._eventsUnsupported = false;
        this._streamDrops = 0;
        this._hasSnapshot = false;
        this._pendingLoads = new Map();
        // What each model can do. Only the REST listing says; events do not.
        this._details = new Map();
        this._probed = new Set();
        // Requests in flight by id. Only the event stream reports them.
        this._requests = new Map();
        // Token rates of each model's last finished request.
        this._rates = new Map();
        this._ratesSeeded = new Set();
        this._activityUnsupported = false;
        // Live progress from llama-server, sampled while someone looks.
        this._watching = false;
        this._backgroundInterval = 0;
        this._liveInterval = 0;
        this._liveId = 0;
        this._sampling = false;
        this._live = new Map();
        this._trackers = new Map();
        this._noSlots = new Set();
        // Logs of models reading prompts, the only source of their progress.
        this._logs = new Map();
        this._noLogs = new Set();

        /**
         * Optional async hook, awaited before retrying after the server
         * refused our credentials. Lets the owner supply fresh ones.
         *
         * @type {Function|null}
         */
        this.refreshCredentials = null;

        this.connection = ConnectionState.DISABLED;
        this.version = null;
        this.error = null;
        this.models = [];
        this.liveUpdates = false;
        /** Whether the server reports requests in flight */
        this.requestsSupported = false;
    }

    /**
     * @param {object} options - update strategy
     * @param {boolean} options.useEvents - prefer the event stream
     * @param {number} options.pollInterval - seconds between polls
     */
    configure({useEvents, pollInterval}) {
        this._useEvents = useEvents;
        this._pollInterval = Math.max(1, pollInterval);
    }

    start() {
        this._running = true;
        this._eventsUnsupported = false;
        this._streamDrops = 0;
        this._attempt = 0;
        this._connect();
        this._updateSampling();
    }

    stop() {
        this._running = false;
        this._generation++;
        this._clearTimers();
        this._closeStream();
        for (const cancellable of this._pendingLoads.values())
            cancellable.cancel();
        this._pendingLoads.clear();
        this._client.cancelAll();
        this._hasSnapshot = false;
        this._updateSampling();
        this._rates.clear();
        this._ratesSeeded.clear();
        this._activityUnsupported = false;
        this._noSlots.clear();
        this._noLogs.clear();
        // Another server, or the same one restarted, may run something
        // else under the same id.
        this._probed.clear();
        this._set({
            connection: ConnectionState.DISABLED,
            models: [],
            error: null,
            liveUpdates: false,
        });
    }

    restart() {
        this.stop();
        this.start();
    }

    destroy() {
        this.stop();
        this.disconnectAll();
    }

    /** Models that are loaded or on their way, most recently ready first. */
    get activeModels() {
        return this.models
            .filter(model => model.state !== 'stopped')
            .sort((a, b) => (b.readySince ?? Infinity) - (a.readySince ?? Infinity));
    }

    /**
     * @param {string} id - model id
     * @returns {object[]} requests in flight for the model, oldest first
     */
    requestsFor(id) {
        return [...this._requests.values()]
            .filter(request => request.model === id)
            .sort((a, b) => a.startedAt - b.startedAt);
    }

    /**
     * @param {string} id - model id
     * @returns {object|null} `{genRate, promptRate}` in tokens/s from the
     *   model's last finished request
     */
    rateFor(id) {
        return this._rates.get(id) ?? null;
    }

    /**
     * @param {string} id - model id
     * @returns {object|null} live progress while the model works:
     *   `{phase: 'generating', rate}` with tokens/s or null while unknown,
     *   or `{phase: 'prompt', tasks, progress, finishAt}`, see
     *   promptProgress() in util.js; only while sampling and only for
     *   llama-server
     */
    liveFor(id) {
        return this._live.get(id) ?? null;
    }

    /**
     * Sample live progress every second while `watching` is true, i.e.
     * while someone has the menu open.
     *
     * @param {boolean} watching - whether to sample
     */
    setLiveWatch(watching) {
        this._watching = watching;
        this._updateSampling();
    }

    /**
     * Also sample while nobody has the menu open, for whatever is shown
     * at all times; only while requests are in flight.
     *
     * @param {number} seconds - between samples; 0 for never
     */
    setBackgroundSampling(seconds) {
        this._backgroundInterval = Math.max(0, seconds);
        this._updateSampling();
    }

    /** How often to sample right now; 0 for not at all. */
    get _wantedInterval() {
        if (!this._running)
            return 0;
        if (this._watching)
            return LIVE_SAMPLE_SECONDS;
        if (this._backgroundInterval > 0 && this._requests.size > 0)
            return this._backgroundInterval;
        return 0;
    }

    /** Start, stop or re-time sampling to match what is wanted. */
    _updateSampling() {
        const interval = this._wantedInterval;
        if (interval === this._liveInterval)
            return;
        if (this._liveId) {
            GLib.source_remove(this._liveId);
            this._liveId = 0;
        }
        this._liveInterval = interval;

        if (interval === 0) {
            this._trackers.clear();
            for (const id of [...this._logs.keys()])
                this._closeLog(id);
            if (this._live.size > 0) {
                this._live.clear();
                this.emit('activity-changed');
            }
            return;
        }
        this._liveId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, interval, () => {
                this._sampleLive();
                return GLib.SOURCE_CONTINUE;
            });
        this._sampleLive();
    }

    async _sampleLive() {
        // A busy llama-server can take a while to answer between batches;
        // never pile up requests behind it.
        if (this._sampling || this.connection !== ConnectionState.CONNECTED)
            return;
        this._sampling = true;
        const generation = this._generation;
        const before = JSON.stringify([...this._live]);

        try {
            const busy = new Set(this.activeModels
                .filter(model => model.state === 'ready' &&
                    !this._noSlots.has(model.id) &&
                    this.requestsFor(model.id).length > 0)
                .map(model => model.id));
            for (const id of [...this._trackers.keys()]) {
                if (!busy.has(id)) {
                    this._live.delete(id);
                    this._trackers.delete(id);
                    this._closeLog(id);
                }
            }

            for (const id of busy) {
                // Only a model that is still up: the request goes through
                // llama-swap and would start a stopped one again.
                const current = this.models.find(model => model.id === id);
                if (current?.state !== 'ready')
                    continue;

                let slots;
                try {
                    // eslint-disable-next-line no-await-in-loop
                    slots = await this._client.getSlots(id);
                } catch {
                    // Timed out behind a long batch, or the connection
                    // dropped; the stream reports real trouble.
                    continue;
                }
                if (generation !== this._generation || this._liveInterval === 0)
                    return;
                if (!slots) {
                    // Not llama-server, or started without --slots.
                    this._noSlots.add(id);
                    this._live.delete(id);
                    continue;
                }

                if (!this._trackers.has(id))
                    this._trackers.set(id, new LiveTracker());
                const summary = summarizeSlots(slots);
                const rate = this._trackers.get(id).update(summary, Date.now());
                if (!summary) {
                    this._live.delete(id);
                } else if (summary.phase === 'generating') {
                    this._live.set(id, {phase: 'generating', rate});
                } else {
                    this._openLog(id);
                    this._live.set(id, this._readingPrompt(id, summary.tasks));
                }
            }
        } finally {
            this._sampling = false;
        }

        if (generation === this._generation &&
            JSON.stringify([...this._live]) !== before)
            this.emit('activity-changed');
    }

    /**
     * @param {string} id - model id
     * @param {number[]} tasks - requests whose prompts it is reading
     * @returns {object} live progress, see liveFor()
     */
    _readingPrompt(id, tasks) {
        const {progress, finishAt} = this._logs.get(id)?.prompts.furthest(tasks) ??
            {progress: null, finishAt: null};
        return {phase: 'prompt', tasks, progress, finishAt};
    }

    /**
     * Follow a model's log while it works.
     *
     * @param {string} id - model id
     */
    _openLog(id) {
        if (this._logs.has(id) || this._noLogs.has(id))
            return;
        const log = {prompts: new PromptLog(), stream: null};
        this._logs.set(id, log);
        log.stream = this._client.openLogStream(id, {
            onLine: line => {
                if (this._logs.get(id) !== log || !log.prompts.feed(line, Date.now()))
                    return;
                // Show it at once rather than with the next sample.
                const live = this._live.get(id);
                if (live?.phase !== 'prompt')
                    return;
                const next = this._readingPrompt(id, live.tasks);
                if (next.progress === live.progress && next.finishAt === live.finishAt)
                    return;
                this._live.set(id, next);
                this.emit('activity-changed');
            },
            onClosed: error => {
                if (this._logs.get(id) !== log)
                    return;
                this._logs.delete(id);
                // Too old to offer a model's log, or not for this key. After
                // anything else the next sample opens it again.
                if (error?.kind === ErrorKind.HTTP || error?.kind === ErrorKind.UNAUTHORIZED)
                    this._noLogs.add(id);
            },
        });
    }

    _closeLog(id) {
        const log = this._logs.get(id);
        this._logs.delete(id);
        log?.stream.close();
    }

    /**
     * Learn the last token rates of running models that we know nothing
     * about yet, e.g. right after connecting.
     *
     * @param {number} generation - connection generation to stay within
     */
    async _seedRates(generation) {
        if (!this.liveUpdates || this._activityUnsupported)
            return;
        const unknown = this.activeModels
            .filter(model => model.state === 'ready' && !this._ratesSeeded.has(model.id));

        for (const {id} of unknown) {
            // Marked before asking, so overlapping calls ask only once.
            this._ratesSeeded.add(id);
            let records;
            try {
                // eslint-disable-next-line no-await-in-loop
                records = await this._client.getRecentActivity({model: id});
            } catch {
                // Try again with the next update.
                this._ratesSeeded.delete(id);
                return;
            }
            if (generation !== this._generation)
                return;
            if (!records) {
                this._activityUnsupported = true;
                return;
            }
            // A newer request may have reported in the meantime.
            const record = records.find(r => r.genRate > 0 || r.promptRate > 0);
            if (record && !this._rates.has(id))
                this._setRate(record);
        }
    }

    /**
     * Pick up the token rates of a request that just finished.
     *
     * @param {string} requestId - its id
     * @param {number} generation - connection generation to stay within
     */
    async _onFinished(requestId, generation) {
        let records;
        try {
            records = await this._client.getRecentActivity({limit: ACTIVITY_LOOKUP_LIMIT});
        } catch {
            return;
        }
        if (generation !== this._generation || !records)
            return;
        const record = records.find(r => r.id === requestId);
        if (record)
            this._setRate(record);
    }

    _setRate({model, genRate, promptRate}) {
        // A request cut short reports nothing; keep what was known.
        if (!model || (genRate <= 0 && promptRate <= 0))
            return;
        const known = this._rates.get(model);
        this._rates.set(model, {
            genRate: genRate || known?.genRate || 0,
            promptRate: promptRate || known?.promptRate || 0,
        });
        this.emit('activity-changed');
    }

    /**
     * Apply a change reported by the event stream.
     *
     * @param {object} change - see parseInflightEvent() in client.js
     */
    _applyRequests(change) {
        switch (change.operation) {
        case 'snapshot':
            this._requests = new Map(change.requests.map(r => [r.id, r]));
            this.requestsSupported = true;
            break;
        case 'upsert': {
            const {request} = change;
            const known = this._requests.get(request.id);
            // Updates arrive about once a second while an answer streams;
            // only a change worth showing is passed on.
            if (known && known.responding === request.responding &&
                known.model === request.model)
                return;
            this._requests.set(request.id, {
                ...request,
                startedAt: Math.min(request.startedAt, known?.startedAt ?? Infinity),
            });
            break;
        }
        case 'remove':
            if (!this._requests.delete(change.id))
                return;
            break;
        default:
            return;
        }
        this.emit('activity-changed');
        // Background sampling follows whether anything is in flight.
        this._updateSampling();
    }

    /** Forget requests in flight; nothing reports on them any more. */
    _clearRequests() {
        if (this._requests.size === 0 && !this.requestsSupported)
            return;
        this._requests = new Map();
        this.requestsSupported = false;
        this.emit('activity-changed');
        this._updateSampling();
    }

    isLoadPending(id) {
        return this._pendingLoads.has(id);
    }

    /**
     * Ask the server to load a model.
     *
     * @param {string} id - model id
     */
    async loadModel(id) {
        if (this._pendingLoads.has(id))
            return;

        const cancellable = new Gio.Cancellable();
        this._pendingLoads.set(id, cancellable);
        this.emit('changed');
        this._scheduleFollowUp();

        try {
            await this._client.loadModel(id, cancellable);
        } catch (e) {
            if (e.kind !== ErrorKind.CANCELLED)
                this.emit('load-failed', id, e);
        } finally {
            if (this._pendingLoads.get(id) === cancellable) {
                this._pendingLoads.delete(id);
                this.emit('changed');
            }
            this._refreshIfPolling();
        }
    }

    /**
     * Unload a model, cancelling its load first if one is in progress.
     *
     * @param {string} id - model id
     */
    async unloadModel(id) {
        this._pendingLoads.get(id)?.cancel();
        try {
            await this._client.unloadModel(id);
        } catch (e) {
            if (e.kind !== ErrorKind.CANCELLED)
                this.emit('action-failed', e);
        }
        this._refreshIfPolling();
    }

    async unloadAll() {
        for (const cancellable of this._pendingLoads.values())
            cancellable.cancel();
        try {
            await this._client.unloadAll();
        } catch (e) {
            if (e.kind !== ErrorKind.CANCELLED)
                this.emit('action-failed', e);
        }
        this._refreshIfPolling();
    }

    _set(changes) {
        let changed = false;
        for (const [key, value] of Object.entries(changes)) {
            const same = key === 'models'
                ? JSON.stringify(this.models) === JSON.stringify(value)
                : this[key] === value;
            if (same)
                continue;
            this[key] = value;
            changed = true;
        }
        if (changed)
            this.emit('changed');
    }

    /**
     * Seed what is known about models, e.g. from an earlier session.
     *
     * @param {object} details - model id to `{traits, contextLength}`
     */
    seedDetails(details) {
        this._details = new Map(Object.entries(details ?? {}));
    }

    /** @returns {object} model id to `{traits, contextLength}` */
    exportDetails() {
        return Object.fromEntries(this._details);
    }

    /**
     * Fold a model's details into what is known, and give the model the
     * best information there is.
     *
     * The server cannot tell "has no capabilities" from "not looked at
     * yet", so an empty report never erases something learned earlier.
     *
     * @param {object} model - a model, with or without `traits`
     * @returns {boolean} whether something new was learned
     */
    _mergeDetails(model) {
        const known = this._details.get(model.id);
        const reported = model.traits?.length > 0 || model.contextLength > 0;
        let learned = false;

        if (reported) {
            const fresh = {
                traits: model.traits ?? [],
                contextLength: model.contextLength || known?.contextLength || 0,
            };
            learned = JSON.stringify(fresh) !== JSON.stringify(known);
            this._details.set(model.id, fresh);
        }

        const best = this._details.get(model.id);
        model.traits = best?.traits ?? [];
        model.contextLength = best?.contextLength ?? 0;
        return learned;
    }

    _applyModels(models) {
        let learned = false;
        for (const model of models)
            learned = this._mergeDetails(model) || learned;
        if (learned)
            this.emit('details-changed');

        const previous = new Map(this.models.map(m => [m.id, m.state]));
        const hadSnapshot = this._hasSnapshot;
        this._hasSnapshot = true;
        this._set({models});

        this._seedRates(this._generation);
        if (!hadSnapshot)
            return;
        let becameReady = false;
        for (const model of models) {
            if (model.state === 'ready' && previous.get(model.id) !== 'ready') {
                becameReady = true;
                this.emit('model-ready', model);
            }
        }
        // The event stream never carries details, and backends llama-swap
        // cannot read may still answer a direct question.
        if (becameReady)
            this._scheduleDetailsRefresh();
    }

    _scheduleDetailsRefresh() {
        if (this._detailsId)
            return;
        const generation = this._generation;
        this._detailsId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, DETAILS_REFRESH_SECONDS, () => {
                this._detailsId = 0;
                this._refreshDetails(generation);
                return GLib.SOURCE_REMOVE;
            });
    }

    async _refreshDetails(generation) {
        let listed;
        try {
            listed = await this._client.getModels();
        } catch {
            // The stream reports real connection trouble; this is a nicety.
            return;
        }
        if (generation !== this._generation)
            return;

        let learned = false;
        for (const model of listed)
            learned = this._mergeDetails(model) || learned;
        if (learned)
            this.emit('details-changed');

        this._adoptDetails();
        await this._probeUnknown(generation);
    }

    /** Give the current models whatever is now known about them. */
    _adoptDetails() {
        // Keep the live state and only swap in the fresh details.
        this._set({
            models: this.models.map(model => ({
                ...model,
                ...this._details.get(model.id),
            })),
        });
    }

    /**
     * Ask running models that nothing is known about what they are.
     * Each model is asked once per connection.
     *
     * @param {number} generation - connection generation to stay within
     */
    async _probeUnknown(generation) {
        const candidates = this.models.filter(model =>
            model.state === 'ready' && !this._probed.has(model.id) &&
            !(this._details.get(model.id)?.traits?.length > 0));

        let learned = false;
        for (const candidate of candidates) {
            // Only a model that is still up: the probe goes through
            // llama-swap and would start a stopped one again.
            const current = this.models.find(model => model.id === candidate.id);
            if (generation !== this._generation || current?.state !== 'ready')
                continue;
            this._probed.add(candidate.id);

            let traits;
            try {
                // eslint-disable-next-line no-await-in-loop
                traits = await this._client.probeModel(candidate.id);
            } catch {
                return;
            }
            if (generation !== this._generation)
                return;
            if (traits.length > 0) {
                learned = this._mergeDetails({
                    id: candidate.id,
                    traits,
                    contextLength: 0,
                }) || learned;
            }
        }

        if (learned) {
            this.emit('details-changed');
            this._adoptDetails();
        }
    }

    _clearTimers() {
        if (this._timeoutId) {
            GLib.source_remove(this._timeoutId);
            this._timeoutId = 0;
        }
        if (this._followUpId) {
            GLib.source_remove(this._followUpId);
            this._followUpId = 0;
        }
        if (this._detailsId) {
            GLib.source_remove(this._detailsId);
            this._detailsId = 0;
        }
    }

    _closeStream() {
        this._stream?.close();
        this._stream = null;
        this._clearRequests();
    }

    _schedule(seconds, callback) {
        if (this._timeoutId)
            GLib.source_remove(this._timeoutId);
        this._timeoutId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, seconds, () => {
                this._timeoutId = 0;
                callback();
                return GLib.SOURCE_REMOVE;
            });
    }

    /** In polling mode, look again shortly after starting an action. */
    _scheduleFollowUp() {
        if (this.liveUpdates || this._followUpId || !this._running)
            return;
        this._followUpId = GLib.timeout_add_seconds(
            GLib.PRIORITY_DEFAULT, LOAD_FOLLOW_UP_SECONDS, () => {
                this._followUpId = 0;
                this._refreshIfPolling();
                return GLib.SOURCE_REMOVE;
            });
    }

    _refreshIfPolling() {
        if (!this._running || this.liveUpdates ||
            this.connection !== ConnectionState.CONNECTED)
            return;
        this._poll(this._generation);
    }

    async _connect() {
        if (!this._running)
            return;

        const generation = ++this._generation;
        this._clearTimers();
        this._closeStream();
        if (this.connection !== ConnectionState.CONNECTED)
            this._set({connection: ConnectionState.CONNECTING});

        try {
            const [version, models] = await Promise.all([
                this._client.getVersion(),
                this._client.getModels(),
            ]);
            if (generation !== this._generation)
                return;

            this._attempt = 0;
            this._set({
                connection: ConnectionState.CONNECTED,
                version,
                error: null,
            });
            this._applyModels(models);

            if (this._useEvents && !this._eventsUnsupported)
                this._openStream(generation);
            else
                this._schedulePoll(generation);
        } catch (e) {
            if (generation === this._generation)
                this._handleFailure(e);
        }
    }

    _handleFailure(error) {
        if (error.kind === ErrorKind.CANCELLED || !this._running)
            return;

        this._closeStream();
        this._hasSnapshot = false;
        const unauthorized = error.kind === ErrorKind.UNAUTHORIZED;
        this._set({
            connection: unauthorized
                ? ConnectionState.UNAUTHORIZED
                : ConnectionState.UNREACHABLE,
            error: error.message,
            models: [],
            liveUpdates: false,
        });

        const delay = unauthorized
            ? UNAUTHORIZED_RETRY_SECONDS
            : backoffDelay(this._attempt++);
        this._schedule(delay, async () => {
            if (unauthorized && this.refreshCredentials) {
                const generation = this._generation;
                try {
                    await this.refreshCredentials();
                } catch (e) {
                    console.debug(`llama-swap: refreshing credentials failed: ${e.message}`);
                }
                // Stopped or reconfigured while we were waiting.
                if (generation !== this._generation)
                    return;
            }
            this._connect();
        });
    }

    _openStream(generation) {
        this._stream = this._client.openEventStream({
            onOpen: () => {
                if (generation !== this._generation)
                    return;
                this._set({liveUpdates: true});
                this._seedRates(generation);
            },
            onModels: models => {
                if (generation !== this._generation)
                    return;
                this._streamDrops = 0;
                this._applyModels(models);
            },
            onRequests: change => {
                if (generation === this._generation)
                    this._applyRequests(change);
            },
            onFinished: id => {
                if (generation === this._generation)
                    this._onFinished(id, generation);
            },
            onClosed: error => {
                if (generation !== this._generation || !error)
                    return;

                this._stream = null;
                this._clearRequests();
                this._set({liveUpdates: false});
                if (error.kind === ErrorKind.UNAUTHORIZED) {
                    // A refused key is not a broken stream.
                    this._handleFailure(error);
                } else if (error.kind === ErrorKind.HTTP ||
                    ++this._streamDrops >= MAX_STREAM_DROPS) {
                    // No usable event stream (old server, or a proxy that
                    // cuts long-lived responses); poll instead.
                    this._eventsUnsupported = true;
                    this._schedulePoll(generation);
                } else {
                    // Dropped connection: find out right away whether the
                    // server is gone or only the stream was.
                    this._connect();
                }
            },
        });
    }

    _schedulePoll(generation) {
        this._schedule(this._pollInterval, () => this._poll(generation));
    }

    async _poll(generation) {
        try {
            const models = await this._client.getModels();
            if (generation !== this._generation)
                return;
            this._applyModels(models);
            this._schedulePoll(generation);
        } catch (e) {
            if (generation === this._generation)
                this._handleFailure(e);
        }
    }
}
