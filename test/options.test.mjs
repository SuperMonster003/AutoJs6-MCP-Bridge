import assert from 'node:assert/strict';
import { test } from 'node:test';
import { DEFAULT_URL, OptionError, endpointPort, isLoopback, parseOptions } from '../dist/index.js';

const TOKEN = 'a'.repeat(40);

test('defaults: loopback endpoint, token from the environment, no forward', () => {
    const parsed = parseOptions([], { AUTOJS6_MCP_TOKEN: TOKEN });
    assert.equal(parsed.kind, 'run');
    assert.equal(parsed.options.url.toString(), DEFAULT_URL);
    assert.equal(parsed.options.token, TOKEN);
    assert.equal(parsed.options.forward, false);
    assert.equal(parsed.options.serial, undefined);
    assert.equal(parsed.options.adb, 'adb');
    assert.equal(parsed.options.protocol, undefined);
    assert.deepEqual(parsed.options.warnings, []);
});

test('the environment token wins over --token and both produce warnings', () => {
    const other = 'b'.repeat(40);
    const parsed = parseOptions(['--token', other], { AUTOJS6_MCP_TOKEN: TOKEN });
    assert.equal(parsed.options.token, TOKEN);
    assert.equal(parsed.options.warnings.length, 2);
    const alone = parseOptions(['--token=' + other], {});
    assert.equal(alone.options.token, other);
    assert.equal(alone.options.warnings.length, 1);
});

test('a missing or malformed token is a readable error', () => {
    assert.throws(() => parseOptions([], {}), error => error instanceof OptionError && /AUTOJS6_MCP_TOKEN/.test(error.message));
    assert.throws(() => parseOptions([], { AUTOJS6_MCP_TOKEN: 'short' }), error => error instanceof OptionError && /32 to 256/.test(error.message));
});

test('--serial implies forward and requires a loopback URL', () => {
    const parsed = parseOptions(['--serial', 'QV770340J7', '--adb', 'C:/platform-tools/adb.exe'], { AUTOJS6_MCP_TOKEN: TOKEN });
    assert.equal(parsed.options.serial, 'QV770340J7');
    assert.equal(parsed.options.forward, true);
    assert.equal(parsed.options.adb, 'C:/platform-tools/adb.exe');
    assert.throws(
        () => parseOptions(['--serial', 'X', '--url', 'http://192.168.3.213:9637/mcp'], { AUTOJS6_MCP_TOKEN: TOKEN }),
        error => error instanceof OptionError && /loopback/.test(error.message)
    );
    assert.equal(parseOptions(['--forward'], { AUTOJS6_MCP_TOKEN: TOKEN }).options.forward, true);
});

test('--url validation rejects other schemes, credentials and garbage', () => {
    const env = { AUTOJS6_MCP_TOKEN: TOKEN };
    assert.throws(() => parseOptions(['--url', 'ws://127.0.0.1:9637/mcp'], env), OptionError);
    assert.throws(() => parseOptions(['--url', 'http://user:pw@127.0.0.1:9637/mcp'], env), OptionError);
    assert.throws(() => parseOptions(['--url', 'not a url'], env), OptionError);
    assert.throws(() => parseOptions(['--url'], env), error => /needs a value/.test(error.message));
    assert.equal(parseOptions(['--url', 'http://192.168.3.213:9637/mcp'], env).options.url.hostname, '192.168.3.213');
});

test('--protocol accepts a version date only', () => {
    const env = { AUTOJS6_MCP_TOKEN: TOKEN };
    assert.equal(parseOptions(['--protocol', '2025-03-26'], env).options.protocol, '2025-03-26');
    assert.throws(() => parseOptions(['--protocol', 'latest'], env), error => /version date/.test(error.message));
});

test('help, version and unknown arguments', () => {
    assert.equal(parseOptions(['--help'], {}).kind, 'help');
    assert.equal(parseOptions(['-v'], {}).kind, 'version');
    assert.throws(() => parseOptions(['--bogus'], {}), error => /Unknown argument: --bogus/.test(error.message));
});

test('endpoint port and loopback detection', () => {
    assert.equal(endpointPort(new URL('http://127.0.0.1:9637/mcp')), 9637);
    assert.equal(endpointPort(new URL('http://phone.lan/mcp')), 80);
    assert.equal(endpointPort(new URL('https://phone.lan/mcp')), 443);
    assert.equal(isLoopback('127.0.0.1'), true);
    assert.equal(isLoopback('localhost'), true);
    assert.equal(isLoopback('[::1]'), true);
    assert.equal(isLoopback('192.168.3.213'), false);
});
