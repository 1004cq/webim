# webim 上线检查清单

本地检查验证代码、构建产物和配置。以下云端复选框留给每次实际发布，按目标账户、区域和版本分别记录。不要把连接码、聊天内容、密钥或凭据写进验收记录。

## 0. 本地预检

按 [README](../README.md#本地启动) 准备 Rust、Trunk、Node.js 和 DynamoDB Local（127.0.0.1:8765）。需要 SAM CLI、cfn-lint、Python 3 和 Chromium。保持 3000 端口空闲，从仓库根执行以下命令。

```bash
python -m pip install playwright pyyaml cfn-lint
python -m playwright install chromium --only-shell
bash scripts/check-launch.sh
```

脚本不部署或删除云资源。它会重新安装信令依赖并重建本地 dist，验证 Amplify 参数、告警模板、SAM 模板和 Lambda 包，运行 Rust、Node.js 和两个浏览器上下文的测试，并在退出时停止自己启动的本地服务。首次执行可能下载构建工具和依赖。DynamoDB Local 需独立运行。

## 1. 信令部署（SAM）

以下步骤仅在计划发布时执行，可能产生费用。记录 Git 提交、AWS 账户、区域、栈名及验收日期。

```bash
cd signaling
sam validate --lint --region "$AWS_REGION"
npm_config_omit=dev sam build
sam deploy --guided
```

- [ ] 记录栈输出的 `WebSocketUrl`（形如 `wss://xxx.execute-api.region.amazonaws.com/prod`）、`RoomsTable`、`ConnectionsTable`、`WebSocketApiId` 和 `WebSocketStage`。
- [ ] 确认两个 DynamoDB 表的 `expiresAt` TTL 状态都是 `ENABLED`。如为 `ENABLING`，等待后复查。
- [ ] 确认 API Gateway 阶段默认设置及各路由均未开启数据跟踪。

部署后可将上述栈名填入 `STACK_NAME`，使用以下只读命令复核。区域应与实际部署区域一致。

```bash
output() {
  aws cloudformation describe-stacks --stack-name "$STACK_NAME" --region "$AWS_REGION" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
output WebSocketUrl
for table in RoomsTable ConnectionsTable; do
  aws dynamodb describe-time-to-live --table-name "$(output "$table")" --region "$AWS_REGION"
done
aws apigatewayv2 get-stage --api-id "$(output WebSocketApiId)" --stage-name "$(output WebSocketStage)" \
  --region "$AWS_REGION" --query '[DefaultRouteSettings,RouteSettings]'
```

### 费用告警

[独立 CloudFormation 模板](../infra/billing-alarm.yaml) 使用 `AWS/Billing` 的 `EstimatedCharges`，统计整个计费账户本月预估美元费用。合并计费时可能覆盖多个账户。指标约每 6 小时更新，告警无法限制支出。

- [ ] 在计费偏好设置启用接收 CloudWatch 账单提醒，在 **us-east-1** 确认已有账单指标。
- [ ] 复用已有的有效告警，或在 **us-east-1** 单独创建告警栈。指定美元阈值及同区标准 SNS 主题 ARN，检查主题允许 CloudWatch 发布，订阅已确认。
- [ ] 验证告警有数据、通知动作和收件人。不要只根据模板校验结果勾选。

如需新建，从仓库根目录执行以下命令。部署前设置 `BILLING_STACK`、`THRESHOLD_USD`、`ALARM_TOPIC_ARN`。告警与信令分栈维护。

```bash
aws cloudformation deploy --region us-east-1 --stack-name "$BILLING_STACK" \
  --template-file infra/billing-alarm.yaml \
  --parameter-overrides "ThresholdUSD=$THRESHOLD_USD" "AlarmTopicArn=$ALARM_TOPIC_ARN"
```

## 2. 前端部署（Amplify）

- [ ] 在 Amplify Hosting 中连接 GitHub 仓库 `1004cq/webim`，核对发布分支和目标提交。
- [ ] 设置 `WEBIM_SIGNAL_URL` 为信令栈的完整 WSS 地址，包含阶段路径。
- [ ] 在信令服务配置 Cloudflare TURN 凭据，确认密钥不进入前端或日志。移除前端 `WEBIM_ICE_SERVERS`，核对凭据发放预算。
- [ ] 确认使用根目录的 `amplify.yml` 和 `customHttp.yml`，构建环境提供 Node.js，发布目录为 `frontend/dist`。不启用会把 WASM 或 JS 请求重写为 HTML 的规则。
- [ ] 触发构建并确认部署成功，记录 HTTPS 域名和实际提交。检查 WASM 响应类型为 `application/wasm`。

## 3. 功能验证

已有测试站点时可用 `python tests/e2e.py --url https://实际域名` 运行在线冒烟测试。它会创建短暂配对、传输合成数据，检查 HTTPS、WSS 和安全响应头。默认运行只访问本地页面。自动测试使用同一台机器上的两个独立浏览器上下文，仍需两台实际设备验证网络可达性。

在两台设备上打开部署后的 HTTPS 地址，至少一次使用不同网络。

- [ ] 一方创建连接码，另一方在 5 分钟内加入。
- [ ] 通过独立可信渠道核对双方安全码。确认前及仅一方确认时，两端的消息输入、发送按钮和文件选择均不可用。
- [ ] 安全码一致时双方分别点击「已核对安全码」，确认两端解锁。断开后重新配对应再次要求双方确认。
- [ ] 双向发送文字消息。
- [ ] 发送图片，确认预览正常。
- [ ] 发送小于 64 MiB 的文件，确认下载文件名和 SHA-256 一致。
- [ ] 传输中模拟短暂断网，确认暂停提示、恢复后文件完整，收到回执前发送方不显示文件气泡。未收到回执时应提示确认，避免自动重发。
- [ ] 使用旧连接码尝试加入，确认被拒绝。
- [ ] 断开连接后，对方能收到通知。
- [ ] 重新配对后刷新页面，确认消息、草稿和会话清空。

### 同设备 iOS 配对

- [ ] 同一台 iPhone 用 Safari 创建，切到 Chrome 加入，再切回 Safari。若对方被暂停，再切回 Chrome。核对安全码并双向发送消息。
- [ ] 在等待加入和加密协商期间分别重载页面。核对恢复后两边的安全码，确认第三个浏览器不能凭原码加入。
- [ ] 确认取消、加密就绪后本地恢复凭据已清除。聊天期间刷新后检查消息和草稿均已清空。

## 4. 安全检查

- [ ] 确认信令和云端日志没有消息明文、文件、完整请求体或密钥。
- [ ] 连接码只能消费一次，超过有效期不能加入。
- [ ] 安全码不一致时可以手动断开，未确认身份前不发送敏感信息。
- [ ] HTTPS 和 WSS 已启用。响应包含 HSTS、nosniff、no-referrer 和 X-Frame-Options DENY，CSP 禁止页面嵌入。
- [ ] 检查页面响应中的 CSP 仅为 WASM 编译允许 `wasm-unsafe-eval`，没有 `unsafe-eval` 或 `unsafe-inline`。首次加载和配对期间控制台无 CSP 违规。
- [ ] 浏览器网络面板没有加载第三方脚本。

## 5. 清理（仅测试环境）

- [ ] 确认账户、区域、应用及栈名，仅在测试结束且已获授权时删除测试 Amplify 应用和 SAM 栈。
- [ ] 仅清理本次测试专用的费用告警栈。保留共享告警和 SNS 主题。

```bash
cd signaling
sam delete --stack-name "$STACK_NAME" --region "$AWS_REGION"
```

## WIM3 版本发布核对

- [ ] 以 Linux x86-64 执行 `bash scripts/audit-deps.sh`。GitHub Security 工作流在 PR、主分支、版本标签和每周执行。将 `release-check` 设为主分支合并必需检查，并在托管平台确认仅允许通过检查的提交发布。单独提交工作流不会自动开启远端分支保护或阻止 Pages 直接发布。
- [ ] 核实 Amplify 构建机提供 Bash、Node、npm、tar、curl、sha256sum。RustSec 漏洞或 npm 高危及以上问题会令审计步骤失败。自托管 Pages 构建同样需要执行审计。检查两份 CSP 与生产 WSS 路径一致，不将凭据内嵌到前端。
- [ ] 预留最长 10 分钟让旧配对自然过期。先切换对应信令版本再切换前端。Cloudflare Worker 将已有房间迁移到分键存储，回滚前先排空新会话。客户端遇到版本混用时双方刷新，重新配对并核对安全码。
- [ ] 验证双方实际选中的 ICE 候选均为 relay、连接状态与核对状态各自正确、无中继时拒绝连接、轮换回执丢失、跨端自动清除及禁用自动清除。检查线上响应头、Worker 日志脱敏、提供商费用配置和 iOS 实机行为。
- [ ] 完成[独立审计委托和复测](security-review.md)，记录结论与残余风险。
