// SPDX-License-Identifier: GPL-3.0-or-later
//
// Educated guesses about what models can do, read from the llama-swap
// configuration file when it is on this machine. They fill the gap for
// models the server reports nothing about, and are never more than hints.

import Gio from 'gi://Gio';

import {Emitter, guessDetails, parseConfigModels} from './util.js';

/**
 * Signals:
 *  - `changed`: the hints were re-read
 */
export class ConfigHints extends Emitter {
    constructor() {
        super();
        this._path = null;
        this._blocks = new Map();
        this._cache = new Map();
        this._monitor = null;
        this._cancellable = null;
    }

    /**
     * Read (and keep watching) a configuration file.
     *
     * @param {string|null} path - absolute path, or null to forget it
     */
    setPath(path) {
        if (path === this._path)
            return;
        this._teardown();
        this._path = path || null;
        this._apply(new Map());
        if (!this._path)
            return;

        this._cancellable = new Gio.Cancellable();
        const file = Gio.File.new_for_path(this._path);
        try {
            this._monitor = file.monitor_file(Gio.FileMonitorFlags.NONE, this._cancellable);
            this._monitor.connect('changed', (_monitor, _file, _other, event) => {
                if (event === Gio.FileMonitorEvent.CHANGES_DONE_HINT ||
                    event === Gio.FileMonitorEvent.CREATED ||
                    event === Gio.FileMonitorEvent.DELETED)
                    this._read(file);
            });
        } catch (e) {
            console.debug(`llama-swap: cannot watch the configuration file: ${e.message}`);
        }
        this._read(file);
    }

    _read(file) {
        const cancellable = this._cancellable;
        file.load_contents_async(cancellable, (source, result) => {
            let blocks = new Map();
            try {
                const [, bytes] = source.load_contents_finish(result);
                // The file also holds API keys; only the model blocks are
                // kept, and nothing from it is ever logged.
                blocks = parseConfigModels(new TextDecoder().decode(bytes));
            } catch (e) {
                if (e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                    return;
            }
            if (cancellable === this._cancellable)
                this._apply(blocks);
        });
    }

    _apply(blocks) {
        this._blocks = blocks;
        this._cache.clear();
        this.emit('changed');
    }

    /**
     * @param {string} id - model id
     * @returns {{traits: string[], contextLength: number}} a guess; from the
     *   model's name alone when the configuration says nothing about it
     */
    get(id) {
        let hint = this._cache.get(id);
        if (!hint) {
            hint = guessDetails(id, this._blocks.get(id) ?? '');
            this._cache.set(id, hint);
        }
        return hint;
    }

    _teardown() {
        this._cancellable?.cancel();
        this._cancellable = null;
        this._monitor?.cancel();
        this._monitor = null;
    }

    destroy() {
        this._teardown();
        this.disconnectAll();
    }
}
