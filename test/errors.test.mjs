import assert from 'node:assert/strict';
import { test } from 'node:test';
import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import { SessionReopenError, describeError } from '../dist/index.js';

const url = new URL('http://127.0.0.1:9637/mcp');

test('HTTP status codes map to actionable sentences', () => {
    assert.match(describeError(new StreamableHTTPError(401, 'Error POSTing to endpoint: Unauthorized'), url), /401 Unauthorized .*AUTOJS6_MCP_TOKEN/);
    assert.match(describeError(new UnauthorizedError(), url), /401 Unauthorized/);
    assert.match(describeError(new StreamableHTTPError(403, 'x'), url), /allow list/);
    assert.match(describeError(new StreamableHTTPError(404, 'x'), url), /\/mcp.*listener restarted/);
    assert.match(
        describeError(new StreamableHTTPError(404, 'Error POSTing to endpoint: {"jsonrpc":"2.0","id":null,"error":{"code":-32001,"message":"Session not found"}}'), url),
        /404 Session not found .*no longer knows this MCP session/
    );
    assert.match(describeError(new StreamableHTTPError(421, 'x'), url), /Host header/);
    assert.match(describeError(new StreamableHTTPError(429, 'x'), url), /rate limiting/);
    assert.match(describeError(new StreamableHTTPError(503, 'x'), url), /drawer switch/);
    assert.match(describeError(new StreamableHTTPError(500, 'boom'), url), /HTTP 500.*boom/);
    assert.doesNotMatch(describeError(new StreamableHTTPError(-1, 'Unexpected content type: text/html'), url), /HTTP -1/);
});

test('network failures are recognised through the fetch cause chain', () => {
    const refused = new TypeError('fetch failed', { cause: Object.assign(new Error('connect ECONNREFUSED'), { code: 'ECONNREFUSED' }) });
    assert.match(describeError(refused, url), /connection refused.*adb forward/);
    const unreachable = new TypeError('fetch failed', { cause: { code: 'EHOSTUNREACH' } });
    assert.match(describeError(unreachable, new URL('http://192.168.3.213:9637/mcp')), /same Wi-Fi/);
    const dns = new TypeError('fetch failed', { cause: { code: 'ENOTFOUND' } });
    assert.match(describeError(dns, url), /IP address/);
    const reset = new TypeError('fetch failed', { cause: { code: 'ECONNRESET' } });
    assert.match(describeError(reset, url), /reset/);
});

test('unknown errors keep their message and the endpoint', () => {
    assert.equal(describeError(new Error('odd'), url), 'Request to http://127.0.0.1:9637/mcp failed: odd');
    assert.equal(describeError('string failure', url), 'Request to http://127.0.0.1:9637/mcp failed: string failure');
});

test('a failed reopen names the ended session and the reason', () => {
    const refused = new TypeError('fetch failed', { cause: { code: 'ECONNREFUSED' } });
    const message = describeError(new SessionReopenError(refused), url);
    assert.match(message, /^The phone's MCP session ended .*could not open a new one: Cannot connect .*connection refused/);
});
