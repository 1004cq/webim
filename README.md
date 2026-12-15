# webim

端到端加密的纯 Web 即时通信项目（Rust + WASM）。

- 无账号注册
- WebRTC DataChannel 传输（DTLS 端到端加密）
- 支持文字、图片、视频文件
- 信令仅使用 Cloudflare Worker
- 前端部署到 Cloudflare Pages

## 技术栈

- 前端：Leptos (Rust → WASM)
- 加密：Rust (`aes-gcm`, `x25519-dalek` 等)
- 信令：Cloudflare Workers Rust
- 传输：WebRTC DataChannel

## 项目结构

```
webim/
├── frontend/          # Leptos WASM 前端
├── signaling/         # Cloudflare Worker 信令
└── README.md
```

## 开发状态

初始骨架，功能正在实现中。
