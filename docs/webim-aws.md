# webim 完整项目说明（AWS Amplify 版）

## 1. 项目定位

webim 是一个纯 Web 端到端加密即时通信项目，目标是在不注册账号的情况下，通过一次性连接码建立浏览器之间的点对点通信。

项目目标：

- 无账号、无登录。
- 使用连接码配对。
- 使用 WebRTC DataChannel 传输消息和文件。
- 支持文字、图片、视频和链接卡片。
- 使用 X25519、HKDF-SHA256 和 AES-256-GCM 实现应用层加密。
- 前端使用 Rust、Leptos 和 WASM。
- 信令与前端完全部署在 AWS。
- UI 提供浅色（白色）和暗色模式，可手动切换或跟随系统。

## 2. 部署目标

| 组件 | 部署目标 | 说明 |
|------|----------|------|
| 前端 | AWS Amplify Hosting | 静态 WASM + HTML + CSS + JS |
| 信令 | Amazon API Gateway WebSocket + Lambda | 处理连接码与 SDP/ICE 转发 |
| 临时状态 | Amazon DynamoDB | 存储连接码、连接 ID，支持 TTL |
| CDN / HTTPS | CloudFront（Amplify 自带） | 自动启用 |

## 3. 技术栈

| 层级 | 技术 |
|------|------|
| 前端 | Rust + Leptos 0.7 CSR |
| 编译目标 | `wasm32-unknown-unknown` |
| 浏览器绑定 | `wasm-bindgen`、`web-sys`、`js-sys` |
| 加密 | `x25519-dalek`、`hkdf`、`sha2`、`aes-gcm` |
| 信令 | API Gateway WebSocket + Lambda |
| 状态存储 | DynamoDB |
| 前端部署 | AWS Amplify Hosting |
| 通信 | WebRTC DataChannel |

## 4. 目录结构建议

```text
webim/
├── README.md
├── amplify.yml                 # Amplify 构建配置
├── frontend/
│   ├── Cargo.toml
│   └── src/
│       ├── lib.rs
│       ├── crypto.rs
│       ├── webrtc.rs
│       └── style.css
├── signaling/
│   ├── template.yaml           # SAM / CloudFormation
│   ├── src/
│   │   ├── connect.rs          # 或 Node.js
│   │   ├── disconnect.rs
│   │   └── message.rs
│   └── Cargo.toml
└── docs/
    └── webim-aws.md
```

## 5. 信令设计（AWS 版）

信令只负责：

- 创建连接码
- 加入连接码
- 转发 Offer / Answer / ICE Candidate
- 通知断开
- 自动清理过期会话（DynamoDB TTL）

不处理：

- 消息明文
- 文件内容
- 私钥或共享密钥

### 推荐数据表（DynamoDB）

| 表名 | 主键 | TTL | 用途 |
|------|------|-----|------|
| `webim-rooms` | `code` (String) | 5 分钟 | 存储连接码与对端 connectionId |
| `webim-connections` | `connectionId` (String) | 15 分钟 | 反向映射 |

## 6. 开发顺序（AWS 优先）

### 阶段一：前端部署基础
- 编写 `amplify.yml`
- 确保 `trunk build --release` 可在 Amplify 构建环境运行
- 前端可成功部署到 Amplify

### 阶段二：密码学模块
- X25519 密钥交换
- HKDF-SHA256
- AES-256-GCM
- 安全码 / 公钥指纹

### 阶段三：信令（API Gateway + Lambda）
- `$connect` / `$disconnect` / `sendmessage` 路由
- 连接码创建与一次性消费
- SDP / ICE 转发
- DynamoDB TTL 清理

### 阶段四：WebRTC 封装
- RTCPeerConnection + DataChannel
- 三个通道：control / message / file
- 背压控制

### 阶段五：消息与文件
- 文字消息
- 文件分片传输
- 图片 / 视频预览

## 7. Amplify 构建配置示例（amplify.yml）

```yaml
version: 1
frontend:
  phases:
    preBuild:
      commands:
        - rustup target add wasm32-unknown-unknown
        - cargo install trunk --locked
    build:
      commands:
        - cd frontend
        - trunk build --release
  artifacts:
    baseDirectory: frontend/dist
    files:
      - '**/*'
  cache:
    paths:
      - ~/.cargo
```

## 8. 安全要求（保持不变）

- 应用层加密必须存在（不能只依赖 WebRTC DTLS）
- 连接码不得用于加密
- 同一 AES-GCM 密钥下 nonce 不得重复
- 信令服务不得记录明文、私钥、共享密钥
- 连接码必须一次性 + 有过期时间
- 提供安全码供人工验证
