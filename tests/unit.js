// SPDX-License-Identifier: GPL-3.0-or-later
//
// Unit tests for the pure helpers. Run with: gjs -m tests/unit.js

import GLib from 'gi://GLib';
import System from 'system';

import * as Util from '../lib/util.js';
import {parseActivity, parseInflightEvent, parseSlots} from '../lib/client.js';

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

// displayName
check('no alias shows the id', Util.displayName('qwen3.6-35b', {}), 'qwen3.6-35b');
check('alias replaces the id', Util.displayName('qwen3.6-35b', {'qwen3.6-35b': 'Qwen'}), 'Qwen');
check('blank alias is ignored', Util.displayName('m', {m: '   '}), 'm');
check('missing alias table', Util.displayName('m', undefined), 'm');
check('filter matches the alias', Util.matchesFilter({id: 'qwen3.6-35b', label: 'Daily Driver'}, 'driver'), true);
check('filter still matches the id', Util.matchesFilter({id: 'qwen3.6-35b', label: 'Daily Driver'}, 'qwen'), true);
check('name order follows the alias',
    Util.sortModels([{id: 'a', label: 'Zed', state: 'stopped'}, {id: 'z', label: 'Alpha', state: 'stopped'}], {order: 'name'}).map(m => m.id),
    ['z', 'a']);

// parseConfigModels
{
    const config = [
        'apiKeys:',
        '  - secret',
        'models:',
        '  # a comment',
        '  "qwen3.6-35b":',
        '    proxy: "http://127.0.0.1:5804"',
        '    cmd: |',
        '      llama-server --port 5804',
        '      --ctx-size 65536 --mmproj /m/proj.gguf',
        "  'lfm3:1.7b':",
        '    cmd: flm serve --port ${PORT}',
        '  plain: {cmd: "x --embedding"}',
        'routing:',
        '  router: {}',
    ].join('\n');
    const blocks = Util.parseConfigModels(config);
    check('model ids are found', [...blocks.keys()], ['qwen3.6-35b', 'lfm3:1.7b', 'plain']);
    check('a block holds its command', blocks.get('qwen3.6-35b').includes('--ctx-size 65536'), true);
    check('blocks do not leak into each other', blocks.get('qwen3.6-35b').includes('flm'), false);
    check('other sections are ignored', [...blocks.values()].some(b => b.includes('secret')), false);
    check('inline entries are kept', blocks.get('plain').includes('--embedding'), true);
    check('empty text is tolerated', Util.parseConfigModels('').size, 0);
    check('no models section', Util.parseConfigModels('a:\n  b: 1\n').size, 0);

    // guessDetails
    check('projector means vision, with context',
        Util.guessDetails('qwen3.6-35b', blocks.get('qwen3.6-35b')),
        {traits: ['vision'], contextLength: 65536});
    check('nothing to go on', Util.guessDetails('lfm3:1.7b', blocks.get('lfm3:1.7b')),
        {traits: [], contextLength: 0});
    check('embedding flag', Util.guessDetails('plain', blocks.get('plain')).traits, ['embeddings']);
}
check('speech from the name', Util.guessDetails('kokoro').traits, ['speech']);
check('image from the health check',
    Util.guessDetails('krea2_cpp', 'checkEndpoint: /sdcpp/v1/capabilities').traits, ['image']);
check('image from the name', Util.guessDetails('comfyui_auto').traits, ['image']);
check('transcription from the command',
    Util.guessDetails('stt', 'cmd: whisper-server --port 1').traits, ['transcription']);
check('reranker beats embeddings',
    Util.guessDetails('gte', 'cmd: llama-server --embedding --pooling rank').traits, ['reranker']);
check('embedding models get no other badge',
    Util.guessDetails('nomic-embed', 'cmd: llama-server --mmproj x').traits, ['embeddings']);
check('tts as a word only', Util.guessDetails('gutts-7b').traits, []);
check('tts as a word', Util.guessDetails('my-tts').traits, ['speech']);
check('short context flag', Util.guessDetails('m', 'cmd: llama-server -c 8192').contextLength, 8192);
check('context is per slot',
    Util.guessDetails('m', 'cmd: llama-server --ctx-size 131072 --parallel 2').contextLength, 65536);
check('ordinary chat model', Util.guessDetails('qwen3.5:4b', 'cmd: llama-server --jinja').traits, []);

// resolveDetails
check('manual choice is final',
    Util.resolveDetails({traits: ['tools'], contextLength: 100}, {manual: ['speech'], hint: {traits: ['image']}}),
    {traits: ['speech'], contextLength: 100, source: 'manual'});
check('manual can mean no badges',
    Util.resolveDetails({traits: ['tools']}, {manual: []}).traits, []);
check('reported beats a guess',
    Util.resolveDetails({traits: ['tools'], contextLength: 0}, {hint: {traits: ['image'], contextLength: 4096}}),
    {traits: ['tools'], contextLength: 4096, source: 'reported'});
check('a guess is the fallback',
    Util.resolveDetails({traits: [], contextLength: 0}, {hint: {traits: ['image'], contextLength: 0}}),
    {traits: ['image'], contextLength: 0, source: 'guessed'});
check('nothing known', Util.resolveDetails({}).source, 'none');
check('manual order is normalised',
    Util.resolveDetails({}, {manual: ['reranker', 'tools', 'bogus']}).traits, ['tools', 'reranker']);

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

// parseInflightEvent
{
    const raw = {
        id: 7, model: 'm1', method: 'POST', req_path: '/v1/chat/completions',
        req_headers: {}, resp_headers: {}, elapsed_ms: 0,
    };
    check('empty snapshot', parseInflightEvent({operation: 'snapshot'}, 1000),
        {operation: 'snapshot', requests: []});
    check('upsert is normalised', parseInflightEvent({operation: 'upsert', request: raw}, 1000),
        {
            operation: 'upsert',
            request: {
                id: '7', model: 'm1', method: 'POST', path: '/v1/chat/completions',
                responding: false, startedAt: 1000,
            },
        });
    const answering = parseInflightEvent({
        operation: 'snapshot',
        requests: [{...raw, resp_headers: {'Content-Type': 'text/event-stream'}, elapsed_ms: 4200}, null],
    }, 10000);
    check('snapshot drops junk', answering.requests.length, 1);
    check('response headers mean answering', answering.requests[0].responding, true);
    check('start is measured on our clock', answering.requests[0].startedAt, 5800);
    check('removal', parseInflightEvent({operation: 'remove', id: 7}), {operation: 'remove', id: '7'});
    check('removal without id is ignored', parseInflightEvent({operation: 'remove'}), null);
    check('unknown operations are ignored', parseInflightEvent({operation: 'other'}), null);
}

// parseActivity
check('activity rates', parseActivity({
    id: 46, model: 'm1', tokens: {tokens_per_second: 12.6, prompt_per_second: 98.7},
}), {id: '46', model: 'm1', genRate: 12.6, promptRate: 98.7});
check('cut-short request has no rates', parseActivity({
    id: 20, model: 'm1', tokens: {tokens_per_second: 0, prompt_per_second: -1},
}), {id: '20', model: 'm1', genRate: 0, promptRate: 0});
check('activity without id', parseActivity({model: 'm1'}), null);

// parseSlots
check('llama-server slots', parseSlots([{
    id: 0, is_processing: true, n_prompt_tokens: 84778, n_prompt_tokens_cache: 78128,
    n_prompt_tokens_processed: 703, next_token: [{n_decoded: 5948}],
}]), [{processing: true, decoded: 5948, promptTokens: 84778, promptCached: 78128, promptProcessed: 703}]);
check('older next_token object', parseSlots([{is_processing: false, next_token: {n_decoded: 3}}])[0].decoded, 3);
check('other servers are not slots', parseSlots({status: 'ok'}), null);
check('empty slots are not slots', parseSlots([]), null);
check('objects without is_processing are not slots', parseSlots([{id: 0}]), null);

// summarizeSlots
const slotOf = (processing, decoded, promptTokens = 0, promptCached = 0, promptProcessed = 0) =>
    ({processing, decoded, promptTokens, promptCached, promptProcessed});
check('idle slots', Util.summarizeSlots([slotOf(false, 0)]), null);
check('generating slots add up', Util.summarizeSlots([slotOf(true, 10), slotOf(true, 5), slotOf(false, 99)]),
    {phase: 'generating', decoded: 15});
check('reading prompt', Util.summarizeSlots([slotOf(true, 0, 1000, 200, 400)]),
    {phase: 'prompt', promptTokens: 1000, promptDone: 600});
check('generation wins over a prompt being read',
    Util.summarizeSlots([slotOf(true, 0, 1000, 0, 0), slotOf(true, 7)]).phase, 'generating');
check('prompt progress never passes the prompt',
    Util.summarizeSlots([slotOf(true, 0, 100, 90, 50)]).promptDone, 100);

// LiveTracker
{
    const gen = decoded => ({phase: 'generating', decoded});
    const tracker = new Util.LiveTracker();
    check('rate is unknown at first', tracker.update(gen(100), 0), {phase: 'generating', rate: null});
    check('rate after a second', tracker.update(gen(112), 1000).rate, 12);
    check('rate over the window', tracker.update(gen(136), 3000).rate, 12);
    check('old samples fall out', tracker.update(gen(236), 8000).rate, 20);
    check('a new answer starts over', tracker.update(gen(5), 9000).rate, null);
    check('idle resets', tracker.update(null, 10000), null);

    const prompt = promptDone => ({phase: 'prompt', promptTokens: 1000, promptDone});
    const reading = new Util.LiveTracker();
    check('estimate from known prompt rate', reading.update(prompt(200), 0, 100),
        {phase: 'prompt', progress: 0.2, finishAt: 8000});
    check('no estimate without any rate',
        new Util.LiveTracker().update(prompt(200), 0).finishAt, null);
    check('unchanged count keeps the estimate', reading.update(prompt(200), 1000, 100).finishAt, 9000);
    // Moved 400 tokens in 2 s: 200 tokens/s, 400 left from t=2 s.
    check('own pace replaces known rate', reading.update(prompt(600), 2000, 100),
        {phase: 'prompt', progress: 0.6, finishAt: 4000});
    check('estimate holds between batches', reading.update(prompt(600), 3000, 100).finishAt, 4000);
    check('unknown prompt size',
        new Util.LiveTracker().update({phase: 'prompt', promptTokens: 0, promptDone: 0}, 0),
        {phase: 'prompt', progress: null, finishAt: null});
}

print(`${count - failures}/${count} unit checks passed`);
System.exit(failures ? 1 : 0);
