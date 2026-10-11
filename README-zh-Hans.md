# autojs6-mcp-bridge

语言: [English](README.md) | 简体中文

面向 [AutoJs6 MCP Server 插件](https://github.com/SuperMonster003/AutoJs6-Plugin-MCP-Server)
的 stdio 到 Streamable HTTP 桥接程序. 只能启动 stdio 服务器的 MCP 客户端
(Claude Desktop, 旧版 Cursor 与 Cline, 以及其他没有 HTTP 传输的客户端)
启动本程序, 它把每条 JSON-RPC 消息经 HTTP 转发到手机并返回结果.

桥接程序不新增工具, 权限或状态. 插件的令牌与手机侧配对仍然生效, 手机仍会
对每个新客户端弹出允许提示.

## 要求

- Node.js 22 或更新版本 (0.1.0 接受 18; Node.js 18 与 20 已不再获得更新).
- 在 AutoJs6 抽屉中开启 MCP Server 插件, 并从插件设置页复制令牌.
- USB 连接需要 Android platform-tools (`adb`) 在 PATH 中, 或通过 `--adb` 指定.

## 安装

```shell
npm install -g autojs6-mcp-bridge
autojs6-mcp-bridge --version
```

`npx autojs6-mcp-bridge` 也可以, 但客户端每次会话都会启动桥接程序,
全局安装能保持启动速度.

## 用法

```text
autojs6-mcp-bridge [options]

  --url <url>          手机端点 (默认 http://127.0.0.1:9637/mcp)
  --serial <serial>    为端点端口执行 "adb -s <serial> forward", 退出时移除
  --forward            不带 -s 执行 "adb forward" (单台设备或模拟器)
  --adb <path>         adb 可执行文件 (默认 PATH 中的 adb, 或 AUTOJS6_MCP_ADB)
  --protocol <date>    向手机请求指定的 MCP 协议版本而非客户端要求的版本
  --token <token>      Bearer 令牌; 建议改用环境变量 AUTOJS6_MCP_TOKEN
  -h, --help           显示帮助
  -v, --version        显示版本
```

令牌优先从 `AUTOJS6_MCP_TOKEN` 读取, 因此不会出现在进程列表中; `--token`
可临时使用, 但会打印警告. `--serial` 与 `--forward` 要求 `--url` 为回环地址;
经 Wi-Fi 连接时改用插件设置页列出的地址, 不要开启转发.

## 客户端配置

插件设置页可为支持 HTTP 的客户端复制配置. 仅支持 stdio 的客户端改为指向本
桥接程序.

Claude Desktop (`claude_desktop_config.json`):

```json
{
  "mcpServers": {
    "autojs6": {
      "command": "autojs6-mcp-bridge",
      "args": ["--serial", "<adb devices 中的序列号>"],
      "env": {
        "AUTOJS6_MCP_TOKEN": "<token>"
      }
    }
  }
}
```

Claude Code (无法使用 HTTP 传输时的 stdio 备选):

```shell
claude mcp add autojs6 -e AUTOJS6_MCP_TOKEN=<token> -- autojs6-mcp-bridge --serial <serial>
```

其他 stdio 客户端: 命令 `autojs6-mcp-bridge`, 参数同上, 并把
`AUTOJS6_MCP_TOKEN` 写入其配置的环境变量块. 经 Wi-Fi 连接时把
`--serial <serial>` 换成 `--url http://<手机地址>:9637/mcp`.

## 工作方式

- 客户端的 stdin / stdout 承载按行分隔的 JSON-RPC (MCP stdio 传输); 两侧都
  使用官方 MCP SDK 的传输实现.
- 每条消息以 `Authorization: Bearer <token>`, 手机返回的 `Mcp-Session-Id`
  以及协商得到的 `MCP-Protocol-Version` POST 到手机. 响应无论是 JSON 还是
  SSE 都原样写回 stdout. 手机自身的错误 (例如新客户端首次调用时的
  `PAIRING_REQUIRED`) 原样透传; 在手机上允许配对后让客户端重试即可.
- `--protocol <date>` 改写客户端 `initialize` 请求中的 `protocolVersion`.
  不指定时透传客户端版本, 由手机照常协商.
- 指定 `--serial` 或 `--forward` 时, 桥接程序在首个请求前执行
  `adb forward tcp:<port> tcp:<port>`, 并在客户端关闭 stdin 或进程收到
  SIGINT / SIGTERM 时执行 `adb forward --remove`. stdin 结束时仍在途中的
  请求最多再等 10 s, 因此 `echo '{...}' | autojs6-mcp-bridge` 这类一次性
  调用也能拿到应答.
- 刚建立的转发在手机监听器就绪前, 首个连接可能被拒绝或重置; 桥接程序会把
  `initialize` 最多重发 4 次 (间隔 500 ms) 再报告失败. 之后的请求不会重发,
  因为它们可能已经在手机上产生效果.
- 手机监听器每次重启 (抽屉开关, 端口或网络变化, 插件更新) 都会结束会话,
  之后手机对旧会话 id 回 `404 Session not found`. 桥接程序会代客户端开启新
  会话: 重放客户端的 `initialize` 与 `notifications/initialized`, 这一交换不
  转发给客户端, 然后重发被拒的消息 (手机并未执行它). 新会话使用同一客户端
  名, 手机上的配对仍然有效; 由于手机可能已更新, 桥接程序还会向客户端发送
  `notifications/tools/list_changed` (以及手机声明的 prompts / resources 对
  应通知). 监听器停止时仍在执行的请求会随之丢失, 以客户端自己的超时为准.
- 消息无法送达时, 客户端会收到带一句可读说明的 JSON-RPC 错误 (代码 -32000),
  而不是一直等待:

| 情形 | 消息开头 |
| --- | --- |
| 令牌被拒 | `401 Unauthorized from <url>: the token was rejected. Copy it again ...` |
| 手机未监听或未转发 | `Cannot connect to <url> (connection refused): switch MCP Server on ...` |
| Wi-Fi 下手机不可达 | `Cannot reach <url> (EHOSTUNREACH): the phone is not reachable on this network ...` |
| Host 头不在白名单 | `421 Misdirected Request from <url>: the Host header is not accepted ...` |
| 监听器已重启 | `The connection to <url> was reset: the listener restarted ...` |
| 会话已结束且无法开启新会话 | `The phone's MCP session ended (its listener restarted or was switched off) and the bridge could not open a new one: ...` |
| 路径错误 | `404 Not Found from <url>: the endpoint path is wrong (the plugin serves /mcp) ...` |
| 启动时 adb 出错 | `adb forward tcp:9637 failed (exit 1): ... Several devices are connected: pass --serial ...` (退出码 3) |

退出码: 正常关闭为 0, 意外错误为 1, 参数无效为 2, `adb forward` 失败为 3.

## 兼容性

| 桥接程序 | 插件 | 桥接程序请求的 MCP 协议 | Node.js | 已验证客户端 |
| --- | --- | --- | --- | --- |
| 0.1.1 | AutoJs6 MCP Server 1.0.1 及以上 | 透传客户端版本 (插件协商 2024-11-05 至 2025-11-25); `--protocol` 可覆盖; 手机监听器重启后自动开启新会话 | 22 或更新 (`engines`); CI 覆盖 22 / 24 / 26, 以 24.15 测试 | Claude Code 2.1.257 与 Claude Desktop 2.9939 (经 0.1.0 验证); 监听器重启经 Sony XQ-AT72 与插件 1.0.3 验证 (插件的 `tools/evidence/bridge_reopen.py`) |
| 0.1.0 | AutoJs6 MCP Server 1.0.1 及以上 (发布前以 1.0.0 开发版验证, 此后 MCP 传输与鉴权未变) | 透传客户端版本 (插件协商 2024-11-05 至 2025-11-25); `--protocol` 可覆盖 | 18 或更新 (`engines`); 以 24.15 测试 | Claude Code 2.1.257 (stdio, `claude mcp add ... -- autojs6-mcp-bridge --serial <serial>`) |

此表需与插件 README 保持一致, 两侧都会列出.

## 安全

- 令牌授权通过插件完全控制手机. 请把它放在客户端配置的环境变量块中,
  不要写进 shell 历史或进程参数; 若泄露, 在插件设置页轮换.
- 桥接程序与手机之间是明文 HTTP. USB 下流量只经过 adb forward; Wi-Fi 下请
  使用可信网络与插件设置页列出的地址.
- 诊断信息只写 stderr, stdout 保留给协议. 令牌不会被记录.

## 开发

```shell
npm install
npm test          # 构建 dist/ 并运行 node --test
npm run pack:check
```

测试覆盖参数解析, 使用假 runner 的 adb forward 生命周期, 错误映射, 以及
针对本地假手机的消息流 (协议透传与改写, 会话与协议头, 401 与连接被拒的
映射, 关闭时终止会话, 手机遗忘旧会话后开启新会话, 以及重开失败). CI 在
Ubuntu 与 Windows 上以 Node.js 22, 24 与 26 运行这些测试 (`.github/workflows/ci.yml`).

## 许可

[Mozilla Public License 2.0](LICENSE).

## 链接

- 插件: https://github.com/SuperMonster003/AutoJs6-Plugin-MCP-Server
- AutoJs6: https://github.com/SuperMonster003/AutoJs6
- MCP 规范: https://modelcontextprotocol.io/specification
