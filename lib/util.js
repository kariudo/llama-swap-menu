// SPDX-License-Identifier: GPL-3.0-or-later
//
// Pure helpers shared by the shell process and the preferences window.
// Nothing in here may import shell or GTK modules.

import GLib from 'gi://GLib';

export const ELLIPSIS = '…';

/**
 * Truncate a string to at most `max` characters, ending in an ellipsis
 * when something was cut off.
 *
 * @param {string} text - the text to shorten
 * @param {number} max - maximum number of characters, including the ellipsis
 * @returns {string}
 */
export function truncateLabel(text, max) {
    const chars = [...(text ?? '')];
    const limit = Math.max(2, Math.floor(max) || 0);
    if (chars.length <= limit)
        return chars.join('');

    const head = chars.slice(0, limit - 1).join('').replace(/[-_.:/\s]+$/u, '');
    return `${head}${ELLIPSIS}`;
}

/**
 * Text shown next to the panel icon: the most recently started model,
 * plus a counter when more than one is loaded.
 *
 * @param {string[]} names - loaded model names, most relevant first
 * @param {number} max - maximum length of the model name
 * @returns {string}
 */
export function panelLabel(names, max) {
    if (!names?.length)
        return '';

    const label = truncateLabel(names[0], max);
    return names.length > 1 ? `${label} +${names.length - 1}` : label;
}

/**
 * Validate and normalise a server address.
 *
 * @param {string} url - user supplied address
 * @returns {string|null} the address without trailing slashes, or null
 */
export function normalizeBaseUrl(url) {
    const trimmed = (url ?? '').trim().replace(/\/+$/u, '');
    if (!/^https?:\/\/[^\s/?#]+\S*$/iu.test(trimmed))
        return null;

    try {
        GLib.Uri.parse(trimmed, GLib.UriFlags.NONE);
    } catch {
        return null;
    }
    return trimmed;
}

/**
 * Expand a leading `~` and return an absolute path.
 *
 * @param {string} path - a path as typed by the user
 * @returns {string}
 */
export function expandPath(path) {
    const trimmed = (path ?? '').trim();
    if (trimmed === '~')
        return GLib.get_home_dir();
    if (trimmed.startsWith('~/'))
        return GLib.build_filenamev([GLib.get_home_dir(), trimmed.slice(2)]);
    return trimmed;
}

/**
 * The location llama-swap configs conventionally live in.
 *
 * @returns {string}
 */
export function defaultConfigPath() {
    return GLib.build_filenamev(
        [GLib.get_user_config_dir(), 'llama-swap', 'config.yaml']);
}

/**
 * The configuration file to use: the one set, or the default location.
 *
 * @param {Gio.Settings} settings - extension settings
 * @returns {string}
 */
export function configPath(settings) {
    return expandPath(settings.get_string('config-path')) || defaultConfigPath();
}

/**
 * What LlamaSwapClient.configure() takes, from the settings.
 *
 * @param {Gio.Settings} settings - extension settings
 * @param {string} apiKey - bearer token, may be empty
 * @returns {object}
 */
export function connectionConfig(settings, apiKey) {
    return {
        baseUrl: normalizeBaseUrl(settings.get_string('server-url')),
        apiKey,
        timeout: settings.get_int('request-timeout'),
        tlsVerify: settings.get_boolean('tls-verify'),
    };
}

/**
 * Whether the top bar shows figures that need sampling while the menu is
 * closed.
 *
 * @param {Gio.Settings} settings - extension settings
 * @returns {boolean}
 */
export function wantsLiveSampling(settings) {
    return settings.get_string('panel-speed') === 'live' ||
        settings.get_boolean('panel-prompt-percent') ||
        settings.get_boolean('prompt-time-left');
}

/**
 * A server address without its scheme or trailing slashes, for display.
 *
 * @param {string} url - e.g. `http://127.0.0.1:8080/`
 * @returns {string} e.g. `127.0.0.1:8080`
 */
export function serverHost(url) {
    return (url ?? '').trim().replace(/^[a-z]+:\/\//iu, '').replace(/\/+$/u, '');
}

/**
 * Build an argument vector from an editor command template.
 * `%f` is replaced by the file; without one the file is appended.
 *
 * @param {string} command - e.g. `code --wait %f`
 * @param {string} file - absolute path of the file to open
 * @returns {string[]} argv
 * @throws {Error} when the command is empty or cannot be parsed
 */
export function buildEditorArgv(command, file) {
    const [, argv] = GLib.shell_parse_argv(command ?? '');
    if (!argv?.length)
        throw new Error('Empty editor command');

    let substituted = false;
    const result = argv.map(arg => {
        if (!arg.includes('%f'))
            return arg;
        substituted = true;
        return arg.replaceAll('%f', file);
    });
    if (!substituted)
        result.push(file);
    return result;
}

/**
 * Seconds to wait before reconnect attempt number `attempt` (0-based).
 *
 * @param {number} attempt - how many attempts already failed
 * @returns {number}
 */
export function backoffDelay(attempt) {
    const steps = [1, 2, 5, 10, 30];
    return steps[Math.min(Math.max(0, attempt), steps.length - 1)];
}

/**
 * Order models for display: pinned first, then by the chosen order.
 *
 * @param {object[]} models - models with `id` and `state`
 * @param {object} options - sort options
 * @param {string} options.order - `server`, `name` or `running-first`
 * @param {string[]} options.pinned - ids of pinned models
 * @returns {object[]} a new, sorted array
 */
export function sortModels(models, {order = 'server', pinned = []} = {}) {
    const pinnedSet = new Set(pinned);
    const isActive = m => m.state !== 'stopped' ? 0 : 1;

    return models
        .map((model, index) => ({model, index}))
        .sort((a, b) => {
            const pinDiff =
                (pinnedSet.has(a.model.id) ? 0 : 1) -
                (pinnedSet.has(b.model.id) ? 0 : 1);
            if (pinDiff !== 0)
                return pinDiff;

            if (order === 'running-first') {
                const activeDiff = isActive(a.model) - isActive(b.model);
                if (activeDiff !== 0)
                    return activeDiff;
            }
            if (order === 'name' || order === 'running-first') {
                // Sort by what is shown, which may be an alias.
                const nameDiff = (a.model.label ?? a.model.id).localeCompare(
                    b.model.label ?? b.model.id, undefined,
                    {numeric: true, sensitivity: 'base'});
                if (nameDiff !== 0)
                    return nameDiff;
            }
            return a.index - b.index;
        })
        .map(entry => entry.model);
}

/**
 * Case-insensitive match of a model against a filter string.
 *
 * @param {object} model - model with `id` and optional `name`
 * @param {string} filter - text typed by the user
 * @returns {boolean}
 */
export function matchesFilter(model, filter) {
    const needle = (filter ?? '').trim().toLowerCase();
    if (!needle)
        return true;
    return [model.id, model.name, model.label]
        .some(text => text?.toLowerCase().includes(needle));
}

/**
 * Split a duration into a coarse value and unit for display.
 *
 * @param {number} ms - duration in milliseconds
 * @returns {{value: number, unit: 'seconds'|'minutes'|'hours'|'days'}}
 */
export function coarseDuration(ms) {
    const seconds = Math.max(0, Math.floor(ms / 1000));
    if (seconds < 60)
        return {value: seconds, unit: 'seconds'};
    if (seconds < 3600)
        return {value: Math.floor(seconds / 60), unit: 'minutes'};
    if (seconds < 86400)
        return {value: Math.floor(seconds / 3600), unit: 'hours'};
    return {value: Math.floor(seconds / 86400), unit: 'days'};
}

/**
 * What a model can do, from its `/v1/models` entry. The order is the order
 * badges are shown in.
 *
 * @param {object} entry - a model as listed by llama-swap
 * @returns {string[]} any of `tools`, `vision`, `image`, `speech`,
 *   `transcription`, `embeddings`, `reranker`
 */
export function modelTraits(entry) {
    const caps = entry?.capabilities ?? {};
    const input = entry?.architecture?.input_modalities ?? [];
    const output = entry?.architecture?.output_modalities ?? [];

    const makesImages = Boolean(caps.image_generation || caps.image_to_image) ||
        output.includes('image');
    const traits = [];
    if (caps.function_calling)
        traits.push('tools');
    // Image input on a model that answers in text; image-to-image models
    // are covered by the image badge.
    if (input.includes('image') && !makesImages)
        traits.push('vision');
    if (makesImages)
        traits.push('image');
    if (caps.audio_speech || output.includes('audio'))
        traits.push('speech');
    if (caps.audio_transcriptions || input.includes('audio'))
        traits.push('transcription');
    if (caps.embeddings)
        traits.push('embeddings');
    if (caps.reranker)
        traits.push('reranker');
    return traits;
}

/**
 * The name to show for a model: its alias when one is set, else its id.
 *
 * @param {string} id - model id
 * @param {object} [aliases] - model id to alias
 * @returns {string}
 */
export function displayName(id, aliases) {
    const alias = aliases?.[id]?.trim();
    return alias || id;
}

/** Every badge, in display order. */
export const TRAITS = [
    'tools', 'vision', 'image', 'speech', 'transcription', 'embeddings', 'reranker',
];

/**
 * Split the `models:` section of a llama-swap configuration into one block
 * of text per model. This is not a YAML parser: it only finds where each
 * model's entry starts and ends, which is all the guessing needs.
 *
 * @param {string} text - the configuration file
 * @returns {Map<string, string>} model id to the text of its entry
 */
export function parseConfigModels(text) {
    const blocks = new Map();
    let inModels = false;
    let indent = null;
    let current = null;
    let buffer = [];

    const flush = () => {
        if (current !== null)
            blocks.set(current, buffer.join('\n'));
        current = null;
        buffer = [];
    };

    for (const line of (text ?? '').split(/\r?\n/u)) {
        if (/^\s*(#|$)/u.test(line))
            continue;
        if (/^\S/u.test(line)) {
            flush();
            inModels = /^models\s*:/u.test(line);
            indent = null;
            continue;
        }
        if (!inModels)
            continue;

        const entry = /^(\s+)(?:"([^"]+)"|'([^']+)'|([^\s#"'][^#]*?))\s*:(?:\s|$)(.*)$/u.exec(line);
        if (entry && (indent === null || entry[1].length === indent)) {
            flush();
            indent = entry[1].length;
            current = entry[2] ?? entry[3] ?? entry[4];
            buffer = [entry[5]];
        } else if (current !== null) {
            buffer.push(line);
        }
    }
    flush();
    return blocks;
}

/**
 * Guess what a model can do from its name and, when available, the text of
 * its configuration entry (command line, health check, and so on).
 *
 * Deliberately conservative: a missing badge is better than a wrong one.
 *
 * @param {string} id - model id
 * @param {string} [text] - the model's configuration entry
 * @returns {{traits: string[], contextLength: number}}
 */
export function guessDetails(id, text = '') {
    const name = (id ?? '').toLowerCase();
    const all = `${name}\n${(text ?? '').toLowerCase()}`;
    const has = pattern => pattern.test(all);
    const traits = new Set();

    if (has(/--rerank(ing)?\b|--pooling[=\s]+rank\b/u) || /rerank/u.test(name))
        traits.add('reranker');
    else if (has(/--embeddings?\b/u) || /embed/u.test(name))
        traits.add('embeddings');

    if (!traits.size) {
        if (has(/(^|[\s/_-])(whisper|parakeet|faster-whisper)/u) || /(^|[-_:/])(stt|asr)([-_:/]|$)/u.test(name))
            traits.add('transcription');
        if (has(/kokoro|piper|orpheus|outetts|chatterbox|xtts/u) || /(^|[-_:/])tts([-_:/]|$)/u.test(name))
            traits.add('speech');
        if (has(/comfyui|sdcpp|sd-server|stable-diffusion|sdapi/u))
            traits.add('image');
        // A projector on the command line is what gives llama-server eyes.
        if (!traits.size && has(/(^|\s)--mmproj(-url)?[=\s]/u))
            traits.add('vision');
    }

    let contextLength = 0;
    const context = /(?:^|\s)(?:--ctx-size|-c)[=\s]+(\d+)/u.exec(text ?? '');
    if (context) {
        contextLength = Number(context[1]);
        // llama-server divides its context between parallel slots.
        const slots = /(?:^|\s)(?:--parallel|-np)[=\s]+(\d+)/u.exec(text ?? '');
        if (slots && Number(slots[1]) > 1)
            contextLength = Math.floor(contextLength / Number(slots[1]));
    }

    return {traits: TRAITS.filter(trait => traits.has(trait)), contextLength};
}

/**
 * Decide which badges to show for a model. A manual choice is final; what
 * the server (or a probe) reported comes next; a guess is the last resort.
 *
 * @param {object} model - model with `traits` and `contextLength`
 * @param {object} [sources] - other sources
 * @param {string[]} [sources.manual] - badges set by hand, if any
 * @param {object} [sources.hint] - result of guessDetails()
 * @returns {{traits: string[], contextLength: number, source: string}}
 *   `source` is `manual`, `reported`, `guessed` or `none`
 */
export function resolveDetails(model, {manual = null, hint = null} = {}) {
    const contextLength = model?.contextLength || hint?.contextLength || 0;

    if (Array.isArray(manual)) {
        return {
            traits: TRAITS.filter(trait => manual.includes(trait)),
            contextLength,
            source: 'manual',
        };
    }
    if (model?.traits?.length)
        return {traits: model.traits, contextLength, source: 'reported'};
    if (hint?.traits?.length)
        return {traits: hint.traits, contextLength, source: 'guessed'};
    return {traits: [], contextLength, source: 'none'};
}

/**
 * A context window size as a short label: 8192 becomes `8K`.
 *
 * @param {number} tokens - context length in tokens
 * @returns {string} empty when unknown
 */
export function formatContextLength(tokens) {
    if (!(tokens > 0))
        return '';
    if (tokens < 1024)
        return String(Math.round(tokens));
    const k = tokens / 1024;
    if (k < 1024)
        return `${Math.round(k)}K`;
    return `${Math.round(k / 102.4) / 10}M`;
}

/**
 * Incremental parser for a Server-Sent Events stream.
 * Feed it one line at a time; it returns the payload when an event ends.
 */
export class SseParser {
    constructor() {
        this._data = [];
    }

    /**
     * @param {string} line - one line of the stream, without the newline
     * @returns {string|null} the event payload once an event is complete
     */
    feed(line) {
        if (line === '') {
            if (!this._data.length)
                return null;
            const payload = this._data.join('\n');
            this._data = [];
            return payload;
        }
        if (line.startsWith('data:'))
            this._data.push(line.slice(5).replace(/^ /u, ''));
        return null;
    }
}

/**
 * Minimal signal emitter, usable outside the shell process.
 */
export class Emitter {
    constructor() {
        this._handlers = new Map();
        this._nextId = 1;
    }

    connect(signal, callback) {
        const id = this._nextId++;
        this._handlers.set(id, {signal, callback});
        return id;
    }

    disconnect(id) {
        this._handlers.delete(id);
    }

    disconnectAll() {
        this._handlers.clear();
    }

    emit(signal, ...args) {
        for (const handler of [...this._handlers.values()]) {
            if (handler.signal !== signal)
                continue;
            try {
                handler.callback(...args);
            } catch (e) {
                console.error(e);
            }
        }
    }
}

/**
 * Sum up what a llama-server's busy slots are doing.
 *
 * @param {object[]} slots - from parseSlots() in client.js
 * @returns {object|null} `{phase: 'generating', decoded, tasks}` or
 *   `{phase: 'prompt', promptNew, promptDone, tasks}`, where `tasks`
 *   names the requests being worked on; null when idle
 */
export function summarizeSlots(slots) {
    const busy = (slots ?? []).filter(slot => slot.processing);
    if (busy.length === 0)
        return null;
    // Only when every busy slot says which request it is on.
    const tasks = busy.every(slot => slot.task !== null && slot.task !== undefined)
        ? busy.map(slot => slot.task).join(',')
        : undefined;

    const generating = busy.filter(slot => slot.decoded > 0);
    if (generating.length > 0) {
        return {
            phase: 'generating',
            decoded: generating.reduce((sum, slot) => sum + slot.decoded, 0),
            tasks,
        };
    }

    // Nothing decoded yet, so every busy slot is still reading its prompt.
    // Only what the cache does not cover takes time.
    let promptNew = 0;
    let promptDone = 0;
    for (const slot of busy) {
        promptNew += Math.max(0, slot.promptTokens - slot.promptCached);
        promptDone += slot.promptProcessed;
    }
    return {phase: 'prompt', promptNew, promptDone, tasks};
}

// How far back generation samples reach, smoothing out single steps.
const RATE_WINDOW_MS = 4000;

/**
 * Turns successive slot summaries of one model into rates and estimates.
 */
export class LiveTracker {
    constructor() {
        this.reset();
    }

    reset() {
        this._phase = null;
        this._samples = [];
        this._rate = null;
        this._startAt = 0;
        this._shown = null;
        this._lastAt = null;
        this._promptNew = 0;
        this._tasks = null;
        this.observedPromptRate = null;
    }

    /**
     * @param {object|null} summary - from summarizeSlots()
     * @param {number} now - when it was taken, in ms
     * @param {object} [hints] - what else is known
     * @param {number} [hints.promptRate] - tokens/s expected for the prompt,
     *   used until this one has shown its own pace
     * @param {boolean} [hints.trusted] - whether `promptRate` was seen on
     *   this server rather than reported by it, so it may fill the bar
     * @param {number} [hints.startHint] - when the oldest request in flight
     *   arrived; prompts are read right after, not when first sampled
     * @returns {object|null} `{phase: 'generating', rate}` with tokens/s or
     *   null while unknown, or `{phase: 'prompt', startAt, finishAt,
     *   measured}` (see promptProgress()); null when idle. Once a prompt
     *   ends, `observedPromptRate` holds how fast it was read in all.
     */
    update(summary, now, {promptRate = 0, trusted = false, startHint = null} = {}) {
        if (!summary) {
            this.reset();
            return null;
        }
        this.observedPromptRate = null;
        // Requests can follow each other faster than samples are taken: a
        // different request is a fresh start even if the phase looks the same.
        const otherTask = this._tasks !== null && summary.tasks !== undefined &&
            summary.tasks !== this._tasks;
        if (summary.phase !== this._phase || otherTask) {
            // A prompt that turned straight into another one ended unseen.
            const ended = this._phase === 'prompt' && !otherTask
                ? this._promptEnded(now) : null;
            const previousAt = this._lastAt;
            this.reset();
            this.observedPromptRate = ended;
            this._phase = summary.phase;
            // The phase began after the last sample of the one before, and
            // a prompt no earlier than its request arrived.
            this._startAt = Math.min(now, Math.max(
                previousAt ?? -Infinity,
                summary.phase === 'prompt' ? startHint ?? -Infinity : -Infinity));
            if (!Number.isFinite(this._startAt))
                this._startAt = now;
        }
        const result = summary.phase === 'generating'
            ? this._updateGenerating(summary, now)
            : this._steady(this._updatePrompt(summary, now, promptRate, trusted), now);
        this._lastAt = now;
        this._tasks = summary.tasks ?? null;
        return result;
    }

    /**
     * @param {number} now - first sample after the prompt was read
     * @returns {number|null} tokens/s the whole prompt took, overheads and
     *   all; null if too little was seen to say
     */
    _promptEnded(now) {
        if (this._promptNew <= 0 || this._lastAt === null)
            return null;
        // It ended somewhere between the last two samples.
        const endAt = (this._lastAt + now) / 2;
        const seconds = (endAt - this._startAt) / 1000;
        return seconds >= 0.5 ? this._promptNew / seconds : null;
    }

    /**
     * Keep a prompt's progress from moving backwards between estimates:
     * what was shown becomes the least it can show, within what is known.
     *
     * @param {object} estimate - from _updatePrompt()
     * @param {number} now - the time, in ms
     * @returns {object} the estimate to show
     */
    _steady(estimate, now) {
        if (this._shown && estimate.finishAt !== null) {
            const before = progressAt(this._shown, now);
            estimate.min = Math.max(estimate.min, Math.min(before, estimate.max));
        }
        if (estimate.finishAt !== null)
            this._shown = estimate;
        return estimate;
    }

    _updateGenerating({decoded}, now) {
        const last = this._samples.at(-1);
        // Fewer tokens than before: one answer ended and another began.
        if (last && decoded < last.value) {
            this._samples = [];
            this._rate = null;
        }
        this._samples.push({time: now, value: decoded});
        while (this._samples.length > 2 &&
            now - this._samples[1].time >= RATE_WINDOW_MS)
            this._samples.shift();

        const first = this._samples[0];
        const span = now - first.time;
        if (span >= 1000)
            this._rate = (decoded - first.value) / (span / 1000);
        return {phase: 'generating', rate: this._rate};
    }

    _updatePrompt({promptNew, promptDone}, now, knownPromptRate, trusted) {
        this._promptNew = promptNew;
        const unknown = {
            phase: 'prompt', startAt: this._startAt, finishAt: null,
            measured: false, min: 0, max: 0,
        };
        if (promptNew <= 0)
            return unknown;

        // llama-server counts a batch as processed when it is queued. So
        // when the count steps from a to b, everything up to a is done and
        // the batch up to b is being read: the bar belongs between the two.
        const last = this._samples.at(-1);
        if (!last || promptDone !== last.value)
            this._samples.push({time: now, value: promptDone});

        if (this._samples.length >= 3) {
            const first = this._samples[1];
            const previous = this._samples.at(-2);
            const latest = this._samples.at(-1);
            // The pace over every step seen, steadier than the last one.
            const rate = (latest.value - first.value) / ((latest.time - first.time) / 1000);
            if (rate > 0) {
                const done = Math.min(previous.value, promptNew);
                return {
                    phase: 'prompt',
                    // As if read at this pace throughout, so the time-based
                    // fill passes `done` when the latest batch began.
                    startAt: latest.time - done / rate * 1000,
                    finishAt: latest.time + (promptNew - done) / rate * 1000,
                    measured: true,
                    min: done / promptNew,
                    max: Math.min(MAX_PROGRESS, latest.value / promptNew),
                };
            }
        }

        if (knownPromptRate <= 0)
            return unknown;
        // Nothing to go by but the time: the whole prompt from its start at
        // the pace other prompts took, trusted only if seen on this server.
        // The count still bounds it: never past the batch being read.
        const queued = this._samples.at(-1).value;
        const done = this._samples.length >= 2 ? this._samples.at(-2).value : 0;
        return {
            phase: 'prompt',
            startAt: this._startAt,
            finishAt: this._startAt + promptNew / knownPromptRate * 1000,
            measured: trusted,
            min: Math.min(done, promptNew) / promptNew,
            max: Math.min(trusted ? MAX_PROGRESS : UNMEASURED_PROGRESS, queued / promptNew),
        };
    }
}

// A prompt's bar stops short of full until the model starts answering.
const MAX_PROGRESS = 0.99;
// Until a prompt's own pace is measured or known from this server, its
// estimate comes from the server's own figure, which leaves out overheads;
// it fills no more than this much of the bar.
const UNMEASURED_PROGRESS = 0.5;

/**
 * @param {object} estimate - `{startAt, finishAt, min, max}`
 * @param {number} now - the time, in ms
 * @returns {number} how far along at `now`, kept within `min` and `max`
 */
function progressAt({startAt, finishAt, min, max}, now) {
    const time = finishAt > startAt ? (now - startAt) / (finishAt - startAt) : 0;
    return Math.min(max, Math.max(min, time));
}

/**
 * Where a prompt being read stands right now.
 *
 * @param {object|null} live - from LiveTracker.update()
 * @param {number} now - the time, in ms
 * @returns {object|null} `{progress, left, total}`: a 0–1 fraction that
 *   stops short of 1 until the model starts answering, the ms left (0 once
 *   overdue) and expected in all; null when there is no estimate
 */
export function promptProgress(live, now) {
    if (live?.phase !== 'prompt' || !live.finishAt)
        return null;
    const total = live.finishAt - live.startAt;
    if (total <= 0)
        return null;
    return {
        progress: progressAt(live, now),
        left: Math.max(0, live.finishAt - now),
        total,
    };
}
