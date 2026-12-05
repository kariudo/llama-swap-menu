// SPDX-License-Identifier: GPL-3.0-or-later
//
// Unit tests for the pure helpers. Run with: gjs -m tests/unit.js

import GLib from 'gi://GLib';
import System from 'system';

import * as Util from '../lib/util.js';
import {parseActivity, parseInflightEvent, parseSlots} from '../lib/client.js';
import {parseExecStart} from '../lib/service.js';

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

// Settings helpers, against a stand-in for Gio.Settings
const fakeSettings = values => ({
    get_string: key => values[key] ?? '',
    get_int: key => values[key] ?? 0,
    get_boolean: key => values[key] ?? false,
});
check('connection config from settings', Util.connectionConfig(fakeSettings({
    'server-url': 'http://host:8080/', 'request-timeout': 15, 'tls-verify': true,
}), 'k'), {baseUrl: 'http://host:8080', apiKey: 'k', timeout: 15, tlsVerify: true});
check('invalid address gives no base url',
    Util.connectionConfig(fakeSettings({'server-url': 'nope'}), '').baseUrl, null);
check('config path falls back to the default',
    Util.configPath(fakeSettings({})), Util.defaultConfigPath());
check('config path expands ~',
    Util.configPath(fakeSettings({'config-path': '~/c.yaml'})),
    GLib.build_filenamev([GLib.get_home_dir(), 'c.yaml']));
check('no live sampling by default', Util.wantsLiveSampling(fakeSettings({})), false);
check('live speed samples', Util.wantsLiveSampling(fakeSettings({'panel-speed': 'live'})), true);
check('prompt percent samples',
    Util.wantsLiveSampling(fakeSettings({'panel-prompt-percent': true})), true);
check('server host drops scheme and slash', Util.serverHost('https://a.b:1/'), 'a.b:1');
check('server host of nothing', Util.serverHost(null), '');

// parseExecStart
check('listen and config', parseExecStart(
    ['/usr/bin/llama-swap', '--config', '/etc/ls.yaml', '--listen', ':9000']),
{serverUrl: 'http://127.0.0.1:9000', configPath: '/etc/ls.yaml'});
check('inline values and tls', parseExecStart(
    ['llama-swap', '--listen=0.0.0.0:8443', '--tls-cert-file=/c.pem']),
{serverUrl: 'https://127.0.0.1:8443', configPath: null});
check('any IPv6 address becomes loopback',
    parseExecStart(['llama-swap', '-listen', '[::]:8080']).serverUrl, 'http://[::1]:8080');
check('no listen option', parseExecStart(['llama-swap', '--watch-config']),
    {serverUrl: null, configPath: null});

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
    id: 0, id_task: 42765, is_processing: true, n_prompt_tokens: 84778, n_prompt_tokens_cache: 78128,
    n_prompt_tokens_processed: 703, next_token: [{n_decoded: 5948}],
}]), [{
    processing: true, task: 42765, decoded: 5948,
    promptTokens: 84778, promptCached: 78128, promptProcessed: 703,
}]);
check('idle slot task', parseSlots([{is_processing: false, id_task: -1}])[0].task, null);
check('tasks name the requests worked on', Util.summarizeSlots([
    {processing: true, task: 7, decoded: 3}, {processing: true, task: 9, decoded: 0},
]).tasks, '7,9');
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
    {phase: 'prompt', promptNew: 800, promptDone: 400});
// Seen on llama-server: a short prompt counts as processed at once.
check('cached prompt with a few new tokens',
    Util.summarizeSlots([slotOf(true, 0, 40842, 40505, 337)]),
    {phase: 'prompt', promptNew: 337, promptDone: 337});
check('generation wins over a prompt being read',
    Util.summarizeSlots([slotOf(true, 0, 1000, 0, 0), slotOf(true, 7)]).phase, 'generating');
check('cache larger than the prompt',
    Util.summarizeSlots([slotOf(true, 0, 100, 150, 0)]).promptNew, 0);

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

    const prompt = (promptDone, promptNew = 1000) => ({phase: 'prompt', promptNew, promptDone});
    // Single batch: the count is complete at once, so the known pace decides.
    const quick = new Util.LiveTracker();
    check('estimate from known prompt rate', quick.update(prompt(1000), 5000, {promptRate: 100}),
        {phase: 'prompt', startAt: 5000, finishAt: 15000, measured: false, min: 0, max: 0.5});
    check('estimate holds while the count stands', quick.update(prompt(1000), 7000, {promptRate: 100}).finishAt, 15000);
    check('no estimate without any rate',
        new Util.LiveTracker().update(prompt(1000), 0).finishAt, null);
    check('no estimate with nothing new to read',
        new Util.LiveTracker().update(prompt(0, 0), 0, {promptRate: 100}).finishAt, null);

    // Several batches of 200: steps at 2 s and 4 s give 100 tokens/s. The
    // batch queued at 4 s runs from 400, so 600 are left from then.
    const long = new Util.LiveTracker();
    long.update(prompt(200), 1000, {promptRate: 50});
    long.update(prompt(400), 2000, {promptRate: 50});
    check('one step still uses the known pace', long.update(prompt(400), 3000, {promptRate: 50}).finishAt, 21000);
    check('two steps measure the pace', long.update(prompt(600), 4000, {promptRate: 50}),
        {phase: 'prompt', startAt: 0, finishAt: 10000, measured: true, min: 0.4, max: 0.6});

    // The known pace was far too quick: it said done by 2.5 s, but the
    // count shows only 400 of 1000 queued, so the guess stops there. The
    // count then says 6 s in all; the bar carries on from 40%.
    const slower = new Util.LiveTracker();
    slower.update(prompt(200), 0, {promptRate: 400});
    check('guess stops at the batch being read',
        Util.promptProgress(slower.update(prompt(400), 2000, {promptRate: 400}), 2400).progress, 0.4);
    const moved = slower.update(prompt(600), 3000, {promptRate: 400});
    check('slower pace keeps progress', Util.promptProgress(moved, 3000).progress, 0.4);
    check('and finishes at the measured end', moved.finishAt, 6000);
    check('later samples keep it moving',
        Util.promptProgress(slower.update(prompt(600), 3500, {promptRate: 400}), 3500).progress, 0.5);

    // The prompt began when its request arrived, not when first sampled.
    check('request start anchors the estimate',
        new Util.LiveTracker().update(prompt(1000), 5000, {promptRate: 100, startHint: 3500}),
        {phase: 'prompt', startAt: 3500, finishAt: 13500, measured: false, min: 0, max: 0.5});
    check('a start hint from the future is ignored',
        new Util.LiveTracker().update(prompt(1000), 5000, {promptRate: 100, startHint: 9000}).startAt,
        5000);
    // A queued request arrived long ago, but its prompt only began once the
    // answer before it ended, after the last sample of that.
    const queued = new Util.LiveTracker();
    queued.update(gen(50), 1000);
    check('previous answer bounds the start',
        queued.update(prompt(1000), 3000, {promptRate: 100, startHint: 0}).startAt, 1000);

    // Read from 1 s, still reading at 2 s, answering at 4 s: it ended near
    // 3 s, so 1000 tokens took 2 s.
    const watched = new Util.LiveTracker();
    watched.update(prompt(1000), 2000, {startHint: 1000});
    check('no pace while still reading', watched.observedPromptRate, null);
    watched.update(gen(10), 4000);
    check('pace of a finished prompt is observed', watched.observedPromptRate, 500);
    watched.update(gen(30), 5000);
    check('observed pace is reported once', watched.observedPromptRate, null);

    check('a pace seen here may fill the bar',
        Util.promptProgress(new Util.LiveTracker().update(prompt(1000), 0,
            {promptRate: 100, trusted: true}), 8000).progress, 0.8);

    // A long prompt read in batches of 1000 out of 10000, at a pace that
    // varies. However the estimate swings, the bar stays between the batch
    // done and the batch being read, and only moves forwards.
    const big = new Util.LiveTracker();
    let shown = 0;
    let bounded = true;
    let forwards = true;
    for (const [time, value] of [[0, 1000], [8000, 2000], [11000, 3000], [25000, 4000],
        [27000, 5000], [40000, 6000], [41000, 7000], [60000, 8000]]) {
        for (const at of [time, time + 500, time + 900]) {
            const live = big.update(prompt(value, 10000), at, {promptRate: 2000});
            const {progress} = Util.promptProgress(live, at);
            if (live.measured && (progress < (value - 1000) / 10000 - 1e-9 || progress > value / 10000 + 1e-9))
                bounded = false;
            if (progress < shown - 1e-9)
                forwards = false;
            shown = progress;
        }
    }
    check('long prompt stays within its batches', bounded, true);
    check('long prompt only moves forwards', forwards, true);

    // Seen on llama-server: an agent's next request starts before a sample
    // catches the answer to the last one. A new task is a new prompt.
    const agent = new Util.LiveTracker();
    const task = (promptDone, promptNew, tasks) => ({phase: 'prompt', promptNew, promptDone, tasks});
    agent.update(task(0, 1000, '1'), 0, {promptRate: 100, trusted: true});
    const nearlyDone = agent.update(task(1000, 1000, '1'), 9500, {promptRate: 100, trusted: true});
    check('first prompt nearly read', Util.promptProgress(nearlyDone, 9500).progress, 0.95);
    const next = agent.update(task(0, 2000, '2'), 11000, {promptRate: 100, trusted: true});
    check('next request starts afresh', Util.promptProgress(next, 11000).progress, 0);
    check('from the last sample of the one before', next.startAt, 9500);
    check('no pace taken from a prompt whose end was not seen', agent.observedPromptRate, null);

    // Watching began half-way: the start is placed where that pace puts it.
    // At 100 tokens/s with 600 done when the batch at 52 s began: 46 s.
    const late = new Util.LiveTracker();
    late.update(prompt(500), 50000);
    late.update(prompt(600), 51000);
    check('late start is backdated', late.update(prompt(700), 52000).startAt, 46000);
}

// promptProgress
check('no estimate, no progress',
    Util.promptProgress({phase: 'prompt', startAt: 0, finishAt: null}, 0), null);
check('not reading', Util.promptProgress({phase: 'generating', rate: 3}, 0), null);
const est = (min, max) => ({phase: 'prompt', startAt: 0, finishAt: 10000, min, max});
check('half-way', Util.promptProgress(est(0, 0.99), 5000), {progress: 0.5, left: 5000, total: 10000});
check('overdue stops at its limit', Util.promptProgress(est(0, 0.99), 12000),
    {progress: 0.99, left: 0, total: 10000});
check('never past the batch being read', Util.promptProgress(est(0.2, 0.3), 8000).progress, 0.3);
check('never behind what is done', Util.promptProgress(est(0.6, 0.8), 1000).progress, 0.6);

print(`${count - failures}/${count} unit checks passed`);
System.exit(failures ? 1 : 0);
