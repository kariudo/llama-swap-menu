// SPDX-License-Identifier: GPL-3.0-or-later
//
// Remembers what models can do between sessions. llama-swap only learns
// this when a model is first loaded and forgets it when it restarts, so
// without a memory of our own the badges would vanish after every reboot.

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';

const FORMAT_VERSION = 1;

export class DetailsCache {
    /**
     * @param {string} name - directory name below the user cache directory
     */
    constructor(name) {
        this._file = Gio.File.new_for_path(GLib.build_filenamev(
            [GLib.get_user_cache_dir(), name, 'model-details.json']));
        this._servers = {};
        this._writing = false;
        this._dirty = false;
    }

    /**
     * Read the cache from disk. A missing or damaged file is an empty cache.
     *
     * @param {Gio.Cancellable} [cancellable] - cancellable
     */
    async load(cancellable = null) {
        try {
            const [contents] = await new Promise((resolve, reject) => {
                this._file.load_contents_async(cancellable, (file, result) => {
                    try {
                        const [, bytes] = file.load_contents_finish(result);
                        resolve([bytes]);
                    } catch (e) {
                        reject(e);
                    }
                });
            });
            const data = JSON.parse(new TextDecoder().decode(contents));
            if (data?.version === FORMAT_VERSION && typeof data.servers === 'object')
                this._servers = data.servers ?? {};
        } catch (e) {
            if (!e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.NOT_FOUND) &&
                !e.matches?.(Gio.IOErrorEnum, Gio.IOErrorEnum.CANCELLED))
                console.debug(`llama-swap: ignoring the model details cache: ${e.message}`);
        }
    }

    /**
     * @param {string} server - server address
     * @returns {object} model id to `{traits, contextLength}`
     */
    get(server) {
        return this._servers[server] ?? {};
    }

    /**
     * Replace what is known about one server and write it out.
     *
     * @param {string} server - server address
     * @param {object} details - model id to `{traits, contextLength}`
     */
    set(server, details) {
        this._servers[server] = details;
        this._dirty = true;
        this._write();
    }

    _write() {
        // One write at a time; a change during a write triggers another.
        if (this._writing)
            return;
        this._writing = true;
        this._dirty = false;

        const bytes = new GLib.Bytes(new TextEncoder().encode(JSON.stringify({
            version: FORMAT_VERSION,
            servers: this._servers,
        })));
        const done = () => {
            this._writing = false;
            if (this._dirty)
                this._write();
        };

        const replace = () => {
            this._file.replace_contents_bytes_async(
                bytes, null, false, Gio.FileCreateFlags.REPLACE_DESTINATION, null,
                (file, result) => {
                    try {
                        file.replace_contents_finish(result);
                    } catch (e) {
                        console.debug(`llama-swap: cannot write the model details cache: ${e.message}`);
                    }
                    done();
                });
        };

        // Our directory sits directly in the user cache directory, so one
        // level is all there is to create.
        this._file.get_parent().make_directory_async(
            GLib.PRIORITY_DEFAULT, null, (directory, result) => {
                try {
                    directory.make_directory_finish(result);
                } catch (e) {
                    if (!e.matches(Gio.IOErrorEnum, Gio.IOErrorEnum.EXISTS)) {
                        console.debug(`llama-swap: cannot create the cache directory: ${e.message}`);
                        done();
                        return;
                    }
                }
                replace();
            });
    }
}
