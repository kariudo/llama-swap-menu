// SPDX-License-Identifier: GPL-3.0-or-later
//
// Keeps the API key in the keyring (via libsecret) instead of GSettings,
// where it would sit in dconf as plain text.

import Secret from 'gi://Secret?version=1';

// Built on first use, not at import time: extensions may not create
// library objects while they are being initialised.
let schema = null;
function getSchema() {
    schema ??= new Secret.Schema(
        'org.gnome.shell.extensions.llama-swap-menu',
        Secret.SchemaFlags.NONE,
        {purpose: Secret.SchemaAttributeType.STRING});
    return schema;
}

const ATTRIBUTES = {purpose: 'api-key'};

function getService(cancellable) {
    return new Promise((resolve, reject) => {
        Secret.Service.get(Secret.ServiceFlags.NONE, cancellable, (_source, result) => {
            try {
                resolve(Secret.Service.get_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });
}

/**
 * Read the stored key.
 *
 * Without `unlock` this never prompts: a key that sits in a locked keyring
 * is reported as `locked` instead. That is what the extension wants at
 * login, when the keyring may not be open yet.
 *
 * @param {object} [options] - lookup options
 * @param {boolean} [options.unlock] - ask the user to unlock if needed
 * @param {Gio.Cancellable} [options.cancellable] - cancellable
 * @returns {Promise<{key: string, locked: boolean}>}
 */
export async function lookupApiKey({unlock = false, cancellable = null} = {}) {
    const result = await searchApiKey(unlock, cancellable);
    if (!result.stale)
        return result;

    // The daemon has forgotten our session, so the secret could not be
    // sent. libsecret shares one connection per process and never notices
    // this; in the shell that connection lives for the whole login. Drop
    // it, so the next lookup opens a new session, and try once more.
    Secret.Service.disconnect();
    const retry = await searchApiKey(unlock, cancellable);
    if (retry.stale)
        throw new Error('the secret service did not return the stored key');
    return retry;
}

async function searchApiKey(unlock, cancellable) {
    const service = await getService(cancellable);

    let flags = Secret.SearchFlags.LOAD_SECRETS;
    if (unlock)
        flags |= Secret.SearchFlags.UNLOCK;

    const items = await new Promise((resolve, reject) => {
        service.search(getSchema(), ATTRIBUTES, flags, cancellable, (source, result) => {
            try {
                resolve(source.search_finish(result));
            } catch (e) {
                reject(e);
            }
        });
    });

    const [item] = items;
    if (!item)
        return {key: '', locked: false};
    if (item.locked)
        return {key: '', locked: true};

    // An unlocked item always has a secret; none means loading it failed.
    const secret = item.get_secret();
    if (!secret)
        return {key: '', locked: false, stale: true};
    return {key: secret.get_text() ?? '', locked: false};
}

/**
 * Call back whenever the default keyring is unlocked.
 *
 * @param {Function} onUnlocked - called without arguments
 * @param {Gio.Cancellable} [cancellable] - cancellable
 * @returns {Promise<{stop: Function}>}
 */
export async function watchKeyring(onUnlocked, cancellable = null) {
    const service = await getService(cancellable);
    const collection = await new Promise((resolve, reject) => {
        Secret.Collection.for_alias(
            service, Secret.COLLECTION_DEFAULT, Secret.CollectionFlags.NONE,
            cancellable, (_source, result) => {
                try {
                    resolve(Secret.Collection.for_alias_finish(result));
                } catch (e) {
                    reject(e);
                }
            });
    });
    if (!collection)
        return {stop: () => {}};

    const id = collection.connect('notify::locked', () => {
        if (!collection.locked)
            onUnlocked();
    });
    return {stop: () => collection.disconnect(id)};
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
            Secret.password_clear(getSchema(), ATTRIBUTES, null, (_source, result) => {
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
            getSchema(), ATTRIBUTES, Secret.COLLECTION_DEFAULT,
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
