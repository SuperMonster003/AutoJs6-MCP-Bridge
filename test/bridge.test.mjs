import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { once } from 'node:events';
import { test } from 'node:test';
import { Bridge } from '../dist/index.js';

const TOKEN = 'c'.repeat(48);

/**
 * A tiny Streamable HTTP MCP server: JSON responses, 202 for notifications, 405 for GET and DELETE.
 * Each initialize opens session-N; `restart()` forgets all sessions like a restarted listener, which
 * then answers 404 "Session not found" for them; `failInitialize(status)` refuses new sessions.
 */
async function fakePhone({ status = 200, protocol = 'echo', resetFirst = 0, listChanged = false } = {}) {
    const requests = [];
    const sessions = new Set();
    let sessionCount = 0;
    let initializeStatus = 200;
    let resets = 0;
    const server = createServer((req, res) => {
        if (resets < resetFirst) {
            resets += 1;
            req.socket.destroy();
            return;
        }
        let body = '';
        req.on('data', chunk => {
            body += chunk;
        });
        req.on('end', () => {
            requests.push({ method: req.method, headers: req.headers, body: body ? JSON.parse(body) : undefined });
            if (req.method !== 'POST') {
                res.writeHead(405).end();
                return;
            }
            if (status !== 200) {
                res.writeHead(status, { 'Content-Type': 'text/plain' }).end('Unauthorized');
                return;
            }
            const message = JSON.parse(body);
            const session = req.headers['mcp-session-id'];
            if (message.method === 'initialize') {
                if (initializeStatus !== 200) {
                    res.writeHead(initializeStatus, { 'Content-Type': 'text/plain' }).end('Service Unavailable');
                    return;
                }
            } else if (session !== undefined && !sessions.has(session)) {
                res.writeHead(404, { 'Content-Type': 'application/json' }).end(
                    JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32001, message: 'Session not found' } })
                );
                return;
            }
            if (message.id === undefined) {
                res.writeHead(202).end();
                return;
            }
            const headers = { 'Content-Type': 'application/json' };
            let result;
            if (message.method === 'initialize') {
                sessionCount += 1;
                headers['Mcp-Session-Id'] = `session-${sessionCount}`;
                sessions.add(headers['Mcp-Session-Id']);
                result = {
                    protocolVersion: protocol === 'echo' ? message.params.protocolVersion : protocol,
                    capabilities: listChanged ? { tools: { listChanged: true }, prompts: { listChanged: true }, resources: {} } : { tools: {} },
                    serverInfo: { name: 'fake-phone', version: '0' }
                };
            } else {
                if (session !== undefined) headers['Mcp-Session-Id'] = session;
                result = { content: [{ type: 'text', text: `${message.method} ok` }] };
            }
            res.writeHead(200, headers).end(JSON.stringify({ jsonrpc: '2.0', id: message.id, result }));
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const url = new URL(`http://127.0.0.1:${server.address().port}/mcp`);
    return {
        url,
        requests,
        restart: () => sessions.clear(),
        failInitialize: code => {
            initializeStatus = code;
        },
        close: () => new Promise(resolve => server.close(resolve))
    };
}

function harness(url, extra = {}) {
    const input = new PassThrough();
    const output = new PassThrough();
    const logs = [];
    const bridge = new Bridge({ url, token: TOKEN, input, output, log: line => logs.push(line), ...extra });
    let buffer = '';
    const pending = [];
    const waiting = [];
    output.on('data', chunk => {
        buffer += chunk;
        let index;
        while ((index = buffer.indexOf('\n')) >= 0) {
            const line = buffer.slice(0, index);
            buffer = buffer.slice(index + 1);
            const message = JSON.parse(line);
            const resolve = waiting.shift();
            if (resolve) resolve(message);
            else pending.push(message);
        }
    });
    const next = () => (pending.length ? Promise.resolve(pending.shift()) : new Promise(resolve => waiting.push(resolve)));
    const send = message => input.write(`${JSON.stringify(message)}\n`);
    return { bridge, input, send, next, logs, pending };
}

const initialize = (id, protocolVersion = '2025-06-18') => ({
    jsonrpc: '2.0',
    id,
    method: 'initialize',
    params: { protocolVersion, capabilities: {}, clientInfo: { name: 'bridge-test', version: '1' } }
});

test('messages pass through both ways with the token, the session id and the negotiated protocol header', { timeout: 15000 }, async () => {
    const phone = await fakePhone();
    const { bridge, send, next, input } = harness(phone.url);
    await bridge.start();
    send(initialize(1));
    const reply = await next();
    assert.equal(reply.id, 1);
    assert.equal(reply.result.protocolVersion, '2025-06-18');
    assert.equal(bridge.sessionId, 'session-1');
    assert.equal(bridge.protocolVersion, '2025-06-18');
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'device_info', arguments: {} } });
    const call = await next();
    assert.equal(call.result.content[0].text, 'tools/call ok');
    const posts = phone.requests.filter(r => r.method === 'POST');
    assert.equal(posts.length, 3);
    for (const request of posts) {
        assert.equal(request.headers.authorization, `Bearer ${TOKEN}`);
    }
    assert.equal(posts[2].headers['mcp-session-id'], 'session-1');
    assert.equal(posts[2].headers['mcp-protocol-version'], '2025-06-18');
    input.end();
    await bridge.done;
    await phone.close();
});

test('--protocol rewrites the requested version and the negotiated one is kept for later requests', { timeout: 15000 }, async () => {
    const phone = await fakePhone({ protocol: '2025-03-26' });
    const { bridge, send, next, logs, input } = harness(phone.url, { protocol: '2025-03-26' });
    await bridge.start();
    send(initialize(7, '2025-11-25'));
    const reply = await next();
    assert.equal(reply.result.protocolVersion, '2025-03-26');
    assert.equal(phone.requests[0].body.params.protocolVersion, '2025-03-26');
    assert.ok(logs.some(line => /2025-03-26 instead of 2025-11-25/.test(line)));
    send({ jsonrpc: '2.0', id: 8, method: 'tools/list' });
    await next();
    assert.equal(phone.requests.at(-1).headers['mcp-protocol-version'], '2025-03-26');
    input.end();
    await bridge.done;
    await phone.close();
});

test('a rejected token becomes a readable JSON-RPC error for the client', { timeout: 15000 }, async () => {
    const phone = await fakePhone({ status: 401 });
    const { bridge, send, next, input } = harness(phone.url);
    await bridge.start();
    send(initialize(3));
    const reply = await next();
    assert.equal(reply.id, 3);
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /401 Unauthorized .*AUTOJS6_MCP_TOKEN/);
    input.end();
    await bridge.done;
    await phone.close();
});

test('a phone that is not listening is reported with the adb forward hint', { timeout: 15000 }, async () => {
    const phone = await fakePhone();
    const url = phone.url;
    await phone.close();
    const { bridge, send, next, input } = harness(url);
    await bridge.start();
    send({ jsonrpc: '2.0', id: 4, method: 'ping' });
    const reply = await next();
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /connection refused.*adb forward/);
    input.end();
    await bridge.done;
});

test('closing the client side ends the bridge and terminates the session', { timeout: 15000 }, async () => {
    const phone = await fakePhone();
    const { bridge, send, next, input } = harness(phone.url);
    await bridge.start();
    send(initialize(5));
    await next();
    input.end();
    await bridge.done;
    assert.ok(phone.requests.some(r => r.method === 'DELETE' && r.headers['mcp-session-id'] === 'session-1'));
    await phone.close();
});

test('initialize is retried while the listener is still coming up, later requests are not', { timeout: 15000 }, async () => {
    const phone = await fakePhone({ resetFirst: 2 });
    const { bridge, send, next, logs, input } = harness(phone.url);
    await bridge.start();
    send(initialize(9));
    const reply = await next();
    assert.equal(reply.id, 9);
    assert.ok(reply.result, JSON.stringify(reply));
    assert.equal(logs.filter(line => /initialize attempt \d failed/.test(line)).length, 2);
    input.end();
    await bridge.done;
    await phone.close();
});

test('a request other than initialize is not retried after a reset', { timeout: 15000 }, async () => {
    const phone = await fakePhone({ resetFirst: 1 });
    const { bridge, send, next, input } = harness(phone.url);
    await bridge.start();
    send({ jsonrpc: '2.0', id: 10, method: 'ping' });
    const reply = await next();
    assert.equal(reply.error.code, -32000);
    assert.match(reply.error.message, /reset/);
    input.end();
    await bridge.done;
    await phone.close();
});

test('a session that ended on the phone is opened again with the client initialize, once for concurrent requests', { timeout: 15000 }, async () => {
    const phone = await fakePhone({ listChanged: true });
    const { bridge, send, next, logs, pending, input } = harness(phone.url);
    await bridge.start();
    send(initialize(1, '2025-11-25'));
    await next();
    send({ jsonrpc: '2.0', method: 'notifications/initialized' });
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    assert.equal((await next()).id, 2);
    assert.equal(bridge.sessionId, 'session-1');

    phone.restart();
    send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'device_info', arguments: {} } });
    send({ jsonrpc: '2.0', id: 4, method: 'tools/list' });
    const received = [await next(), await next(), await next(), await next()];
    const notifications = received.filter(m => m.id === undefined).map(m => m.method).sort();
    assert.deepEqual(notifications, ['notifications/prompts/list_changed', 'notifications/tools/list_changed']);
    const replies = received.filter(m => m.id !== undefined).sort((a, b) => a.id - b.id);
    assert.deepEqual(
        replies.map(m => [m.id, m.result?.content[0].text]),
        [
            [3, 'tools/call ok'],
            [4, 'tools/list ok']
        ]
    );
    assert.equal(bridge.sessionId, 'session-2');
    assert.equal(bridge.protocolVersion, '2025-11-25');

    const posts = phone.requests.filter(r => r.method === 'POST');
    const reopen = posts.filter(r => r.body.method === 'initialize' && r.body.id !== 1);
    assert.equal(reopen.length, 1, 'one new session for both requests');
    assert.match(String(reopen[0].body.id), /^autojs6-bridge-reopen-/);
    assert.equal(reopen[0].body.params.protocolVersion, '2025-11-25');
    assert.equal(reopen[0].body.params.clientInfo.name, 'bridge-test');
    assert.equal(reopen[0].headers['mcp-session-id'], undefined);
    const initialized = posts.filter(r => r.body.method === 'notifications/initialized');
    assert.deepEqual(
        initialized.map(r => r.headers['mcp-session-id']),
        ['session-1', 'session-2']
    );
    const call = posts.filter(r => r.body.id === 3);
    assert.deepEqual(
        call.map(r => r.headers['mcp-session-id']),
        ['session-1', 'session-2']
    );
    assert.equal(call[1].headers['mcp-protocol-version'], '2025-11-25');
    assert.ok(logs.some(line => /no longer knew session session-1 .*opened session session-2/.test(line)), logs.join('\n'));
    assert.ok(!logs.some(line => /endpoint path/.test(line)), logs.join('\n'));

    input.end();
    await bridge.done;
    assert.equal(pending.length, 0, 'the repeated initialize is not forwarded to the client');
    assert.ok(phone.requests.some(r => r.method === 'DELETE' && r.headers['mcp-session-id'] === 'session-2'));
    await phone.close();
});

test('a session that cannot be opened again is reported as such, and the next request tries again', { timeout: 15000 }, async () => {
    const phone = await fakePhone();
    const { bridge, send, next, input } = harness(phone.url);
    await bridge.start();
    send(initialize(1));
    await next();
    phone.restart();
    phone.failInitialize(503);
    send({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
    const failed = await next();
    assert.equal(failed.id, 2);
    assert.equal(failed.error.code, -32000);
    assert.match(failed.error.message, /MCP session ended .*could not open a new one: 503 Service Unavailable/);
    assert.equal(bridge.sessionId, 'session-1');

    phone.failInitialize(200);
    send({ jsonrpc: '2.0', id: 3, method: 'tools/list' });
    const reply = await next();
    assert.equal(reply.id, 3);
    assert.equal(reply.result.content[0].text, 'tools/list ok');
    assert.equal(bridge.sessionId, 'session-2');
    input.end();
    await bridge.done;
    await phone.close();
});
