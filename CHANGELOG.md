# Changelog

## 0.1.0 (2026-09-15)

- First release: bridges a stdio MCP client to the AutoJs6 MCP Server plugin over Streamable HTTP.
- Options `--url`, `--serial` / `--forward` (adb forward for the lifetime of the bridge), `--adb`, `--protocol`, `--token`; the token is read from `AUTOJS6_MCP_TOKEN` first.
- Delivery failures (rejected token, phone not listening, network unreachable, allow list refusals) are answered to the client as readable JSON-RPC errors; the phone's own errors such as `PAIRING_REQUIRED` pass through unchanged.
- `initialize` is repeated up to 4 times when the first connection through a fresh adb forward is refused or reset; requests still in flight when stdin ends get up to 10 s to complete before the bridge exits.
