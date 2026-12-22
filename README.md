# webim

无账号的双人加密聊天。一个浏览器创建 8 位连接码，另一个在 5 分钟内输入加入。连接后，请通过电话或当面逐组核对双方显示的 **安全码**。一致时双方点击「已核对安全码」才能发送消息和文件。如果不一致，立即断开。

支持文字、独立的 HTTP(S) 网址卡片、文件下载、图片和视频预览。首次打开时按浏览器语言显示简体中文或英文，外观跟随系统。在页面顶部可直接切换语言和外观，连接和草稿会保留。localStorage 保存语言、外观偏好和配对期间的短期恢复凭据。

## 安全选项

- **强制 Cloudflare TURN**。双方创建、加入、恢复配对时只能使用认证的 turn.cloudflare.com 中继。取不到凭据、超出配额或中继不可用时停止配对，不尝试直连。首页显示配对进度，聊天页分别显示加密连接和安全码核对状态。短暂掉线时暂停发送，20 秒未恢复则结束会话。
- **文件回执**。短暂掉线时暂停排队，恢复后继续传输。对方浏览器完整接收并返回加密回执后，发送方才显示文件气泡。回执不能证明对方已阅读或保存。最后一帧排队后 60 秒仍未收到回执，会提示向对方确认，聊天可以继续。双方都应更新客户端，旧版接收方无法返回回执。
- **自动清除**默认关闭，可为接下来发送的文字、链接和文件设置 30 秒、5 分钟或 1 小时。两端各自从显示时开始计时，页面暂停可能延迟清除。截图和已保存副本不受影响。
- **WIM3** 使用每通道独立的 DH 棘轮与逐帧对称棘轮。旧版无法互通，双方需刷新并重新配对。此实现仍待独立审计。详见[协议、安全边界与审计说明](docs/security-review.md)。

## 同一台手机上配对

1. 在 Safari 创建连接码，切到 Chrome，在 5 分钟内输入加入。看到等待恢复提示后，切回 Safari。
2. 如果系统已暂停 Chrome，再切回 Chrome 让它处理邀请，必要时再回 Safari。等待期间不要点取消，也不要把已使用的码发给其他人。
3. 两个浏览器都显示安全码后，核对并分别点击确认。只有配对阶段支持断线或重载恢复。进入聊天后刷新会清空会话。

每个浏览器的同源存储只保留一份待恢复凭据。禁用或清除站点存储后，整页被回收就需要重新配对。双方仍需能运行 WebRTC 并建立可用的网络路径。如果每次切换都回收页面，或两个浏览器始终无法完成实时握手，建议改用两台设备。

## 本地启动

需要 Rust stable、Trunk 0.21.14、Node.js 24.2+ 和 Java 21。完整浏览器测试还需要在隔离环境运行本机 coturn。以下命令从仓库根目录执行。

先在一个终端启动 [DynamoDB Local](https://docs.aws.amazon.com/amazondynamodb/latest/developerguide/DynamoDBLocal.DownloadingAndRunning.html)，或用以下方式运行内存实例。仅在受信任的开发环境中使用，避免对外开放 8765 端口。

```sh
mkdir -p /tmp/webim-db && cd /tmp/webim-db
curl -fsSL https://s3.us-west-2.amazonaws.com/dynamodb-local/dynamodb_local_latest.tar.gz | tar -xz
java -Djava.library.path=./DynamoDBLocal_lib -jar DynamoDBLocal.jar -inMemory -sharedDb -port 8765
```

在另一个终端构建前端并启动本地服务。首次运行 Trunk 会获取匹配的 wasm-bindgen，Release 构建还会下载 [Binaryen 123](https://github.com/WebAssembly/binaryen/releases/tag/version_123) 的 wasm-opt。构建机需能访问 GitHub Releases，或预装对应版本。

```sh
rustup target add wasm32-unknown-unknown
cargo install trunk --version 0.21.14 --locked
(cd frontend && NO_COLOR=true trunk build --release --locked)
cd signaling
npm ci
npm start
```

手工配对前，在本地 Node 服务的环境中配置 Cloudflare 的 `TURN_KEY_ID` 和 `TURN_KEY_API_TOKEN` 并重启。浏览器自动测试只使用回环测试中继，参见[复现说明](docs/security-review.md)。在两个独立浏览器或隔离的浏览器上下文中打开[本地页面](http://127.0.0.1:3000) 即可配对。本地 Node 服务同时托管前端和同源的 `/signal` WebSocket，自动建表，和 Lambda 共用 `src/service.js`。本地不需要 AWS 凭据。修改前端后重新构建、刷新页面。跨设备访问请用 HTTPS 和 WSS。

## 更新 Cloudflare Pages 前端

在仓库根目录执行以下命令，使用独立的信令子域名。

```sh
WEBIM_SIGNAL_URL=wss://signal.cq.je/signal bash scripts/amplify-build.sh
```

将 `frontend/dist` 的内容发布到 Pages，确保根目录包含 `index.html`、`_headers` 和 `snippets/`。前端发布不会更新信令 Worker。先更新 Worker 并保留 `/signal` 路由、`SIGNALING` Durable Object 绑定及存储。必须在 Worker 设置 `TURN_KEY_ID` 与 `TURN_KEY_API_TOKEN`，后者使用 Secret。双方均需刷新到新版。

Worker 按 UTC+8 自然日分别限制配对授权和上游 TURN 凭据请求，各 200 次。创建和首次加入各预扣一次授权，命中缓存也计数。通过身份校验的恢复和原加入请求重试不重复扣除授权。原页面单独等待时可复用内存中的凭据，重载后重新获取。未命中缓存时，上游请求仍受独立预算限制。以上预算不能限制实际中继流量费用。

首页的 Open Graph 和 X 卡片使用同一张 1200 × 630 PNG。更换标志时，按 `scripts/share-card.html` 顶部说明重新渲染，并更新 `frontend/index.html` 和预览测试中的图片地址。发布后检查正式域名返回的 HTML 和 PNG，再刷新分享平台缓存。

## 部署到 AWS

发布前请查阅 [上线检查清单](docs/launch-checklist.md)，其中包括本地预检、费用告警参数、部署后只读核查和两台设备的验收步骤。

部署会创建计费资源。准备好 AWS 凭据、SAM CLI 和 Node.js 24。在仓库根目录运行以下命令，选择目标区域和栈名，并允许 SAM 创建 Lambda 执行角色。

```sh
cd signaling
sam validate --lint --region us-east-1
npm_config_omit=dev sam build
sam deploy --guided
```

1. 保存栈输出的 `WebSocketUrl`（形如 `wss://<api-id>.execute-api.<region>.amazonaws.com/prod`）。SAM 创建 API Gateway WebSocket、Lambda、两张按需计费的 DynamoDB 表，并启用 TTL。
2. 在 Amplify Hosting 连接包含本项目的 Git 分支，使用仓库根目录的 `amplify.yml`。设置环境变量 `WEBIM_SIGNAL_URL` 为上一步的完整 URL。无需后端构建阶段或单页应用重写。
3. 在 Lambda 的受保护环境中提供 Cloudflare 的 `TURN_KEY_ID` 和 `TURN_KEY_API_TOKEN`，只给信令服务使用。更换信令地址时同步审核两份 CSP 的 connect-src 及部署测试。不要设置前端 `WEBIM_ICE_SERVERS`，构建将拒绝静态 ICE 列表。
4. 触发构建。Amplify 发布 `frontend/dist`。变量在编译时注入，修改后须重新部署。在两台设备打开 HTTPS 地址，确认安全码一致，双向发送文字、图片及文件，再用旧码验证拒绝加入。

删除测试环境时，在 Amplify 删除应用并在 signaling 目录执行 `sam delete --stack-name <栈名>`。上线前根据预期并发调整路由限流和费用告警。匿名信令端点应保持请求正文跟踪关闭。

## 浏览器安全策略

Amplify 从仓库根目录的 `customHttp.yml` 读取响应头。脚本和样式表仅允许同源加载，禁止内联脚本、内联事件处理器和 JavaScript 字符串求值。Rust 前端需要浏览器编译 WebAssembly，因此 `script-src` 单独允许 `'wasm-unsafe-eval'`。不支持这项权限的旧浏览器可能无法启动。

请从 `frontend/` 运行 Trunk，保留 `Trunk.toml` 中的构建钩子。它用 Node.js 把带哈希的 JS 和 WASM 文件名写入同源启动模块。发布时上传完整的 `dist` 目录，包括启动模块和 `snippets/`。只替换响应头会让旧版页面中的内联启动脚本被浏览器拦截。

`connect-src` 允许同源请求以及所有 HTTPS 和 WSS 目标。如部署只使用固定的信令服务，可将这两个协议来源收窄至实际需要的域名。

## 传输与安全边界

- Rust / Leptos 0.7 CSR 管理界面和状态，wasm-bindgen 接入浏览器 WebSocket、WebRTC 和文件 API。DynamoDB 条件事务一次性消费连接码。未使用的码自创建起 5 分钟内可加入，消费后只有原双方可以在加入后 5 分钟内恢复，重连不续期。服务主动校验房间和 15 分钟连接映射的有效期，TTL 仅负责异步回收。
- 配对时浏览器临时保存连接码、角色、到期时间、尝试序号和轮换凭据，不保存聊天密钥、消息或文件。请勿分享凭据。取消或加密就绪时清除本地凭据，过期后即使记录仍在，服务端也拒绝恢复。
- 为支持两个 WebSocket 错时在线，房间临时保存双方各一份经过校验的 SDP，可能包含 ICE 凭据和网络地址。重新协商时清除旧 SDP，服务端收到加密就绪通知时移除 SDP 和恢复凭据。通知丢失时依靠到期检查和 TTL 回收。详见[配对恢复机制](docs/webim-aws.md#pairing-recovery)。
- 三个可靠有序的 DataChannel 分别传控制、文字、文件。双方在控制通道交换临时 X25519 公钥，以双方有序公钥作为 HKDF-SHA256 的盐，从共享秘密派生双向、分通道的 6 把初始链密钥和独立安全码。每帧通过 HKDF 派生一次性 AES-256-GCM 密钥并更新对应的链密钥。新旧协议不兼容，双方需使用新版前端。[隐式 nonce](docs/webim-aws.md#nonce) 依赖单个通道内可靠、有序的交付，计数器耗尽或认证失败即关闭。连接码不参与派生。
- 加密握手完成后关闭信令连接。人工确认及其回执通过加密控制通道传递，断开后必须重新核对。信令服务可见配对与网络元数据，中继服务可见 IP 地址。未独立核对安全码时，无法排除中间人。链接卡片仅解析网址，不向目标站点请求预览。
- 文件名、类型和分片都加密。每帧含认证标签最多 16 KiB，发送缓存超过 512 KiB 时等到降至 128 KiB 后继续。单文件上限为 64 MiB，接收在内存中组装，预览依赖浏览器编解码能力。传输期间保持双方页面打开，不支持断点续传或离线投递。
- 进入聊天后，断开、刷新或离开页面会释放当前会话和临时文件链接。对方可以保存收到的内容。

## 验证

完整本地预检使用 `bash scripts/check-launch.sh`。先启动 DynamoDB Local，保持 3000 端口空闲。所需工具见[上线检查清单](docs/launch-checklist.md)。预检不需要 AWS 凭据。

### 单独运行测试

保持上述本地数据库和服务运行。从根目录执行以下命令。

```sh
(cd frontend && cargo fmt --check && cargo test --locked)
(cd signaling && npm test)
node --test tests/*.test.mjs
python -m pip install playwright pyyaml
python -m playwright install chromium --only-shell
python tests/e2e.py
```

Rust 测试检查逐帧密钥更新、方向和通道隔离、篡改与重放。Node 测试验证 Lambda 路由、日志、连接码并发消费和过期边界。浏览器测试在两个独立上下文中验证主题、配对、双向通信、实际下载文件的 SHA-256、媒体解码、脚本来源、断开通知、刷新清空和旧码拒绝。

本地浏览器测试另行模拟移动端 WebSocket 交替断线、整页重载、加入回执丢失和密钥交换中断。真实 iOS 的页面回收和网络策略仍需按清单在真机验证。

原始方案见 [docs/webim-aws.md](docs/webim-aws.md)。
