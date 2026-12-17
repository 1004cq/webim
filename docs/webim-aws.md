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
| `webim-rooms` | `code` (String) | 5 分钟 | 存储短期配对状态、双方绑定和协商描述 |
| `webim-connections` | `connectionId` (String) | 15 分钟 | 反向映射 |

<a id="pairing-recovery"></a>
### 配对恢复机制

- 创建后 300 秒内可以首次加入。加入事务占用唯一的对端位置，恢复截止时间固定为加入后 300 秒。普通断线只删除连接映射，主动取消由当前绑定的连接删除房间。房间过期后立即拒绝加入、恢复和转发，DynamoDB TTL 的物理删除可能延迟。
- 浏览器发送加入请求前先保存 192 位随机凭据 `claim`。首次加入时服务端保存其摘要并签发独立的恢复令牌。回执丢失后，只有原凭据可以重试加入。服务端根据令牌决定角色，不接受客户端指定转发对象。连接码、凭据、SDP 和 ICE 都不能写入日志。
- 新恢复令牌只保存摘要。客户端发起恢复前预存后继令牌 `nextToken`，回执丢失时凭相同后继重试。恢复成功后旧令牌单独使用无效，加入者的首次 claim 同时作废。
- `attempt` 标记同一方的连接尝试顺序。`rev` 是房间绑定版本，双方同时恢复时用条件事务校验并重读冲突的记录。转发和取消都校验当前绑定，过时的连接不能删除房间。客户端忽略已替换的 WebSocket、PeerConnection 和旧版本通知。
- `instance` 区分同一页面内的 WebSocket 重连和新的 WebRTC 实例。仅信令重连时保留同一个 PeerConnection，重发本地描述。发生重载或连接失效时递增协商轮次 `epoch`，清除旧描述，双方重新生成临时密钥。只接受当前轮次的 SDP 和 ICE，早到的候选等待远端描述，重复的描述仅补充候选。
- 浏览器在 ICE 收集完成或页面隐藏时提交描述。现有房间只保存当前轮次每方一份最多 24 KiB 的 SDP，可能含网络地址和短期 ICE 凭据。恢复时只向对应的另一方回送。加密握手完成后发送 `complete` 清除描述和凭据，房间保留已消费状态直到过期。若双方都无法送达完成通知，过期检查仍生效，记录随后由 TTL 清理。
- 控制通道完成加密握手后显示安全码。只有双方手动确认后才能收发消息和文件。配对令牌不能用于恢复聊天密钥、计数器或文件传输。认证失败时立即断开。发布时先更新信令再更新前端，双方应使用相同版本。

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

## 7. Amplify 构建与缓存

[amplify.yml](../amplify.yml) 调用 [构建脚本](../scripts/amplify-build.sh)。在 Amplify 项目根目录运行，要求 `WEBIM_SIGNAL_URL` 包含 WSS 地址和部署阶段。

- Rust 工具链可用时直接复用，按需安装 rustup 和 WASM 目标。
- Linux x86_64 和 aarch64 优先使用 Trunk 0.21.14 的 musl 发行包。归档文件按版本和架构缓存，每次解包前校验固定的 SHA-256。校验不符会终止构建。升级时同时更新版本号和两种架构的摘要。
- 无匹配的预构建包或发行站点不可用时，用 Cargo 按锁文件安装相同版本并复用已安装的二进制。
- Amplify 的缓存路径相对于项目根目录，因此把通常位于 `~/.cargo` 的 Cargo 缓存迁至 `.amplify-cache/cargo`。只缓存索引、压缩包、Git 数据库和备用 Trunk，不缓存凭据、解压源码或 rustup 代理。保留宿主与 WASM 的 release 编译产物，并通过 XDG_CACHE_HOME 缓存 Trunk 管理的工具，不缓存最终发布目录。
- 前端使用 `trunk build --release --locked`。本地模拟可在仓库根执行 `WEBIM_SIGNAL_URL=wss://example.test/prod bash scripts/amplify-build.sh`。示例地址仅供构建验证，恢复本地联调前需取消该变量并重新构建。

### WASM 体积优化

Release 使用 Rust 的 `opt-level = "s"`、全量 LTO、单个代码生成单元和 `panic = "abort"`，以较长的首次编译时间换取更小的前端包。开发和测试配置不变。

Trunk 在 wasm-bindgen 后执行 `wasm-opt -Oz`，版本由 [Trunk.toml](../frontend/Trunk.toml) 固定。优化步骤由 Trunk 在生成完整性摘要前执行。验收时，保持工具链、环境变量和构建目录一致，比较 `frontend/dist/*_bg.wasm` 的字节数及 `gzip -9n` 后的大小，并在最终产物上运行浏览器端到端测试。

## 8. 安全要求（保持不变）

- 应用层加密必须存在（不能只依赖 WebRTC DTLS）
- 连接码不得用于加密
- 同一 AES-GCM 密钥下 nonce 不得重复
- 信令服务不得记录明文、私钥、共享密钥
- 连接码必须一次性 + 有过期时间
- 双方必须通过独立渠道核对安全码，并各自点击确认

### 安全码确认与双棘轮

加密的 `ready` 表示握手完成。此时只允许核对安全码或断开。用户点击确认后，通过加密控制通道发送 `verified`。本端与对端都已确认时发送 `verified-ack`，收到对方回执后才允许发送文字和文件。不同通道可能交错，回执保证接收方已处理发送方的确认。若双方尚未确认就收到业务帧，客户端立即断开。确认状态只存在于当前会话内。程序无法判断用户是否真的通过独立渠道逐组比较了安全码。

每个方向、每个通道独立运行以下步骤。链密钥已经是 32 字节 HKDF 输出，可直接用于 HKDF-Expand。

```text
step = HKDF-Expand-SHA256(chain, "webim symmetric ratchet v3", 64)
frame_key = step[0..32]
next_chain = step[32..64]
```

每条控制指令、文字、文件元数据和分片都使用独立的帧密钥。仅在加密成功或解密认证通过后才提交下一把链密钥及计数器。浏览器若未能发送密文则丢弃整个会话。安全码从初次握手独立派生，在本次会话中保持不变。

WIM3 在每个通道独立维护 DH 根。首次由房主更新 DH 公钥，在收到对方通过认证的新 DH 头后，下次发送生成新私钥并更换发送链。每帧有 32 字节经认证的公钥头。单向连续发送时只更新对称链。双方应同时更新前端。详见[协议评估与审计范围](security-review.md)。

<a id="nonce"></a>
### AES-GCM 隐式 nonce 与传输约束

每次配对都生成新的临时 X25519 密钥。HKDF 的 info 包含协议版本、发送方角色和通道 ID，分别为三个通道的两个方向派生 6 把独立的初始链密钥。对端持有对应链密钥和同步的接收计数器。

- **布局**：96 位 nonce 为 `0x00000000 || uint64_be(seq)`。每条新链从 0 开始，使用当前计数器加 1 构造 nonce，因此首帧使用 1。控制通道最初交换的公钥不计数，加密的 `ready` 才是该方向的首帧。
- **交付顺序**：帧内不携带 nonce。发送端每次加密后必须按顺序发送一条完整的 DataChannel 消息，接收端按交付顺序逐条解密一次。保持 `ordered: true`，且不设置 `maxRetransmits` 或 `maxPacketLifeTime`。底层重传由 WebRTC 处理；不同通道之间无需排序。
- **失败处理**：若某一帧被跳过，后续帧的隐式 nonce 将不匹配。发送失败、认证失败或计数器无法再递增时，关闭会话，重新配对生成新密钥，禁止回退计数器或沿用旧密钥从头计数。
- **前缀选择**：AES-GCM 要求同一密钥下的 nonce 唯一。每帧派生新密钥，同一条链内仍使用单调计数器，因此保留固定零前缀。随机前缀还需双方同步，不能替代防回绕和密钥隔离。若将来允许乱序或部分可靠传输，需先设计显式序列号及防重放机制。

### 连接码字符集与校验位

连接码固定为 8 位。服务端从 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789` 中独立、均匀地随机抽取每一位，排除易混淆的 `I/O/1/0`。前端去除空白并将 ASCII 小写转大写，服务端在查表前检查长度和字符集。

保留全部 40 位随机性。若第 8 位由前 7 位计算得到，虽能发现部分输入错误，有效空间会从 32⁸ 减至 32⁷，猜中某个有效码的概率增至原来的 32 倍。格式正确但输错的码仍可能对应他人会话，因此配对后应通过可信渠道核对安全码。
