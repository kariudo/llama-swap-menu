// SPDX-License-Identifier: GPL-3.0-or-later
//
// Unit tests for the pure helpers. Run with: gjs -m tests/unit.js

import GLib from 'gi://GLib';
import System from 'system';

import * as Util from '../lib/util.js';

let failures = 0;
let count = 0;

function check(name, actual, expected) {
    count++;
    const a = JSON.stringify(actual);
    const e = JSON.stringify(expected);
    if (a === e)
        return;
    failures++;
    printerr(`FAIL ${name}\n  expected ${e}\n  actual   ${a}`);
}

function throws(name, fn) {
    count++;
    try {
        fn();
    } catch {
        return;
    }
    failures++;
    printerr(`FAIL ${name}: expected an exception`);
}

// truncateLabel
check('short text is untouched', Util.truncateLabel('gemma', 12), 'gemma');
check('exact length is untouched', Util.truncateLabel('abcdefghijkl', 12), 'abcdefghijkl');
check('long text is cut', Util.truncateLabel('qwen3-coder-30b', 12), 'qwen3-coder…');
check('separators before the ellipsis are dropped',
    Util.truncateLabel('llama-3.3-70b', 6), 'llama…');
check('result never exceeds the limit',
    [...Util.truncateLabel('abcdefghijklmnop', 8)].length, 8);
check('counts characters, not UTF-16 units',
    Util.truncateLabel('\u{1F999}\u{1F999}\u{1F999}\u{1F999}', 3), '\u{1F999}\u{1F999}…');
check('tiny limits are clamped', Util.truncateLabel('abcdef', 0), 'a…');
check('null is tolerated', Util.truncateLabel(null, 5), '');

// panelLabel
check('no models, no label', Util.panelLabel([], 12), '');
check('single model', Util.panelLabel(['gemma'], 12), 'gemma');
check('several models get a counter',
    Util.panelLabel(['qwen3-coder-30b', 'embed', 'x'], 12), 'qwen3-coder… +2');

// normalizeBaseUrl
check('plain url', Util.normalizeBaseUrl('http://127.0.0.1:8080'), 'http://127.0.0.1:8080');
check('trailing slashes are removed',
    Util.normalizeBaseUrl(' https://llm.example.org/swap// '), 'https://llm.example.org/swap');
check('scheme is required', Util.normalizeBaseUrl('localhost:8080'), null);
check('other schemes are rejected', Util.normalizeBaseUrl('ftp://host'), null);
check('empty is rejected', Util.normalizeBaseUrl(''), null);
check('spaces are rejected', Util.normalizeBaseUrl('http://ho st'), null);

// expandPath
check('tilde expands', Util.expandPath('~/x/y.yaml'),
    GLib.build_filenamev([GLib.get_home_dir(), 'x', 'y.yaml']));
check('absolute paths are kept', Util.expandPath(' /etc/llama-swap.yaml '), '/etc/llama-swap.yaml');

// buildEditorArgv
check('placeholder is substituted',
    Util.buildEditorArgv('code --wait %f', '/tmp/a b.yaml'), ['code', '--wait', '/tmp/a b.yaml']);
check('file is appended without a placeholder',
    Util.buildEditorArgv('gnome-text-editor', '/tmp/c.yaml'), ['gnome-text-editor', '/tmp/c.yaml']);
check('quoting is honoured',
    Util.buildEditorArgv('ptyxis -- sh -c "nvim %f"', '/c.yaml'),
    ['ptyxis', '--', 'sh', '-c', 'nvim /c.yaml']);
throws('empty command is rejected', () => Util.buildEditorArgv('  ', '/c.yaml'));
throws('unbalanced quotes are rejected', () => Util.buildEditorArgv('vim "', '/c.yaml'));

// backoffDelay
check('backoff grows', [0, 1, 2, 3, 4, 5, 99].map(Util.backoffDelay), [1, 2, 5, 10, 30, 30, 30]);

// sortModels
const models = [
    {id: 'zeta', state: 'stopped'},
    {id: 'alpha', state: 'stopped'},
    {id: 'model-10', state: 'ready'},
    {id: 'model-9', state: 'stopped'},
];
const ids = list => list.map(m => m.id);
check('server order is kept',
    ids(Util.sortModels(models)), ['zeta', 'alpha', 'model-10', 'model-9']);
check('name order is natural',
    ids(Util.sortModels(models, {order: 'name'})), ['alpha', 'model-9', 'model-10', 'zeta']);
check('running first',
    ids(Util.sortModels(models, {order: 'running-first'})), ['model-10', 'alpha', 'model-9', 'zeta']);
check('pinned models lead',
    ids(Util.sortModels(models, {order: 'name', pinned: ['zeta', 'model-9']})),
    ['model-9', 'zeta', 'alpha', 'model-10']);
check('input is not mutated', ids(models), ['zeta', 'alpha', 'model-10', 'model-9']);

// matchesFilter
check('empty filter matches', Util.matchesFilter({id: 'a'}, '  '), true);
check('filter is case-insensitive', Util.matchesFilter({id: 'Qwen3-Coder'}, 'CODER'), true);
check('filter looks at the name', Util.matchesFilter({id: 'a', name: 'Alpha 7B'}, '7b'), true);
check('filter rejects', Util.matchesFilter({id: 'a', name: ''}, 'z'), false);

// coarseDuration
check('seconds', Util.coarseDuration(59_999), {value: 59, unit: 'seconds'});
check('minutes', Util.coarseDuration(14 * 60_000 + 5), {value: 14, unit: 'minutes'});
check('hours', Util.coarseDuration(3 * 3_600_000), {value: 3, unit: 'hours'});
check('days', Util.coarseDuration(50 * 3_600_000), {value: 2, unit: 'days'});
check('negative is clamped', Util.coarseDuration(-5), {value: 0, unit: 'seconds'});

// modelTraits
check('no information, no traits', Util.modelTraits({id: 'plain'}), []);
check('tool calling', Util.modelTraits({capabilities: {function_calling: true}}), ['tools']);
check('vision is image input with text output',
    Util.modelTraits({architecture: {input_modalities: ['text', 'image'], output_modalities: ['text']}}),
    ['vision']);
check('image generation',
    Util.modelTraits({capabilities: {image_generation: true}, architecture: {output_modalities: ['image']}}),
    ['image']);
check('image-to-image is not vision',
    Util.modelTraits({capabilities: {image_to_image: true}, architecture: {input_modalities: ['image'], output_modalities: ['image']}}),
    ['image']);
check('speech', Util.modelTraits({capabilities: {audio_speech: true}}), ['speech']);
check('transcription from modalities',
    Util.modelTraits({architecture: {input_modalities: ['audio'], output_modalities: ['text']}}),
    ['transcription']);
check('embeddings and reranker',
    Util.modelTraits({capabilities: {embeddings: true, reranker: true}}), ['embeddings', 'reranker']);
check('traits keep a stable order',
    Util.modelTraits({capabilities: {reranker: true, function_calling: true}}), ['tools', 'reranker']);
check('null entry is tolerated', Util.modelTraits(null), []);

// formatContextLength
check('unknown context', Util.formatContextLength(0), '');
check('small context', Util.formatContextLength(512), '512');
check('8K context', Util.formatContextLength(8192), '8K');
check('128K context', Util.formatContextLength(131072), '128K');
check('1M context', Util.formatContextLength(1048576), '1M');
check('missing context', Util.formatContextLength(undefined), '');

// SseParser
{
    const parser = new Util.SseParser();
    check('event line is ignored', parser.feed('event:message'), null);
    check('data is buffered', parser.feed('data:{"a":1}'), null);
    check('blank line dispatches', parser.feed(''), '{"a":1}');
    check('nothing pending', parser.feed(''), null);
    parser.feed('data: one');
    parser.feed(': comment');
    parser.feed('data: two');
    check('multi-line data is joined', parser.feed(''), 'one\ntwo');
}

// Emitter
{
    const emitter = new Util.Emitter();
    const seen = [];
    const id = emitter.connect('ping', value => seen.push(value));
    emitter.connect('other', () => seen.push('wrong'));
    emitter.emit('ping', 1);
    emitter.disconnect(id);
    emitter.emit('ping', 2);
    check('emitter delivers and disconnects', seen, [1]);
}

print(`${count - failures}/${count} unit checks passed`);
System.exit(failures ? 1 : 0);
