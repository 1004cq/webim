use crate::{i18n::Language, Icon};
use leptos::prelude::*;

#[derive(Clone, Copy, PartialEq)]
enum Topic {
    Faq,
    Privacy,
    Disclaimer,
}

impl Topic {
    fn title(self, lang: Language) -> &'static str {
        match self {
            Self::Faq => lang.choose("常见问题", "FAQ"),
            Self::Privacy => lang.choose("隐私政策", "Privacy Policy"),
            Self::Disclaimer => lang.choose("免责声明", "Disclaimer"),
        }
    }

    fn sections(self) -> &'static [Section] {
        match self {
            Self::Faq => FAQ,
            Self::Privacy => PRIVACY,
            Self::Disclaimer => DISCLAIMER,
        }
    }
}

#[derive(Clone, Copy)]
pub struct Information {
    dialog: NodeRef<leptos::html::Dialog>,
    selected: RwSignal<Option<Topic>>,
    lang: RwSignal<Language>,
}

impl Information {
    pub fn new(lang: RwSignal<Language>) -> Self {
        Self {
            dialog: NodeRef::new(),
            selected: RwSignal::new(None),
            lang,
        }
    }

    pub fn links(self) -> impl IntoView {
        view! {
            <nav class="info-links" aria-label=move || self.lang.get().choose("帮助与条款", "Help and policies")>
                {[Topic::Faq, Topic::Privacy, Topic::Disclaimer].into_iter().map(|topic| view! {
                    <button class="plain" type="button" aria-haspopup="dialog" aria-controls="information"
                        on:click=move |_| {
                            self.selected.set(Some(topic));
                            if let Some(dialog) = self.dialog.get_untracked() {
                                let _ = dialog.show_modal();
                            }
                        }>
                        {move || topic.title(self.lang.get())}
                    </button>
                }).collect_view()}
            </nav>
        }
    }

    pub fn dialog(self) -> impl IntoView {
        view! {
            <dialog id="information" node_ref=self.dialog aria-labelledby="info-title"
                on:close=move |_| {
                    // A queued close event can arrive after another topic opens.
                    if self.dialog.get_untracked().is_some_and(|dialog| !dialog.open()) {
                        self.selected.set(None);
                    }
                }>
                <form method="dialog" class="info-heading">
                    <h2 id="info-title">{move || self.selected.get().map(|t| t.title(self.lang.get()))}</h2>
                    <button class="plain" aria-label=move || self.lang.get().choose("关闭", "Close")>
                        <Icon path="M6 6l12 12M18 6 6 18"/>
                    </button>
                </form>
                {move || self.selected.get().map(|topic| {
                    let lang = self.lang.get();
                    view! {
                        <div class="info-body" tabindex="0">
                            {topic.sections().iter().map(|section| {
                                let (title, body) = if lang.english() {section.en} else {section.zh};
                                if topic == Topic::Faq {
                                    view! {<details><summary>{title}</summary><p>{body}</p></details>}.into_any()
                                } else {
                                    view! {<section><h3>{title}</h3><p>{body}</p></section>}.into_any()
                                }
                            }).collect_view()}
                        </div>
                    }
                })}
            </dialog>
        }
    }
}

struct Section {
    zh: (&'static str, &'static str),
    en: (&'static str, &'static str),
}

const FAQ: &[Section] = &[
    Section {
        zh: ("怎样开始聊天？", "无需注册。一方创建 8 位连接码，通过可信渠道发给对方。另一方在 5 分钟内输入并加入。连接后，双方还要核对安全码。"),
        en: ("How do I start a chat?", "No account is needed. Create an 8-character code and share it privately. The other person has 5 minutes to join. Then compare your safety codes."),
    },
    Section {
        zh: ("连接码为什么失效了？", "连接码只能使用一次。请检查是否输错、已过期或已被使用。如果有陌生人加入，立即断开并创建新码。"),
        en: ("Why was my code rejected?", "Check for typing errors. Codes expire after 5 minutes and work only once. If someone unexpected joins, disconnect and create a new code."),
    },
    Section {
        zh: ("为什么不能发送消息或文件？", "请通过电话或当面逐组核对四组安全码。完全一致时，双方都点击「已核对安全码」才能发送。如果不一致，请立即断开。"),
        en: ("Why can’t I send messages or files?", "Compare all four groups of the safety code by phone or in person. If they match, both people must select “I’ve checked the safety code”. Disconnect immediately if they differ."),
    },
    Section {
        zh: ("切换浏览器后一直在等待怎么办？", "请切回创建连接码的浏览器，必要时再回到加入方。加入后有 5 分钟可恢复配对。如果手机反复回收页面，请用两台设备尝试。"),
        en: ("Why am I still waiting after switching browsers?", "Return to the browser that created the code, then switch back if needed. Pairing can resume for 5 minutes after joining. If your phone keeps discarding pages, try two devices."),
    },
    Section {
        zh: ("两边都在线却连不上怎么办？", "保持两个页面打开，检查网络是否限制 WebRTC。中继不可用时，部分网络无法直连。可以切换 Wi-Fi 或移动网络，再创建新码。"),
        en: ("Why can’t we connect when both of us are online?", "Keep both pages open. Some networks block WebRTC or require a relay that may be unavailable. Try another Wi-Fi or mobile network and create a new code."),
    },
    Section {
        zh: ("文件有大小限制吗？", "单个文件最大 64 MiB。传输期间请保持双方页面打开。传输中断后需要重新发送，暂不支持断点续传。"),
        en: ("Is there a file size limit?", "Each file can be up to 64 MiB. Keep both pages open during the transfer. Interrupted transfers must start over."),
    },
    Section {
        zh: ("刷新后还能找回聊天记录吗？", "不能。进入聊天后，刷新或断开会清空本页消息和草稿。请提前下载需要保留的文件。已下载的文件仍在设备上。"),
        en: ("Can I recover a chat after refreshing?", "No. Once connected, refreshing or disconnecting clears messages and drafts from this page. Download files you want to keep first. Existing downloads stay on your device."),
    },
];

const PRIVACY: &[Section] = &[
    Section {
        zh: ("自动清除", "默认关闭。可为接下来发送的消息和文件选择清除时间，两端各自从内容显示时计时。后台暂停期间可能延迟到页面恢复。此功能只清理聊天页面，无法擦除截图、下载、转发或其他副本，也不能强制修改过的客户端删除数据。"),
        en: ("Auto-delete", "Off by default. Choose a lifetime for future outgoing messages and files. Each device starts its timer on display. A suspended page may clear on return. This only removes items from chat, not screenshots, downloads or other copies. Modified clients may keep them."),
    },
    Section {
        zh: ("仅用 TURN 中继", "在配对前勾选，限制此浏览器只使用中继候选，不向对方提供直连地址。双方都要隐藏 IP 时需各自勾选。中继不可用时连接会停止。网络服务商和中继仍可能知道你的 IP。"),
        en: ("TURN only", "Enable before pairing to withhold direct candidates from your peer. Each person must opt in to protect their own IP. Pairing stops if TURN is unavailable. Providers and relays can still see network addresses."),
    },
    Section {
        zh: ("聊天内容", "webim 无需注册。浏览器在发送前对文字、文件名和文件内容进行端到端加密。信令服务不保存聊天历史。对方可以保存、截图或转发收到的内容。"),
        en: ("Chat content", "webim requires no account. Your browser encrypts messages, file names and file contents end to end before sending. The signaling service keeps no chat history. Recipients can save, capture or share what they receive."),
    },
    Section {
        zh: ("浏览器存储", "浏览器使用 localStorage 保存语言、外观偏好和配对期间的连接码、角色、到期时间、尝试序号、中继选项及短期轮换凭据。配对取消或加密连接建立时会清除本地恢复凭据。聊天密钥、消息和文件不会写入这项存储。"),
        en: ("Browser storage", "Local storage holds language and theme settings. During pairing it also holds the code, role, expiry, attempt number, relay choice and rotating credentials. Canceling or establishing the encrypted connection clears the local credentials. Chat keys, messages and files stay out of local storage."),
    },
    Section {
        zh: ("配对与保留时间", "信令服务暂存连接码、连接标识、恢复凭据摘要和建立连接所需的网络信息。连接码 5 分钟内有效，加入后可恢复配对 5 分钟。服务收到握手完成通知后清除恢复凭据和协商描述。过期数据不再用于配对，实际删除可能延迟。"),
        en: ("Pairing and retention", "The signaling service temporarily stores codes, connection IDs, credential digests and network details. Codes last 5 minutes. Recovery lasts 5 minutes after joining. On receiving the handshake completion notice, the service removes credentials and session descriptions. Expired records cannot be used for pairing and may be deleted later."),
    },
    Section {
        zh: ("网络与服务提供商", "对方可能获知你的 IP 地址。根据部署方式，AWS 或 Cloudflare 可处理 IP 地址、连接时间和流量等信息。Cloudflare 信令使用 IP 地址的哈希值限制滥用。无法直连时，TURN 中继会转发加密数据。"),
        en: ("Networks and providers", "The other person may learn your IP address. Depending on the deployment, AWS or Cloudflare may process IP addresses, connection times and traffic volumes. Cloudflare signaling uses a hash of the IP address to limit abuse. A TURN relay may forward encrypted data if a direct connection fails."),
    },
    Section {
        zh: ("如何清除数据", "断开连接可清空本页聊天。在浏览器中清除本站数据可移除偏好和残留的配对凭据，也会使配对无法自动恢复。下载文件需在设备上另行删除。你无法远程删除对方保存的副本。"),
        en: ("Your controls", "Disconnect to clear this page’s chat. Clearing site data removes settings and any remaining pairing credentials, preventing automatic recovery. Delete downloads separately on your device. You cannot remotely erase copies kept by the other person."),
    },
];

const DISCLAIMER: &[Section] = &[
    Section {
        zh: ("请核实对方身份", "连接码只能帮助两台设备配对。点击确认无法代替实际核对。请通过可信渠道核实对方身份和安全码，无法确认时请断开连接。"),
        en: ("Verify who you are talking to", "A connection code pairs devices. Clicking a button cannot verify a person’s identity. Check the person and the safety code over a trusted channel. Disconnect if you cannot verify them."),
    },
    Section {
        zh: ("保护设备与内容", "端到端加密无法阻止设备上的恶意软件、截屏或对方转发。请勿打开来源不明的文件或链接。访问外部网站时适用该网站的隐私政策。"),
        en: ("Protect your device and content", "End-to-end encryption cannot prevent device malware, screenshots or sharing by recipients. Avoid unfamiliar files and links. External sites apply their own privacy policies."),
    },
    Section {
        zh: ("连接与数据丢失", "网络限制、浏览器休眠或服务中断可能导致连接或文件传输失败。webim 不提供聊天备份或离线投递。请另行保存重要资料，紧急情况请使用可靠的备用联系方式。"),
        en: ("Availability and data loss", "Network restrictions, browser suspension or outages can interrupt chats and transfers. webim offers no chat backups or offline delivery. Save important information separately and use a reliable alternative for emergencies."),
    },
    Section {
        zh: ("合理使用与责任", "请遵守适用法律，尊重他人隐私和知识产权，仅分享有权发送的内容。本声明不限制适用法律保障的权利，也不免除依法不得免除的责任。"),
        en: ("Responsible use and liability", "Follow applicable laws, respect privacy and intellectual property, and share only material you are entitled to send. This notice does not limit statutory rights or exclude liability that cannot lawfully be excluded."),
    },
];
