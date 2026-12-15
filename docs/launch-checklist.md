# webim 上线检查清单

## 1. 信令部署（SAM）

```bash
cd signaling
sam validate --lint
sam build
sam deploy --guided
```

- [ ] 记录输出的 `WebSocketUrl`（形如 `wss://xxx.execute-api.region.amazonaws.com/prod`）
- [ ] 确认 DynamoDB 表已创建并启用 TTL
- [ ] 确认 API Gateway 数据跟踪已关闭
- [ ] 设置 CloudWatch 费用告警

## 2. 前端部署（Amplify）

- [ ] 连接 GitHub 仓库 `1004cq/webim`
- [ ] 设置环境变量：
  - `WEBIM_SIGNAL_URL` = 上一步的 WebSocket URL
  - （可选）`WEBIM_ICE_SERVERS`
- [ ] 确认使用仓库根目录的 `amplify.yml`
- [ ] 触发构建并成功部署
- [ ] 记录 Amplify 域名（HTTPS）

## 3. 功能验证

在两台设备上打开部署后的 HTTPS 地址：

- [ ] 一方创建连接码，另一方在 5 分钟内加入
- [ ] 核对双方安全码一致
- [ ] 双向发送文字消息
- [ ] 发送图片，确认预览正常
- [ ] 发送文件（小于 64 MiB），确认下载正常
- [ ] 使用旧连接码尝试加入，确认被拒绝
- [ ] 断开连接后，对方能收到通知
- [ ] 刷新页面后会话清空

## 4. 安全检查

- [ ] 信令服务不记录消息明文
- [ ] 连接码为一次性使用
- [ ] 安全码不一致时可手动断开
- [ ] HTTPS 已启用
- [ ] 无不必要的第三方脚本

## 5. 清理（测试环境）

```bash
# 删除 Amplify 应用
# 删除 SAM 栈
cd signaling
sam delete --stack-name <栈名>
```

---

完成以上项目后，项目即可对外提供使用。
