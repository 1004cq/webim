#[derive(Clone, Copy)]
pub struct Language {
    english: bool,
}

impl Language {
    pub fn new(english: bool) -> Self {
        Self { english }
    }

    pub fn english(self) -> bool {
        self.english
    }

    pub fn choose(self, zh: &'static str, en: &'static str) -> &'static str {
        if self.english {
            en
        } else {
            zh
        }
    }

    // Keep protocol events language-neutral so an active timer, transfer or
    // error can be rendered again when the language changes.
    pub fn status(self, event: &str) -> String {
        let (key, value) = event.split_once(':').unwrap_or((event, ""));
        match key {
            "random" => self.choose(
                "浏览器安全随机数不可用",
                "Secure randomness is unavailable in this browser.",
            ),
            "relay_down" => self.choose("中继不可用", "Unavailable"),
            "offline" => self.choose("未连接", "Not connected"),
            "disconnected" => self.choose("已断开", "Disconnected"),
            "waiting" => self.choose("已获取中继凭据", "Credentials ready"),
            "relaying" => self.choose("正在连接中继…", "Connecting to relay…"),
            "retrying" => self.choose("正在恢复配对…", "Resuming pairing…"),
            "connected" => self.choose("已加密连接", "Connected · Encrypted"),
            "interrupted_link" => self.choose("连接中断，正在恢复…", "Reconnecting…"),
            "lost" => self.choose("连接已丢失，请重新配对。", "Connection lost. Pair again."),
            "connecting" => {
                self.choose("正在连接信令服务…", "Connecting to the signaling service…")
            }
            "format" => self.choose("请输入有效的 8 位连接码", "Enter a valid 8-character code."),
            "invalid" => self.choose(
                "连接码无效、已过期或已被使用",
                "Invalid, expired or already used code.",
            ),
            "unavailable" => self.choose(
                "信令服务不可用，请稍后重试",
                "Signaling is unavailable. Try again later.",
            ),
            "relay" => self.choose(
                "TURN 中继不可用，已停止连接。未尝试直连。",
                "TURN unavailable. Stopped without trying a direct connection.",
            ),
            "limited" => self.choose(
                "请求过多，请稍后再试。",
                "Too many requests. Please try later.",
            ),
            "failed" => self.choose(
                "连接失败，请检查网络并重新配对",
                "Connection failed. Check your network and try again.",
            ),
            "left" => self.choose("对方已断开连接", "The other person disconnected."),
            "endpoint" => self.choose(
                "请配置安全的 WebSocket 信令地址",
                "Configure a secure WebSocket endpoint.",
            ),
            "expired" => self.choose(
                "连接码已过期，请重新创建",
                "Code expired. Create a new code.",
            ),
            "peer_wait" => self.choose(
                "连接码已使用，等待对方恢复。请切回另一个浏览器，必要时再切回来。",
                "Code accepted. Switch back to the other browser, then return here if needed.",
            ),
            "securing" => self.choose("正在建立加密通道…", "Setting up encryption…"),
            "manual" => self.choose(
                "请手动选择并复制连接码",
                "Select and copy the code manually.",
            ),
            "auth" => self.choose(
                "数据验证失败，连接已关闭",
                "Authentication failed. Connection closed.",
            ),
            "busy" => self.choose("请稍后再发送", "Please wait before sending again."),
            "limit" => self.choose("文件不能超过 64 MiB", "Files must be 64 MiB or smaller."),
            "sending" => self.choose("正在发送…", "Sending…"),
            "awaiting_receipt" => self.choose("等待对方接收…", "Waiting for receipt…"),
            "unconfirmed" => self.choose(
                "未收到文件回执，请向对方确认。",
                "No file receipt. Check with the other person.",
            ),
            "interrupted" => self.choose(
                "传输中断，请重新连接",
                "Transfer interrupted. Reconnect to try again.",
            ),
            "upload" => return format!("{} {value}", self.choose("发送中", "Sending")),
            "download" => return format!("{} {value}", self.choose("接收中", "Receiving")),
            "copy" | "copied" if !value.is_empty() => {
                let action = if key == "copied" {
                    self.choose("已复制", "Copied")
                } else {
                    self.choose("点击复制", "Click to copy")
                };
                return if self.english {
                    format!("{action} · Expires in {value}")
                } else {
                    format!("{action} · {value} 后过期")
                };
            }
            _ => "",
        }
        .to_owned()
    }
}
