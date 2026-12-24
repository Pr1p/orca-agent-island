# Agent Island (`agent-island`)

MIT-licensed Orca floating-island plugin for monitoring Orca terminal agents and Orca Bots on **Windows** and **macOS**.

一款面向 Windows 与 macOS 的 Orca 悬浮岛插件，用于在 Orca 最小化或失焦时于桌面边缘实时展示终端 Agent 与 Orca Bot 干活进度、完工 / `Needs you` 提醒，并支持一键跳回对应终端或 Bot 对话。

> Status: v0.1 in development.
>
> Note: Built as a thin TypeScript Orca plugin (`trusted-worker`) paired with an optional lightweight Rust native floating-island helper (`tao` + `wry` using system WebView, communicating over `stdin/stdout` NDJSON with zero network ports and zero telemetry).

## License

MIT
