'use strict';
// Sends requests as clients do and checks the answers. Run with: npm test (Node.js 18 or later)
const test = require('node:test');
const assert = require('node:assert');
const woopsa = require('../index');

const Types = woopsa.Types;
let base, server, city = 'Geneva', count = 0, flag = false;

test.before(async () => {
    const root = new Types.WoopsaObject('');
    root.addProperty(new Types.WoopsaProperty('City', 'Text', () => city, (value) => { city = value; }));
    root.addProperty(new Types.WoopsaProperty('Count', 'Integer', () => count, (value) => { count = value; }));
    root.addProperty(new Types.WoopsaProperty('Flag', 'Logical', () => flag, (value) => { flag = value; }));
    root.addProperty(new Types.WoopsaProperty('Fixed', 'Real', () => 1));
    root.addMethod(new Types.WoopsaMethod('Fail', 'Text', () => { throw new Error('broken\nür'); }));
    await new Promise((resolve) => {
        server = new woopsa.Server(root, { port: 0, bodyLimit: '1mb', listenCallback: resolve }).httpServer;
    });
    base = `http://127.0.0.1:${server.address().port}/woopsa`;
});
// The subscription service checks for unused channels with a timer that never ends
test.after(() => { server.closeAllConnections(); server.close(); setImmediate(() => process.exit()); });

async function post(path, form) {
    const response = await fetch(base + path, { method: 'POST', body: new URLSearchParams(form) });
    return { status: response.status, body: await response.json() };
}
const multi = async (requests) => (await post('/invoke/MultiRequest', { Requests: JSON.stringify(requests) })).body.Value;
const service = async (method, form) => post('/invoke/SubscriptionService/' + method, form);
const wait = async (channel, last) => service('WaitNotification', { SubscriptionChannel: channel, LastNotificationId: last });
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function subscribe(queueSize, ...paths) {
    const channel = (await service('CreateSubscriptionChannel', { NotificationQueueSize: queueSize })).body.Value;
    const ids = [];
    for (const path of paths)
        ids.push((await service('RegisterSubscription', {
            SubscriptionChannel: channel, PropertyLink: path, MonitorInterval: 0.01, PublishInterval: 0.01
        })).body.Value);
    await sleep(100);
    return { channel, ids };
}

test('meta is available with and without a trailing slash', async () => {
    for (const path of ['/meta', '/meta/'])
        assert.strictEqual((await (await fetch(base + path)).json()).Properties.length, 4);
});

test('errors are complete', async () => {
    const readOnly = await post('/write/Fixed', { value: 2 });
    assert.strictEqual(readOnly.status, 400);
    assert.match(readOnly.body.Message, /read-only property Fixed/);
    const missing = await post('/write/Count', { other: 1 });
    assert.strictEqual(missing.body.Type, 'WoopsaInvalidOperationException');
    const failed = await post('/invoke/Fail', {});
    assert.deepStrictEqual([failed.status, failed.body], [500, { Type: 'Error', Message: 'broken\nür', Error: true }]);
});

test('large values are accepted up to the limit', async () => {
    const text = 'x'.repeat(300000);
    assert.strictEqual((await post('/write/City', { value: text })).body.Value, text);
    await post('/write/City', { value: 'Geneva' });
});

test('MultiRequest answers each request on its own', async () => {
    const results = await multi([
        { Id: 7, Verb: 'read', Path: '/Missing' },
        { Id: 8, Verb: 'write', Path: '/Flag', Value: true },
        { Id: 9, Verb: 'invoke', Path: '/Fail', Arguments: {} },
        { Id: 10, Verb: 'read', Path: '/City' },
        { Id: 11, Verb: 'meta', Path: '/' }
    ]);
    assert.deepStrictEqual(results.map((result) => result.Id), [7, 8, 9, 10, 11]);
    assert.strictEqual(results[0].Result.Type, 'WoopsaNotFoundException');
    assert.strictEqual(results[1].Result.Value, true);
    assert.strictEqual(results[2].Result.Error, true);
    assert.strictEqual(results[3].Result.Value, 'Geneva');
    assert.strictEqual(results[4].Result.Properties.length, 4);
    assert.deepStrictEqual(await multi([]), []);
});

test('WaitNotification answers at once, on a change and after the timeout', async () => {
    const { channel } = await subscribe(100, '/Count');
    const first = (await wait(channel, 0)).body.Value;
    assert.strictEqual(first.length, 1);
    const pending = wait(channel, first[0].Id);
    await sleep(200);
    await post('/write/Count', { value: 5 });
    const second = (await pending).body.Value;
    assert.deepStrictEqual(second.map((n) => n.Value.Value), [5]);
    assert.deepStrictEqual((await wait(channel, second[0].Id)).body.Value, []);
});

test('an id that was not delivered acknowledges nothing', async () => {
    const { channel } = await subscribe(100, '/City');
    assert.strictEqual((await wait(channel, 900)).body.Value.length, 1);
    assert.strictEqual((await wait(channel, 900)).body.Value.length, 1);
});

test('a lost notification is an error until it is acknowledged', async () => {
    const { channel } = await subscribe(1, '/Count');
    assert.strictEqual((await wait(channel, 0)).body.Value.length, 1);
    await post('/write/Count', { value: 100 });
    await sleep(100);
    const lost = await wait(channel, 1);
    assert.deepStrictEqual([lost.status, lost.body.Type], [500, 'WoopsaNotificationsLostException']);
    assert.deepStrictEqual((await wait(channel, 0)).body.Value.map((n) => n.Value.Value), [100]);
});

test('unregistering removes the notifications of the subscription', async () => {
    const { channel, ids } = await subscribe(100, '/Count', '/City');
    await service('UnregisterSubscription', { SubscriptionChannel: channel, SubscriptionId: ids[0] });
    assert.deepStrictEqual((await wait(channel, 0)).body.Value.map((n) => n.SubscriptionId), [ids[1]]);
});
