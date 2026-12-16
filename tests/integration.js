// SPDX-License-Identifier: GPL-3.0-or-later
//
// End-to-end test of the client and monitor against a real llama-swap
// started on a spare port with stand-in upstreams.
//
// Run with: gjs -m tests/integration.js   (needs llama-swap and python3)

import Gio from 'gi://Gio';
import GLib from 'gi://GLib';
import Soup from 'gi://Soup?version=3.0';
import System from 'system';

import {ErrorKind, LlamaSwapClient} from '../lib/client.js';
import {ConnectionState, Monitor} from '../lib/monitor.js';
import {promptProgress} from '../lib/util.js';

const PORT = 19937;
const API_KEY = 'integration-test-key';
const BASE_URL = `http://127.0.0.1:${PORT}`;

const here = GLib.path_get_dirname(
    GLib.filename_from_uri(import.meta.url)[0]);
const upstream = GLib.build_filenamev([here, 'fixtures', 'fake-upstream.py']);

let failures = 0;
let count = 0;

function check(name, condition, detail = '') {
    count++;
    if (condition)
        return;
    failures++;
    printerr(`FAIL ${name} ${detail}`);
}

function sleep(ms) {
    return new Promise(resolve => GLib.timeout_add(GLib.PRIORITY_DEFAULT, ms, () => {
        resolve();
        return GLib.SOURCE_REMOVE;
    }));
}

async function waitFor(name, predicate, timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (Date.now() < deadline) {
        if (predicate())
            return true;
        // eslint-disable-next-line no-await-in-loop
        await sleep(50);
    }
    check(name, false, '(timed out)');
    return false;
}

function startServer(dir) {
    const config = GLib.build_filenamev([dir, 'config.yaml']);
    GLib.file_set_contents(config, `
healthCheckTimeout: 30
startPort: ${PORT + 10}
apiKeys:
  - ${API_KEY}
models:
  slow-model:
    cmd: python3 ${upstream} \${PORT} 2
    name: "Slow Model"
  quick-model:
    cmd: python3 ${upstream} \${PORT}
  no-root-model:
    cmd: python3 ${upstream} \${PORT} 0 404
  speech-model:
    cmd: python3 ${upstream} \${PORT} 0 404 tts
  comfy-model:
    cmd: python3 ${upstream} \${PORT} 0 200 comfy
  sd-model:
    cmd: python3 ${upstream} \${PORT} 0 200 sd
  strict-model:
    cmd: python3 ${upstream} \${PORT} 0 200 strict
  broken-model:
    cmd: python3 -c "import sys; sys.exit(3)" \${PORT}
`);
    return Gio.Subprocess.new(
        ['llama-swap', '-config', config, '-listen', `127.0.0.1:${PORT}`],
        Gio.SubprocessFlags.STDOUT_SILENCE | Gio.SubprocessFlags.STDERR_SILENCE);
}

/**
 * Send a completion request that the model takes a while to answer.
 *
 * @param {string} model - model id
 * @param {number} delay - seconds the upstream waits before answering
 * @returns {Promise<void>} settles once the answer is in
 */
function slowRequest(model, delay) {
    const session = new Soup.Session({timeout: 0});
    const message = Soup.Message.new('POST', `${BASE_URL}/v1/chat/completions`);
    message.request_headers.append('Authorization', `Bearer ${API_KEY}`);
    message.set_request_body_from_bytes('application/json',
        new GLib.Bytes(new TextEncoder().encode(JSON.stringify({model, delay}))));
    return new Promise(resolve => session.send_and_read_async(
        message, GLib.PRIORITY_DEFAULT, null, (source, result) => {
            try {
                source.send_and_read_finish(result);
            } catch {
                // the checks below notice a request that went wrong
            }
            resolve();
        }));
}

async function testClient() {
    const client = new LlamaSwapClient();

    client.configure({baseUrl: BASE_URL, apiKey: '', timeout: 5});
    let error = null;
    await client.getModels().catch(e => (error = e));
    check('missing key is reported as unauthorized',
        error?.kind === ErrorKind.UNAUTHORIZED, `(${error?.kind})`);

    client.configure({baseUrl: 'http://127.0.0.1:1', apiKey: API_KEY, timeout: 5});
    error = null;
    await client.getModels().catch(e => (error = e));
    check('closed port is reported as unreachable',
        error?.kind === ErrorKind.UNREACHABLE, `(${error?.kind})`);

    client.configure({baseUrl: null});
    error = null;
    await client.getModels().catch(e => (error = e));
    check('missing address is reported',
        error?.kind === ErrorKind.NOT_CONFIGURED, `(${error?.kind})`);

    client.configure({baseUrl: BASE_URL, apiKey: API_KEY, timeout: 5});
    const version = await client.getVersion();
    check('version is reported', /^v?\d/u.test(version ?? ''), `(${version})`);

    const models = await client.getModels();
    check('all models are listed', models.length === 8, `(${models.length})`);
    check('models start stopped', models.every(m => m.state === 'stopped'));
    check('names are carried over',
        models.find(m => m.id === 'slow-model')?.name === 'Slow Model');

    error = null;
    await client.loadModel('no-such-model').catch(e => (error = e));
    check('loading an unknown model fails', error?.kind === ErrorKind.HTTP, `(${error?.kind})`);

    client.destroy();
}

async function testMonitor(useEvents) {
    const mode = useEvents ? 'events' : 'polling';
    const client = new LlamaSwapClient();
    client.configure({baseUrl: BASE_URL, apiKey: API_KEY, timeout: 5});
    const monitor = new Monitor(client);
    monitor.configure({useEvents, pollInterval: 1});

    const ready = [];
    const failed = [];
    monitor.connect('model-ready', model => ready.push(model.id));
    monitor.connect('load-failed', id => failed.push(id));

    monitor.start();
    await waitFor(`${mode}: connects`,
        () => monitor.connection === ConnectionState.CONNECTED);
    check(`${mode}: version known`, Boolean(monitor.version));
    check(`${mode}: models known`, monitor.models.length === 8);
    if (useEvents)
        await waitFor(`${mode}: stream opens`, () => monitor.liveUpdates);
    else
        check(`${mode}: no stream`, !monitor.liveUpdates);

    const state = id => monitor.models.find(m => m.id === id)?.state;

    const loading = monitor.loadModel('slow-model');
    check(`${mode}: load is pending at once`, monitor.isLoadPending('slow-model'));
    await waitFor(`${mode}: starting state is seen`, () => state('slow-model') === 'starting');
    await loading;
    await waitFor(`${mode}: ready state is seen`, () => state('slow-model') === 'ready');
    check(`${mode}: pending flag is cleared`, !monitor.isLoadPending('slow-model'));
    check(`${mode}: ready signal fired once`, ready.join() === 'slow-model', `(${ready})`);
    check(`${mode}: active models`, monitor.activeModels.map(m => m.id).join() === 'slow-model');

    await monitor.unloadModel('slow-model');
    await waitFor(`${mode}: unload is seen`, () => state('slow-model') === 'stopped');

    await monitor.loadModel('broken-model');
    check(`${mode}: failed load is reported`, failed.join() === 'broken-model', `(${failed})`);

    // Cancelling a load part-way through.
    const cancelled = monitor.loadModel('slow-model');
    await waitFor(`${mode}: second load starts`, () => state('slow-model') === 'starting');
    await monitor.unloadModel('slow-model');
    await cancelled;
    await waitFor(`${mode}: cancelled load ends stopped`, () => state('slow-model') === 'stopped');
    check(`${mode}: cancelling is not a failure`, failed.join() === 'broken-model', `(${failed})`);

    // A healthy server that has nothing to show at "/".
    await monitor.loadModel('no-root-model');
    await waitFor(`${mode}: model without a root page is ready`,
        () => state('no-root-model') === 'ready');
    check(`${mode}: an upstream 404 is not a failed load`,
        failed.join() === 'broken-model', `(${failed})`);
    await monitor.unloadModel('no-root-model');
    await waitFor(`${mode}: model without a root page unloads`,
        () => state('no-root-model') === 'stopped');

    // Backends llama-swap cannot read are asked directly, once they are up.
    const traits = id => monitor.models.find(m => m.id === id)?.traits.join();
    for (const [id, expected] of [
        ['speech-model', 'speech'], ['comfy-model', 'image'], ['sd-model', 'image'],
    ]) {
        // eslint-disable-next-line no-await-in-loop
        await monitor.loadModel(id);
        // eslint-disable-next-line no-await-in-loop
        await waitFor(`${mode}: ${id} is recognised`, () => traits(id) === expected);
        // eslint-disable-next-line no-await-in-loop
        await monitor.unloadModel(id);
        // eslint-disable-next-line no-await-in-loop
        await waitFor(`${mode}: ${id} unloads`, () => state(id) === 'stopped');
        check(`${mode}: ${id} keeps its badge when stopped`, traits(id) === expected, `(${traits(id)})`);
    }
    await monitor.loadModel('strict-model');
    await waitFor(`${mode}: unknown backend is ready`, () => state('strict-model') === 'ready');
    await sleep(3500);
    check(`${mode}: unknown backend gets no badge`, traits('strict-model') === '', `(${traits('strict-model')})`);
    check(`${mode}: probing does not restart or fail anything`,
        failed.join() === 'broken-model' && state('strict-model') === 'ready', `(${failed})`);
    await monitor.unloadModel('strict-model');
    await waitFor(`${mode}: unknown backend unloads`, () => state('strict-model') === 'stopped');

    await monitor.loadModel('quick-model');
    await waitFor(`${mode}: quick model ready`, () => state('quick-model') === 'ready');

    // Requests in flight, live progress and token rates need the stream.
    const inflight = () => monitor.requestsFor('quick-model');
    const live = () => monitor.liveFor('quick-model');
    let activitySignals = 0;
    monitor.connect('activity-changed', () => activitySignals++);
    monitor.setLiveWatch(true);
    const answered = Promise.all([
        slowRequest('quick-model', 10),
        slowRequest('quick-model', 10),
    ]);
    if (useEvents) {
        await waitFor(`${mode}: requests in flight are reported`,
            () => monitor.requestsSupported && inflight().length === 2);
        check(`${mode}: requests belong to their model`,
            inflight().every(r => r.path === '/v1/chat/completions' && r.method === 'POST'),
            `(${JSON.stringify(inflight())})`);
        check(`${mode}: start times are recent`,
            inflight().every(r => Math.abs(Date.now() - r.startedAt) < 2000));
        check(`${mode}: other models have no requests`,
            monitor.requestsFor('slow-model').length === 0);

        // The stand-in reads its 1000-token prompt (200 cached) for 4 s in
        // batches of 200, then generates 20 tokens/s per request.
        // How far along it is comes from its log, cached tokens included.
        const progress = () => promptProgress(live(), Date.now());
        const seen = new Set();
        const seenId = monitor.connect('activity-changed', () => {
            if (progress())
                seen.add(progress().progress);
        });
        await waitFor(`${mode}: prompt gets a time estimate`, () => progress()?.left > 0);
        check(`${mode}: time left is plausible`, progress()?.left < 2500,
            `(${JSON.stringify(live())})`);
        await waitFor(`${mode}: generation rate is sampled`,
            () => live()?.phase === 'generating' && live().rate > 0);
        monitor.disconnect(seenId);
        check(`${mode}: progress is what the server logged`,
            [...seen].join() === '0.4,0.6,0.8', `(${[...seen]})`);
        await sleep(1500);
        check(`${mode}: generation rate adds up both requests`,
            live()?.rate > 30 && live()?.rate < 50, `(${JSON.stringify(live())})`);

        await answered;
        await waitFor(`${mode}: finished requests are removed`, () => inflight().length === 0);
        await waitFor(`${mode}: live progress ends with the requests`, () => live() === null);
        await waitFor(`${mode}: finished request rates are picked up`,
            () => monitor.rateFor('quick-model')?.genRate === 20);
        check(`${mode}: prompt rate is picked up`,
            monitor.rateFor('quick-model')?.promptRate === 400,
            `(${JSON.stringify(monitor.rateFor('quick-model'))})`);
        check(`${mode}: activity is signalled`, activitySignals >= 6, `(${activitySignals})`);

        // After reconnecting, rates are looked up for running models.
        monitor.restart();
        await waitFor(`${mode}: rates are known again after reconnecting`,
            () => monitor.rateFor('quick-model')?.genRate === 20);

        // With the menu closed, the top bar can still ask for live speed;
        // it is sampled only while requests are in flight.
        monitor.setLiveWatch(false);
        monitor.setBackgroundSampling(1);
        await waitFor(`${mode}: connected again`, () => monitor.requestsSupported);
        check(`${mode}: nothing sampled while idle`, live() === null);
        const background = slowRequest('quick-model', 5);
        await waitFor(`${mode}: background sampling sees generation`,
            () => live()?.phase === 'generating' && live().rate > 0);
        await background;
        await waitFor(`${mode}: background sampling stops with the requests`,
            () => inflight().length === 0 && live() === null);
        monitor.setBackgroundSampling(0);
    } else {
        await answered;
        check(`${mode}: no activity reporting`,
            !monitor.requestsSupported && activitySignals === 0 &&
            live() === null && monitor.rateFor('quick-model') === null);
    }
    monitor.setLiveWatch(false);

    await monitor.unloadAll();
    await waitFor(`${mode}: unload all`, () => monitor.activeModels.length === 0);

    monitor.destroy();
    check(`${mode}: stopped monitor is disabled`,
        monitor.connection === ConnectionState.DISABLED);
    check(`${mode}: stopped monitor forgets requests`, !monitor.requestsSupported);
    client.destroy();
}

async function testReconnect() {
    const client = new LlamaSwapClient();
    client.configure({baseUrl: 'http://127.0.0.1:1', apiKey: API_KEY, timeout: 2});
    const monitor = new Monitor(client);
    monitor.configure({useEvents: true, pollInterval: 1});
    monitor.start();
    await waitFor('unreachable server is noticed',
        () => monitor.connection === ConnectionState.UNREACHABLE);
    check('an error message is kept', Boolean(monitor.error));

    client.configure({baseUrl: BASE_URL, apiKey: 'wrong', timeout: 2});
    monitor.restart();
    await waitFor('wrong key is noticed',
        () => monitor.connection === ConnectionState.UNAUTHORIZED);

    client.configure({baseUrl: BASE_URL, apiKey: API_KEY, timeout: 2});
    monitor.restart();
    await waitFor('recovers after reconfiguring',
        () => monitor.connection === ConnectionState.CONNECTED);
    monitor.destroy();
    client.destroy();
}

const loop = new GLib.MainLoop(null, false);
const dir = GLib.dir_make_tmp('llama-swap-test-XXXXXX');
const server = startServer(dir);

(async () => {
    try {
        await sleep(1500);
        await testClient();
        await testMonitor(true);
        await testMonitor(false);
        await testReconnect();
    } catch (e) {
        failures++;
        printerr(`ERROR ${e.message}\n${e.stack}`);
    } finally {
        server.force_exit();
        GLib.spawn_command_line_sync(`rm -rf ${GLib.shell_quote(dir)}`);
        loop.quit();
    }
})();

loop.run();
print(`${count - failures}/${count} integration checks passed`);
System.exit(failures ? 1 : 0);
