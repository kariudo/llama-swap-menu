// SPDX-License-Identifier: GPL-3.0-or-later
//
// Keeps the API key in the keyring (via libsecret) instead of GSettings,
// where it would sit in dconf as plain text.

import Secret from 'gi://Secret?version=1';

const SCHEMA = new Secret.Schema(
    'org.gnome.shell.extensions.llama-swap',
    Secret.SchemaFlags.NONE,
    {purpose: Secret.SchemaAttributeType.STRING});

const ATTRIBUTES = {purpose: 'api-key'};

/**
 * @param {Gio.Cancellable} [cancellable] - cancellable
 * @returns {Promise<string>} the stored key, or an empty string
 */
export function lookupApiKey(cancellable = null) {
    return new Promise((resolve, reject) => {
        Secret.password_lookup(SCHEMA, ATTRIBUTES, cancellable, (_source, result) => {
            try {
                resolve(Secret.password_lookup_finish(result) ?? '');
            } catch (e) {
                reject(e);
            }
        });
    });
}

/**
 * Store the key; an empty key removes it.
 *
 * @param {string} key - the API key
 * @returns {Promise<void>}
 */
export function storeApiKey(key) {
    return new Promise((resolve, reject) => {
        if (!key) {
            Secret.password_clear(SCHEMA, ATTRIBUTES, null, (_source, result) => {
                try {
                    Secret.password_clear_finish(result);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
            return;
        }

        Secret.password_store(
            SCHEMA, ATTRIBUTES, Secret.COLLECTION_DEFAULT,
            'llama-swap API key', key, null, (_source, result) => {
                try {
                    Secret.password_store_finish(result);
                    resolve();
                } catch (e) {
                    reject(e);
                }
            });
    });
}
