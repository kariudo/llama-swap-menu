// SPDX-License-Identifier: GPL-3.0-or-later
//
// Shell dialog that asks for the API key when the server demands one.

import Clutter from 'gi://Clutter';
import GObject from 'gi://GObject';
import St from 'gi://St';

import * as Dialog from 'resource:///org/gnome/shell/ui/dialog.js';
import * as ModalDialog from 'resource:///org/gnome/shell/ui/modalDialog.js';
import * as ShellEntry from 'resource:///org/gnome/shell/ui/shellEntry.js';
import {wiggle} from 'resource:///org/gnome/shell/misc/animationUtils.js';
import {gettext as _} from 'resource:///org/gnome/shell/extensions/extension.js';

export const ApiKeyDialog = GObject.registerClass(
class LlamaSwapApiKeyDialog extends ModalDialog.ModalDialog {
    /**
     * @param {object} params - dialog parameters
     * @param {string} params.server - address shown to the user
     * @param {Function} params.onSubmit - async; receives the key and
     *   rejects with a user-presentable message when it cannot be used
     */
    _init({server, onSubmit}) {
        super._init({styleClass: 'prompt-dialog', destroyOnClose: true});

        this._onSubmit = onSubmit;
        this._busy = false;
        this._gone = false;
        this.connect('destroy', () => (this._gone = true));

        this.contentLayout.add_child(new Dialog.MessageDialogContent({
            title: _('API Key Required'),
            // Translators: %s is a server address such as 127.0.0.1:8080
            description: _('llama-swap at %s needs an API key. It is stored in your keyring.').format(server),
        }));

        this._entry = new St.PasswordEntry({
            style_class: 'prompt-dialog-password-entry',
            hint_text: _('API key'),
            can_focus: true,
            x_expand: true,
        });
        ShellEntry.addContextMenu(this._entry);
        this._entry.clutter_text.connect('activate', () => this._submit());
        this._entry.clutter_text.connect('text-changed', () => {
            this._error.visible = false;
            this._syncButtons();
        });
        this.contentLayout.add_child(this._entry);

        this._error = new St.Label({
            style_class: 'prompt-dialog-error-label',
            visible: false,
        });
        this._error.clutter_text.line_wrap = true;
        this.contentLayout.add_child(this._error);

        this.addButton({
            label: _('Cancel'),
            action: () => this.close(),
            key: Clutter.KEY_Escape,
        });
        this._saveButton = this.addButton({
            label: _('Save'),
            action: () => this._submit(),
            default: true,
        });

        this.setInitialKeyFocus(this._entry);
        this._syncButtons();
    }

    _syncButtons() {
        const usable = !this._busy && this._entry.text.trim() !== '';
        this._saveButton.reactive = usable;
        this._saveButton.can_focus = usable;
        this._entry.reactive = !this._busy;
        this._entry.clutter_text.editable = !this._busy;
    }

    async _submit() {
        const key = this._entry.text.trim();
        if (this._busy || !key)
            return;

        this._busy = true;
        this._syncButtons();
        try {
            await this._onSubmit(key);
            if (!this._gone)
                this.close();
        } catch (e) {
            if (this._gone)
                return;
            this._busy = false;
            this._syncButtons();
            this._error.text = e.message;
            this._error.visible = true;
            wiggle(this._entry);
            this._entry.grab_key_focus();
        }
    }
});
