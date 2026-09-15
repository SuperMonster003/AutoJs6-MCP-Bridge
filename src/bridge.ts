import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import { isInitializeRequest, isJSONRPCRequest, isJSONRPCResponse, type JSONRPCMessage, type RequestId } from '@modelcontextprotocol/sdk/types.js';
import { BRIDGE_ERROR_CODE, describeError } from './errors.js';

/** How long a closing bridge waits for requests that are still on their way to the phone. */
export const DRAIN_TIMEOUT_MS = 10_000;

/** Attempts for the initialize request while the phone's listener is still coming up. */
export const INITIALIZE_ATTEMPTS = 4;
export const INITIALIZE_RETRY_DELAY_MS = 500;

const RETRYABLE_CODES = new Set(['ECONNREFUSED', 'ECONNRESET', 'UND_ERR_SOCKET', 'EPIPE']);

/** True for connection-level failures that happen before the phone has seen the request. */
export function isRetryableConnectionError(error: unknown): boolean {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const code = (current as { code?: unknown }).code;
        if (typeof code === 'string' && RETRYABLE_CODES.has(code)) {
            return true;
        }
        current = (current as { cause?: unknown }).cause;
    }
    return false;
}

export interface BridgeConfig {
    /** Streamable HTTP endpoint of the phone. */
    url: URL;
    /** Bearer token for the Authorization header. */
    token: string;
    /** Protocol version to request instead of the client's; undefined passes the client's through. */
    protocol?: string;
    /** stdio side; defaults to the process streams. */
    input?: Readable;
    output?: Writable;
    /** Diagnostics sink; defaults to stderr. Never write to stdout, it carries the protocol. */
    log?: (line: string) => void;
    /** Custom fetch for tests. */
    fetch?: FetchLike;
    /** Extra headers for every request, for example a User-Agent. */
    headers?: Record<string, string>;
}

/**
 * Moves JSON-RPC messages between a stdio client and the phone's Streamable HTTP endpoint. The
 * SDK transports own framing, the Bearer header, the session id and the SSE stream; the bridge
 * only rewrites the requested protocol version when asked, records the negotiated version for the
 * MCP-Protocol-Version header, and answers requests that could not be delivered with a readable
 * JSON-RPC error instead of leaving the client waiting.
 */
export class Bridge {
    private readonly stdio: StdioServerTransport;
    private readonly http: StreamableHTTPClientTransport;
    private readonly input: Readable;
    private readonly log: (line: string) => void;
    private readonly url: URL;
    private readonly protocol?: string;
    private initializeId: RequestId | undefined;
    private closed = false;
    private inflight = 0;
    private idle: (() => void)[] = [];

    /** Resolves when the client side closes (stdin ends) or `close` is called. */
    readonly done: Promise<void>;
    private finish!: () => void;

    constructor(config: BridgeConfig) {
        this.url = config.url;
        this.protocol = config.protocol;
        this.log = config.log ?? (line => process.stderr.write(`${line}\n`));
        this.input = config.input ?? process.stdin;
        this.stdio = new StdioServerTransport(this.input, config.output ?? process.stdout);
        this.http = new StreamableHTTPClientTransport(config.url, {
            fetch: config.fetch,
            requestInit: { headers: { Authorization: `Bearer ${config.token}`, ...(config.headers ?? {}) } }
        });
        this.done = new Promise<void>(resolve => {
            this.finish = resolve;
        });
    }

    /** The session id assigned by the phone after initialize, if any. */
    get sessionId(): string | undefined {
        return this.http.sessionId;
    }

    /** The protocol version negotiated with the phone, if initialize has completed. */
    get protocolVersion(): string | undefined {
        return this.http.protocolVersion;
    }

    async start(): Promise<void> {
        this.stdio.onmessage = message => {
            void this.toPhone(message);
        };
        this.stdio.onerror = error => this.log(`client transport error: ${error.message}`);
        this.stdio.onclose = () => {
            void this.close();
        };
        this.http.onmessage = message => {
            void this.toClient(message);
        };
        this.http.onerror = error => this.log(`phone transport error: ${describeError(error, this.url)}`);
        this.http.onclose = () => this.log('phone transport closed');
        // The SDK's stdio server transport does not watch for the end of stdin; a client that exits
        // closes our stdin, and that must end the bridge (and remove the adb forward). Requests that
        // are still on their way to the phone get a bounded grace period so that piped one-shot
        // invocations still receive their answer.
        const ended = (): void => {
            void this.settle(DRAIN_TIMEOUT_MS).then(() => this.close());
        };
        this.input.once('end', ended);
        this.input.once('close', ended);
        await this.http.start();
        await this.stdio.start();
    }

    async close(): Promise<void> {
        if (this.closed) {
            return;
        }
        this.closed = true;
        try {
            if (this.http.sessionId) {
                await this.http.terminateSession();
            }
        } catch {
            // The phone may not support DELETE; the session expires on its own.
        }
        await this.http.close().catch(() => undefined);
        await this.stdio.close().catch(() => undefined);
        this.finish();
    }

    private async toPhone(incoming: JSONRPCMessage): Promise<void> {
        let message = incoming;
        if (isJSONRPCRequest(message) && isInitializeRequest(message)) {
            this.initializeId = message.id;
            if (this.protocol && message.params.protocolVersion !== this.protocol) {
                this.log(`requesting protocol ${this.protocol} instead of ${message.params.protocolVersion}`);
                message = { ...message, params: { ...message.params, protocolVersion: this.protocol } };
            }
        }
        this.inflight += 1;
        try {
            await this.sendWithRetry(message);
        } catch (error) {
            const description = describeError(error, this.url);
            this.log(description);
            if (isJSONRPCRequest(message)) {
                await this.stdio
                    .send({ jsonrpc: '2.0', id: message.id, error: { code: BRIDGE_ERROR_CODE, message: description } })
                    .catch(sendError => this.log(`cannot answer the client: ${String(sendError)}`));
            }
        } finally {
            this.inflight -= 1;
            if (this.inflight === 0) {
                this.idle.splice(0).forEach(resolve => resolve());
            }
        }
    }

    /**
     * `initialize` is the first request of a session and safe to repeat: when the listener has
     * just been switched on (or restarted after a port change), the first connection through adb
     * can be refused or reset, so it is retried a few times before the client is told.
     */
    private async sendWithRetry(message: JSONRPCMessage): Promise<void> {
        const attempts = isInitializeRequest(message) ? INITIALIZE_ATTEMPTS : 1;
        for (let attempt = 1; ; attempt += 1) {
            try {
                await this.http.send(message);
                return;
            } catch (error) {
                if (attempt >= attempts || this.closed || !isRetryableConnectionError(error)) {
                    throw error;
                }
                this.log(`initialize attempt ${attempt} failed (${describeError(error, this.url)}); retrying in ${INITIALIZE_RETRY_DELAY_MS} ms`);
                await new Promise(resolve => setTimeout(resolve, INITIALIZE_RETRY_DELAY_MS));
            }
        }
    }

    /** Resolves when no request is in flight, or after [timeoutMs] at the latest. */
    private settle(timeoutMs: number): Promise<void> {
        if (this.inflight === 0) {
            return Promise.resolve();
        }
        return new Promise(resolve => {
            const timer = setTimeout(resolve, timeoutMs);
            this.idle.push(() => {
                clearTimeout(timer);
                resolve();
            });
        });
    }

    private async toClient(message: JSONRPCMessage): Promise<void> {
        if (this.initializeId !== undefined && isJSONRPCResponse(message) && message.id === this.initializeId) {
            const version = (message.result as { protocolVersion?: unknown }).protocolVersion;
            if (typeof version === 'string') {
                this.http.setProtocolVersion(version);
            }
            this.initializeId = undefined;
        }
        try {
            await this.stdio.send(message);
        } catch (error) {
            this.log(`cannot write to the client: ${error instanceof Error ? error.message : String(error)}`);
        }
    }
}
