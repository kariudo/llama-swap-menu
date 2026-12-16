// SPDX-License-Identifier: GPL-3.0-or-later
//
// HTTP client for the llama-swap API. Shared by the shell process and the
// preferences window, so it only depends on GLib, Gio and libsoup.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';

import {SseParser, modelTraits} from './util.js';

// How much of an error response to read when deciding who sent it.
const ERROR_PEEK_BYTES = 4096;
const LONG_CONNECTIONS = 32;

export const ErrorKind = {
    /** The server refused the API key (or none was sent) */
    UNAUTHORIZED: 'unauthorized',
    /** No answer: connection refused, DNS failure, timeout, TLS failure */
    UNREACHABLE: 'unreachable',
    /** The server answered with an unexpected status */
    HTTP: 'http',
    /** The answer could not be understood */
    INVALID: 'invalid',
    /** The request was cancelled by us */
    CANCELLED: 'cancelled',
    /** The client has no usable server address */
    NOT_CONFIGURED: 'not-configured',
};

class ApiError extends Error {
    constructor(kind, message, status = 0) {
        super(message);
        this.name = 'ApiError';
        this.kind = kind;
        this.status = status;
    }
}

/**
 * @param {Error} error - anything thrown by Gio or libsoup
 * @returns {ApiError}
 */
function wrapError(error) {
    if (error instanceof ApiError)
        return error;
    if (error?.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
        return new ApiError(ErrorKind.CANCELLED, 'Cancelled');
    return new ApiError(ErrorKind.UNREACHABLE, error?.message ?? String(error));
}

/**
 * @param {*} value - a figure from the server
 * @returns {number} the value if it is a positive number, else 0
 */
function positive(value) {
    const number = Number(value);
    return Number.isFinite(number) && number > 0 ? number : 0;
}

/**
 * Bring a model from the event stream into the shape getModels() uses.
 *
 * @param {object} raw - a model from `/api/events`
 * @returns {object}
 */
function normalizeEventModel(raw) {
    const readySince = raw.readySince ? Date.parse(raw.readySince) : NaN;
    return {
        id: String(raw.id),
        name: raw.name || '',
        description: raw.description || '',
        state: raw.state || 'stopped',
        unlisted: Boolean(raw.unlisted),
        readySince: Number.isNaN(readySince) ? null : readySince,
    };
}

/**
 * @param {object} raw - a request from an `inflight` event
 * @param {number} now - local time the event arrived
 * @returns {object|null}
 */
function normalizeInflightRequest(raw, now) {
    if (!raw || raw.id === undefined || raw.id === null)
        return null;
    // Measured against our own clock: the server's may be set differently.
    const elapsed = Number(raw.elapsed_ms);
    return {
        id: String(raw.id),
        model: String(raw.model ?? ''),
        method: String(raw.method ?? ''),
        path: String(raw.req_path ?? ''),
        // Response headers mean the model has started answering.
        responding: Object.keys(raw.resp_headers ?? {}).length > 0,
        startedAt: now - (Number.isFinite(elapsed) && elapsed > 0 ? elapsed : 0),
    };
}

/**
 * @param {object} event - the decoded data of an `inflight` event
 * @param {number} [now] - local time the event arrived
 * @returns {object|null} `{operation, requests}` for a snapshot,
 *   `{operation, request}` for an upsert or `{operation, id}` for a removal
 */
export function parseInflightEvent(event, now = Date.now()) {
    switch (event?.operation) {
    case 'snapshot':
        return {
            operation: 'snapshot',
            requests: (event.requests ?? [])
                .map(raw => normalizeInflightRequest(raw, now))
                .filter(Boolean),
        };
    case 'upsert': {
        const request = normalizeInflightRequest(event.request, now);
        return request ? {operation: 'upsert', request} : null;
    }
    case 'remove':
        return event.id === undefined || event.id === null
            ? null
            : {operation: 'remove', id: String(event.id)};
    default:
        return null;
    }
}

/**
 * @param {object} raw - a finished request from `/api/metrics/activity`
 * @returns {object|null} rates are 0 where the server could not tell,
 *   e.g. for a request that was cut short
 */
export function parseActivity(raw) {
    if (!raw || raw.id === undefined || raw.id === null)
        return null;
    const tokens = raw.tokens ?? {};
    return {
        id: String(raw.id),
        model: String(raw.model ?? ''),
        genRate: positive(tokens.tokens_per_second),
        promptRate: positive(tokens.prompt_per_second),
    };
}

/**
 * @param {*} raw - the answer of llama-server's `/slots`
 * @returns {object[]|null} `{processing, task, decoded}` per slot; null for
 *   anything that is not llama-server's answer
 */
export function parseSlots(raw) {
    if (!Array.isArray(raw) || raw.length === 0 ||
        !raw.every(slot => typeof slot?.is_processing === 'boolean'))
        return null;
    return raw.map(slot => {
        // An array in current versions, an object in older ones.
        const next = Array.isArray(slot.next_token) ? slot.next_token[0] : slot.next_token;
        const task = Number(slot.id_task);
        return {
            processing: slot.is_processing,
            // Which request the slot is on; a new one is a new prompt.
            task: Number.isInteger(task) && task >= 0 ? task : null,
            decoded: positive(next?.n_decoded),
        };
    });
}

export class LlamaSwapClient {
    constructor() {
        this._baseUrl = null;
        this._apiKey = '';
        this._tlsVerify = true;
        this._cancellable = new Gio.Cancellable();
        this._operations = new Set();

        const userAgent = 'llama-swap-menu';
        this._session = new Soup.Session({user_agent: userAgent, timeout: 10});
        // Loading a model and the event stream stay silent for a long time,
        // so they must not be subject to the I/O timeout.
        // They also each hold a connection, of which two is the default limit.
        this._longSession = new Soup.Session({
            user_agent: userAgent,
            timeout: 0,
            max_conns: LONG_CONNECTIONS,
            max_conns_per_host: LONG_CONNECTIONS,
        });
    }

    /**
     * @param {object} config - connection settings
     * @param {string|null} config.baseUrl - normalised server address
     * @param {string} [config.apiKey] - bearer token, may be empty
     * @param {number} [config.timeout] - request timeout in seconds
     * @param {boolean} [config.tlsVerify] - reject invalid TLS certificates
     */
    configure({baseUrl, apiKey = '', timeout = 10, tlsVerify = true}) {
        this._baseUrl = baseUrl || null;
        this._apiKey = apiKey || '';
        this._tlsVerify = tlsVerify;
        this._session.timeout = Math.max(1, timeout);
    }

    get baseUrl() {
        return this._baseUrl;
    }

    /** Cancel everything in flight; the client stays usable. */
    cancelAll() {
        this._cancellable.cancel();
        this._cancellable = new Gio.Cancellable();
        for (const operation of this._operations)
            operation.cancel();
        this._operations.clear();
    }

    destroy() {
        this.cancelAll();
        this._session.abort();
        this._longSession.abort();
    }

    _newMessage(method, path) {
        if (!this._baseUrl) {
            throw new ApiError(ErrorKind.NOT_CONFIGURED,
                'No server address configured');
        }

        let message = null;
        try {
            message = Soup.Message.new(method, `${this._baseUrl}${path}`);
        } catch {
            // handled below
        }
        if (!message) {
            throw new ApiError(ErrorKind.NOT_CONFIGURED,
                'The server address is not valid');
        }

        if (this._apiKey) {
            message.request_headers.append(
                'Authorization', `Bearer ${this._apiKey}`);
        }
        if (!this._tlsVerify)
            message.connect('accept-certificate', () => true);
        return message;
    }

    _checkStatus(message) {
        const status = message.status_code;
        if (status === 401 || status === 403) {
            throw new ApiError(ErrorKind.UNAUTHORIZED,
                'The server rejected the API key', status);
        }
        if (status < 200 || status >= 300) {
            throw new ApiError(ErrorKind.HTTP,
                `Unexpected response: ${status} ${message.reason_phrase ?? ''}`.trim(),
                status);
        }
    }

    /**
     * Track a cancellable so cancelAll() and destroy() reach it.
     *
     * @param {Gio.Cancellable} [cancellable] - one supplied by the caller
     * @returns {Gio.Cancellable}
     */
    _track(cancellable = new Gio.Cancellable()) {
        this._operations.add(cancellable);
        return cancellable;
    }

    /**
     * Send a request and read the whole answer.
     *
     * @param {string} method - HTTP method
     * @param {string} path - path below the server address
     * @returns {Promise<string>} the response body
     */
    _request(method, path) {
        return new Promise((resolve, reject) => {
            let message;
            try {
                message = this._newMessage(method, path);
            } catch (e) {
                reject(e);
                return;
            }

            this._session.send_and_read_async(
                message, GLib.PRIORITY_DEFAULT, this._cancellable,
                (session, result) => {
                    try {
                        const bytes = session.send_and_read_finish(result);
                        this._checkStatus(message);
                        resolve(new TextDecoder().decode(bytes.get_data() ?? new Uint8Array()));
                    } catch (e) {
                        reject(wrapError(e));
                    }
                });
        });
    }

    async _requestJson(method, path) {
        const body = await this._request(method, path);
        try {
            return JSON.parse(body);
        } catch {
            throw new ApiError(ErrorKind.INVALID,
                'The server sent something that is not JSON');
        }
    }

    /**
     * @returns {Promise<string|null>} e.g. `v278`; null on servers too old
     *   to report one
     */
    async getVersion() {
        try {
            const data = await this._requestJson('GET', '/api/version');
            return typeof data?.version === 'string' ? data.version : null;
        } catch (e) {
            if (e.kind === ErrorKind.HTTP || e.kind === ErrorKind.INVALID)
                return null;
            throw e;
        }
    }

    /**
     * Fetch every model with its state using the plain REST endpoints.
     * This is what polling mode relies on.
     *
     * @returns {Promise<object[]>}
     */
    async getModels() {
        const [list, running] = await Promise.all([
            this._requestJson('GET', '/v1/models'),
            this._requestJson('GET', '/running'),
        ]);

        const states = new Map();
        for (const entry of running?.running ?? [])
            states.set(String(entry.model), entry);

        const models = [];
        const seen = new Set();
        for (const entry of list?.data ?? []) {
            const id = String(entry.id);
            const live = states.get(id);
            seen.add(id);
            models.push({
                id,
                name: entry.name || live?.name || '',
                description: entry.description || live?.description || '',
                state: live?.state || 'stopped',
                unlisted: false,
                readySince: null,
                traits: modelTraits(entry),
                contextLength: Number(entry.context_length) || 0,
            });
        }
        // Unlisted models are missing from /v1/models but can be running.
        for (const [id, live] of states) {
            if (seen.has(id))
                continue;
            models.push({
                id,
                name: live.name || '',
                description: live.description || '',
                state: live.state || 'stopped',
                unlisted: true,
                readySince: null,
                traits: [],
                contextLength: 0,
            });
        }
        return models;
    }

    /**
     * Ask llama-swap to start a model. Resolves once it is ready, which
     * can take minutes.
     *
     * @param {string} id - model id
     * @param {Gio.Cancellable} [cancellable] - cancels waiting for the load
     * @returns {Promise<void>}
     */
    loadModel(id, cancellable) {
        return new Promise((resolve, reject) => {
            let message;
            try {
                message = this._newMessage(
                    'GET', `/upstream/${encodeURIComponent(id)}/`);
            } catch (e) {
                reject(e);
                return;
            }

            const operation = this._track(cancellable);
            const fail = e => {
                this._operations.delete(operation);
                reject(wrapError(e));
            };
            const succeed = () => {
                this._operations.delete(operation);
                resolve();
            };

            this._longSession.send_async(
                message, GLib.PRIORITY_DEFAULT, operation,
                (session, result) => {
                    let stream;
                    try {
                        stream = session.send_finish(result);
                    } catch (e) {
                        fail(e);
                        return;
                    }

                    const status = message.status_code;
                    if (status >= 200 && status < 300) {
                        // The body is whatever the upstream serves at its
                        // root; nobody needs it.
                        stream.close_async(GLib.PRIORITY_DEFAULT, null, null);
                        succeed();
                        return;
                    }

                    // An answer at all means the request reached someone.
                    // llama-swap signs its own errors (unknown model, failed
                    // start, bad key); anything else is the model replying,
                    // e.g. a server with no page at "/" answering 404, which
                    // still proves it is up.
                    stream.read_bytes_async(
                        ERROR_PEEK_BYTES, GLib.PRIORITY_DEFAULT, operation,
                        (source, readResult) => {
                            let body;
                            try {
                                const bytes = source.read_bytes_finish(readResult);
                                body = new TextDecoder().decode(bytes.get_data() ?? new Uint8Array());
                            } catch (e) {
                                source.close_async(GLib.PRIORITY_DEFAULT, null, null);
                                fail(e);
                                return;
                            }
                            source.close_async(GLib.PRIORITY_DEFAULT, null, null);

                            if (!/"src"\s*:\s*"llama-swap"/u.test(body)) {
                                succeed();
                                return;
                            }
                            try {
                                this._checkStatus(message);
                                succeed();
                            } catch (e) {
                                fail(e);
                            }
                        });
                });
        });
    }

    /**
     * Ask a model's own server what it is, for backends llama-swap cannot
     * read capabilities from. Only call this for a model that is running:
     * the request goes through llama-swap and would otherwise start it.
     *
     * @param {string} id - model id
     * @returns {Promise<string[]>} traits that could be confirmed
     */
    async probeModel(id) {
        const base = `/upstream/${encodeURIComponent(id)}`;
        const fetchJson = async path => {
            try {
                return JSON.parse(await this._request('GET', `${base}${path}`));
            } catch (e) {
                if (e.kind === ErrorKind.CANCELLED || e.kind === ErrorKind.UNAUTHORIZED)
                    throw e;
                return null;
            }
        };

        // stable-diffusion.cpp's server
        const sd = await fetchJson('/sdcpp/v1/capabilities');
        // A server that answers everything with some JSON must not pass.
        if (sd && typeof sd === 'object' &&
            /txt2img|img2img|image|sampl|diffusion/iu.test(JSON.stringify(sd)))
            return ['image'];

        // ComfyUI
        const comfy = await fetchJson('/system_stats');
        if (comfy?.system && (comfy.system.comfyui_version || Array.isArray(comfy.devices)))
            return ['image'];

        // OpenAI-style speech servers (Kokoro-FastAPI and friends)
        const voices = await fetchJson('/v1/audio/voices');
        if (Array.isArray(voices?.voices) && voices.voices.length > 0)
            return ['speech'];

        return [];
    }

    /**
     * Recently finished requests, newest first.
     *
     * @param {object} [options] - what to ask for
     * @param {string} [options.model] - only this model's requests
     * @param {number} [options.limit] - how many
     * @returns {Promise<object[]|null>} see parseActivity(); null on servers
     *   that do not keep these
     */
    async getRecentActivity({model = null, limit = 10} = {}) {
        let path = `/api/metrics/activity?limit=${limit}`;
        if (model)
            path += `&model=${encodeURIComponent(model)}`;
        try {
            const data = await this._requestJson('GET', path);
            return (data?.data ?? []).map(parseActivity).filter(Boolean);
        } catch (e) {
            if (e.kind === ErrorKind.HTTP || e.kind === ErrorKind.INVALID)
                return null;
            throw e;
        }
    }

    /**
     * Ask a llama-server what its slots are doing. Only call this for a
     * model that is running: the request goes through llama-swap and would
     * otherwise start it.
     *
     * @param {string} id - model id
     * @returns {Promise<object[]|null>} see parseSlots(); null when the
     *   model's server does not offer this
     */
    async getSlots(id) {
        try {
            return parseSlots(await this._requestJson(
                'GET', `/upstream/${encodeURIComponent(id)}/slots`));
        } catch (e) {
            if (e.kind === ErrorKind.HTTP || e.kind === ErrorKind.INVALID)
                return null;
            throw e;
        }
    }

    /**
     * @param {string} id - model id
     * @returns {Promise<void>}
     */
    async unloadModel(id) {
        await this._request(
            'POST', `/api/models/unload/${encodeURIComponent(id)}`);
    }

    /** @returns {Promise<void>} */
    async unloadAll() {
        try {
            await this._request('POST', '/api/models/unload');
        } catch (e) {
            // Older servers only know the legacy endpoint.
            if (e.kind !== ErrorKind.HTTP)
                throw e;
            await this._request('GET', '/unload');
        }
    }

    /**
     * Subscribe to live model state changes.
     *
     * @param {object} handlers - callbacks
     * @param {Function} handlers.onOpen - the stream is established
     * @param {Function} handlers.onModels - called with the full model list
     * @param {Function} [handlers.onRequests] - called with each change to
     *   the requests in flight, see parseInflightEvent()
     * @param {Function} [handlers.onFinished] - called with the id of each
     *   request that finished, once its statistics are recorded
     * @param {Function} handlers.onClosed - called once with an ApiError, or
     *   null if the stream was closed through the returned handle
     * @returns {{close: Function}}
     */
    openEventStream({onOpen, onModels, onRequests, onFinished, onClosed}) {
        const parser = new SseParser();
        const onLine = line => {
            const payload = parser.feed(line);
            // Log lines dominate the stream on older servers; skip them cheaply.
            if (!payload?.includes('"modelStatus"') &&
                !payload?.includes('"inflight"') &&
                !payload?.includes('"activity"'))
                return;
            try {
                const event = JSON.parse(payload);
                if (event.type === 'modelStatus') {
                    const models = JSON.parse(event.data);
                    onModels?.(models.map(normalizeEventModel));
                } else if (event.type === 'inflight') {
                    const change = parseInflightEvent(JSON.parse(event.data));
                    if (change)
                        onRequests?.(change);
                } else if (event.type === 'activity') {
                    const id = JSON.parse(event.data)?.id;
                    if (id !== undefined && id !== null)
                        onFinished?.(String(id));
                }
            } catch (e) {
                console.warn(`llama-swap: ignoring malformed event: ${e.message}`);
            }
        };
        return this._openLines(
            '/api/events', 'text/event-stream', {onOpen, onLine, onClosed});
    }

    /**
     * Follow what a model's server logs, starting with its recent history.
     * Logs can hold parts of prompts: do not keep or repeat them.
     *
     * @param {string} id - model id
     * @param {object} handlers - callbacks
     * @param {Function} handlers.onLine - called with each line
     * @param {Function} handlers.onClosed - as for openEventStream()
     * @returns {{close: Function}}
     */
    openLogStream(id, {onLine, onClosed}) {
        return this._openLines(
            `/logs/stream/${encodeURIComponent(id)}`, 'text/plain', {onLine, onClosed});
    }

    /**
     * Read an endless response line by line.
     *
     * @param {string} path - path below the server address
     * @param {string} accept - media type to ask for
     * @param {object} handlers - `onOpen`, `onLine` and `onClosed`
     * @returns {{close: Function}}
     */
    _openLines(path, accept, {onOpen, onLine, onClosed}) {
        const operation = this._track();
        let stream = null;
        let finished = false;
        let closedByUs = false;

        const finish = error => {
            if (finished)
                return;
            finished = true;
            this._operations.delete(operation);
            stream?.close_async(GLib.PRIORITY_DEFAULT, null, null);
            onClosed?.(closedByUs ? null : error);
        };
        const handle = {
            close: () => {
                closedByUs = true;
                operation.cancel();
            },
        };

        let message;
        try {
            message = this._newMessage('GET', path);
        } catch (e) {
            // Report asynchronously so callers always get their handle first.
            Promise.resolve().then(() => finish(e));
            return handle;
        }
        message.request_headers.append('Accept', accept);

        const decoder = new TextDecoder();
        const readNext = () => {
            stream.read_line_async(
                GLib.PRIORITY_DEFAULT, operation, (source, result) => {
                    let line;
                    try {
                        // Not the UTF-8 variant, which fails on logs that
                        // cut a character in half.
                        [line] = source.read_line_finish(result);
                    } catch (e) {
                        finish(wrapError(e));
                        return;
                    }
                    if (line === null) {
                        finish(new ApiError(ErrorKind.UNREACHABLE,
                            'The server closed the stream'));
                        return;
                    }
                    onLine(decoder.decode(line));
                    readNext();
                });
        };

        this._longSession.send_async(
            message, GLib.PRIORITY_DEFAULT, operation,
            (session, result) => {
                try {
                    stream = new Gio.DataInputStream({
                        base_stream: session.send_finish(result),
                        close_base_stream: true,
                    });
                    this._checkStatus(message);
                    onOpen?.();
                    readNext();
                } catch (e) {
                    finish(wrapError(e));
                }
            });

        return handle;
    }
}
