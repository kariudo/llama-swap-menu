// SPDX-License-Identifier: GPL-3.0-or-later

import js from '@eslint/js';
import globals from 'globals';

export default [
    {ignores: ['build/', 'node_modules/']},
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2024,
            sourceType: 'module',
            globals: {
                ...globals.es2024,
                console: 'readonly',
                TextDecoder: 'readonly',
                TextEncoder: 'readonly',
                // GJS
                print: 'readonly',
                printerr: 'readonly',
                // GNOME Shell
                global: 'readonly',
            },
        },
        rules: {
            'no-unused-vars': ['error', {
                argsIgnorePattern: '^_',
                varsIgnorePattern: '^_',
                caughtErrors: 'none',
            }],
            'eqeqeq': ['error', 'always'],
            'no-var': 'error',
            'prefer-const': 'error',
            'no-await-in-loop': 'warn',
            'curly': ['error', 'multi-or-nest', 'consistent'],
        },
    },
];
