import type { Readable, Writable } from 'node:stream';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { StreamableHTTPClientTransport, StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { FetchLike } from '@modelcontextprotocol/sdk/shared/transport.js';
import {
    isInitializeRequest,
    isInitializedNotification,
    isJSONRPCErrorResponse,
    isJSONRPCRequest,
    isJSONRPCResponse,
    isJSONRPCResultResponse,
    type JSONRPCMessage,
    type JSONRPCRequest,
    type RequestId
} from '@modelcontextprotocol/sdk/types.js';
import { BRIDGE_ERROR_CODE, SessionReopenError, describeError } from './errors.js';

/** How long a closing bridge waits for requests that are still on their way to the phone. */
export const DRAIN_TIMEOUT_MS = 10_000;

/** Attempts for the initialize request while the phone's listener is still coming up. */
export const INITIALIZE_ATTEMPTS = 4;
export const INITIALIZE_RETRY_DELAY_MS = 500;

/** How long the bridge waits for the phone to answer the initialize it repeats for a new session. */
export const REOPEN_TIMEOUT_MS = 15_000;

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

/** The phone's `404`. For a request that carried a session id it means the session is gone; without one, a wrong path. */
export function isSessionGone(error: unknown): boolean {
    return error instanceof StreamableHTTPError && error.code === 404;
}

/**
 * Moves JSON-RPC messages between a stdio client and the phone's Streamable HTTP endpoint. The
 * SDK transports own framing, the Bearer header, the session id and the SSE stream; the bridge
 * only rewrites the requested protocol version when asked, records the negotiated version for the
 * MCP-Protocol-Version header, and answers requests that could not be delivered with a readable
 * JSON-RPC error instead of leaving the client waiting.
 *
 * The client initializes once, but the phone's session ends whenever its listener restarts (the
 * drawer switch, a port or network change, a plugin update). The phone then answers `404` for the
 * old session id, and the MCP specification asks the client to start a new session. The bridge
 * does that on the client's behalf: it repeats the client's `initialize` (and
 * `notifications/initialized`) on a fresh transport, keeps that exchange to itself, and sends the
 * failed message again. The phone had refused it without acting on it, and the new session has the
 * same client name, so the pairing on the phone still applies. The client is told to fetch its
 * lists again, since the phone may have been updated while it restarted.
 */
export class Bridge {
    private readonly stdio: StdioServerTransport;
    private http: StreamableHTTPClientTransport;
    private readonly input: Readable;
    private readonly log: (line: string) => void;
    private readonly url: URL;
    private readonly protocol?: string;
    private readonly fetch?: FetchLike;
    private readonly requestHeaders: Record<string, string>;
    private initializeId: RequestId | undefined;
    private clientInitialize: JSONRPCRequest | undefined;
    private clientInitialized = false;
    private generation = 0;
    private reopening: Promise<void> | undefined;
    private readonly internal = new Map<RequestId, (message: JSONRPCMessage) => void>();
    private internalSequence = 0;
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
        this.fetch = config.fetch;
        this.requestHeaders = { Authorization: `Bearer ${config.token}`, ...(config.headers ?? {}) };
        this.http = this.createTransport();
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

    /** A phone-side transport; messages of an older one still reach the client, its errors stay quiet. */
    private createTransport(): StreamableHTTPClientTransport {
        const transport = new StreamableHTTPClientTransport(this.url, { fetch: this.fetch, requestInit: { headers: this.requestHeaders } });
        transport.onmessage = message => {
            void this.toClient(message);
        };
        transport.onerror = error => {
            if (transport !== this.http) {
                return;
            }
            if (isSessionGone(error) && transport.sessionId !== undefined) {
                this.log(`the phone no longer knows session ${transport.sessionId} (its listener restarted or was switched off); the next message from the client opens a new one`);
                return;
            }
            this.log(`phone transport error: ${describeError(error, this.url)}`);
        };
        transport.onclose = () => {
            if (transport === this.http) this.log('phone transport closed');
        };
        return transport;
    }

    private async toPhone(incoming: JSONRPCMessage): Promise<void> {
        let message = incoming;
        if (isJSONRPCRequest(message) && isInitializeRequest(message)) {
            this.initializeId = message.id;
            if (this.protocol && message.params.protocolVersion !== this.protocol) {
                this.log(`requesting protocol ${this.protocol} instead of ${message.params.protocolVersion}`);
                message = { ...message, params: { ...message.params, protocolVersion: this.protocol } };
            }
            this.clientInitialize = message as JSONRPCRequest;
        } else if (isInitializedNotification(message)) {
            this.clientInitialized = true;
        }
        this.inflight += 1;
        try {
            await this.deliver(message);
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

    /** Sends [message]; when the phone no longer knows the session, opens a new one and sends it again. */
    private async deliver(message: JSONRPCMessage): Promise<void> {
        const generation = this.generation;
        const hadSession = this.http.sessionId !== undefined;
        try {
            await this.sendWithRetry(message);
        } catch (error) {
            if (!hadSession || !isSessionGone(error) || isInitializeRequest(message) || this.closed) {
                throw error;
            }
            await this.reopen(generation);
            if (!('method' in message)) {
                this.log(`dropped the answer to request ${String(message.id)}: it belonged to the session that ended`);
                return;
            }
            if (isInitializedNotification(message)) {
                return; // Already sent to the new session by the reopen.
            }
            await this.http.send(message);
        }
    }

    /** One new session for every message that failed on the old one; later failures retry the reopen. */
    private reopen(failedGeneration: number): Promise<void> {
        if (this.generation !== failedGeneration) {
            return Promise.resolve();
        }
        this.reopening ??= this.openNewSession().finally(() => {
            this.reopening = undefined;
        });
        return this.reopening;
    }

    private async openNewSession(): Promise<void> {
        const initialize = this.clientInitialize;
        if (!initialize) {
            throw new SessionReopenError(new Error('the client never sent initialize'));
        }
        const previous = this.http.sessionId;
        const fresh = this.createTransport();
        const id = `autojs6-bridge-reopen-${(this.internalSequence += 1)}`;
        let timer: ReturnType<typeof setTimeout> | undefined;
        let capabilities: Record<string, { listChanged?: unknown } | undefined> = {};
        try {
            await fresh.start();
            const answer = new Promise<JSONRPCMessage>((resolve, reject) => {
                timer = setTimeout(() => reject(new Error(`no answer to the repeated initialize within ${REOPEN_TIMEOUT_MS} ms`)), REOPEN_TIMEOUT_MS);
                this.internal.set(id, resolve);
            });
            answer.catch(() => undefined); // Observed below; a timeout during the send must not go unhandled.
            await this.sendWithRetry({ ...initialize, id }, fresh);
            const reply = await answer;
            if (isJSONRPCErrorResponse(reply)) {
                throw new Error(`the phone refused the repeated initialize: ${reply.error.message}`);
            }
            const result = (isJSONRPCResultResponse(reply) ? reply.result : {}) as { protocolVersion?: unknown; capabilities?: typeof capabilities };
            if (typeof result.protocolVersion === 'string') {
                fresh.setProtocolVersion(result.protocolVersion);
            }
            capabilities = result.capabilities ?? {};
            if (this.clientInitialized) {
                await fresh.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
            }
            if (this.closed) {
                throw new Error('the bridge is closing');
            }
        } catch (error) {
            await fresh.close().catch(() => undefined);
            throw new SessionReopenError(error);
        } finally {
            clearTimeout(timer);
            this.internal.delete(id);
        }
        const old = this.http;
        this.http = fresh;
        this.generation += 1;
        // Stops the old transport's attempts to reconnect its event streams to a session that is gone.
        void old.close().catch(() => undefined);
        this.log(`the phone no longer knew session ${previous ?? '(none)'} (its listener restarted); opened session ${fresh.sessionId ?? '(none)'} with the client's initialize`);
        // The phone may have been updated while it restarted; let the client fetch its lists again.
        for (const kind of ['tools', 'resources', 'prompts']) {
            if (capabilities[kind]?.listChanged === true) {
                await this.stdio
                    .send({ jsonrpc: '2.0', method: `notifications/${kind}/list_changed` })
                    .catch(error => this.log(`cannot write to the client: ${error instanceof Error ? error.message : String(error)}`));
            }
        }
    }

    /**
     * `initialize` is the first request of a session and safe to repeat: when the listener has
     * just been switched on (or restarted after a port change), the first connection through adb
     * can be refused or reset, so it is retried a few times before the client is told.
     */
    private async sendWithRetry(message: JSONRPCMessage, transport: StreamableHTTPClientTransport = this.http): Promise<void> {
        const attempts = isInitializeRequest(message) ? INITIALIZE_ATTEMPTS : 1;
        for (let attempt = 1; ; attempt += 1) {
            try {
                await transport.send(message);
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
        if ((isJSONRPCResultResponse(message) || isJSONRPCErrorResponse(message)) && message.id !== undefined) {
            const internal = this.internal.get(message.id);
            if (internal) {
                internal(message);
                return;
            }
        }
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
