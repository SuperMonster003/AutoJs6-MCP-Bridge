import { StreamableHTTPError } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';

/** JSON-RPC error code the bridge uses for transport failures it reports on behalf of the phone. */
export const BRIDGE_ERROR_CODE = -32000;

/** The phone's session ended and the bridge could not open a new one with the client's initialize. */
export class SessionReopenError extends Error {
    constructor(cause: unknown) {
        super('could not open a new MCP session', { cause });
        this.name = 'SessionReopenError';
    }
}

/**
 * Turns a transport failure into one readable sentence for the client (and the log). The phone's
 * own JSON-RPC errors such as PAIRING_REQUIRED never pass through here; they are forwarded as-is.
 */
export function describeError(error: unknown, url: URL): string {
    const endpoint = url.toString();
    if (error instanceof SessionReopenError) {
        return `The phone's MCP session ended (its listener restarted or was switched off) and the bridge could not open a new one: ${describeError(error.cause, url)}`;
    }
    if (error instanceof StreamableHTTPError || error instanceof UnauthorizedError) {
        const code = error instanceof StreamableHTTPError ? error.code : 401;
        switch (code) {
            case 401:
                return `401 Unauthorized from ${endpoint}: the token was rejected. Copy it again from the plugin settings page (Show token) and set AUTOJS6_MCP_TOKEN; a rotated token invalidates the old one.`;
            case 403:
                return `403 Forbidden from ${endpoint}: the request was refused by the plugin's allow list. Use a loopback URL over adb forward, or an address listed on the settings page when local network access is on.`;
            case 404:
                if (/session not found/i.test(error.message)) {
                    return `404 Session not found from ${endpoint}: the phone no longer knows this MCP session; its listener restarted or was switched off.`;
                }
                return `404 Not Found from ${endpoint}: the endpoint path is wrong (the plugin serves /mcp), or the phone's MCP session ended when its listener restarted.`;
            case 421:
                return `421 Misdirected Request from ${endpoint}: the Host header is not accepted; use the address exactly as shown on the plugin settings page.`;
            case 429:
                return `429 Too Many Requests from ${endpoint}: the plugin is rate limiting this client; wait a moment and retry.`;
            case 503:
                return `503 Service Unavailable from ${endpoint}: the plugin is stopping or the host session is not ready; check the AutoJs6 drawer switch.`;
            default:
                return `${endpoint} answered with an error${code !== undefined && code >= 0 ? ` (HTTP ${code})` : ''}: ${error.message}`;
        }
    }
    const cause = causeCode(error);
    switch (cause) {
        case 'ECONNREFUSED':
            return `Cannot connect to ${endpoint} (connection refused): switch MCP Server on in the AutoJs6 drawer; over USB also run adb forward (use --serial to let the bridge do it).`;
        case 'ETIMEDOUT':
        case 'EHOSTUNREACH':
        case 'ENETUNREACH':
            return `Cannot reach ${endpoint} (${cause}): the phone is not reachable on this network. Keep the PC and the phone on the same Wi-Fi without guest isolation, enable local network access on the settings page, and allow the port through the firewall.`;
        case 'ENOTFOUND':
        case 'EAI_AGAIN':
            return `Cannot resolve the host of ${endpoint}: use the IP address shown on the plugin settings page.`;
        case 'ECONNRESET':
        case 'UND_ERR_SOCKET':
            return `The connection to ${endpoint} was reset: the listener restarted (port or network change) or the phone dropped the network; retry the request.`;
        default:
            break;
    }
    if (error instanceof Error) {
        return `Request to ${endpoint} failed: ${error.message}`;
    }
    return `Request to ${endpoint} failed: ${String(error)}`;
}

function causeCode(error: unknown): string | undefined {
    let current: unknown = error;
    for (let depth = 0; depth < 4 && current && typeof current === 'object'; depth += 1) {
        const code = (current as { code?: unknown }).code;
        if (typeof code === 'string') {
            return code;
        }
        current = (current as { cause?: unknown }).cause;
    }
    return undefined;
}
