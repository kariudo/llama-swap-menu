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
                const nameDiff = a.model.id.localeCompare(
                    b.model.id, undefined, {numeric: true, sensitivity: 'base'});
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
    return [model.id, model.name]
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
