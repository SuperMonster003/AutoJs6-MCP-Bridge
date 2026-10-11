# Changelog

## 0.1.1 (2026-10-11)

- A session the phone no longer knows (its listener restarted after the drawer switch, a port or network change or a plugin update) is opened again: the bridge repeats the client's `initialize` and `notifications/initialized`, sends the refused message again and tells the client to refresh its tool list. 0.1.0 answered every later request with an error that blamed the endpoint path until the client restarted the server.
- A `404` caused by an ended session is no longer described as a wrong endpoint path; when no new session can be opened, the error says so and gives the reason.
- Requires Node.js 22 or newer (`engines`); Node.js 18 and 20 have reached their end of life. CI runs the tests on Node.js 22, 24 and 26 on Ubuntu and Windows.
- Upgrade `@modelcontextprotocol/sdk` 1.30.0 -> 1.32.1.

## 0.1.0 (2026-09-15)

- First release: bridges a stdio MCP client to the AutoJs6 MCP Server plugin over Streamable HTTP.
- Options `--url`, `--serial` / `--forward` (adb forward for the lifetime of the bridge), `--adb`, `--protocol`, `--token`; the token is read from `AUTOJS6_MCP_TOKEN` first.
- Delivery failures (rejected token, phone not listening, network unreachable, allow list refusals) are answered to the client as readable JSON-RPC errors; the phone's own errors such as `PAIRING_REQUIRED` pass through unchanged.
- `initialize` is repeated up to 4 times when the first connection through a fresh adb forward is refused or reset; requests still in flight when stdin ends get up to 10 s to complete before the bridge exits.
