mod crypto;
mod i18n;
mod information;
use i18n::Language;

use crypto::Session;
use leptos::prelude::*;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/webrtc.js")]
extern "C" {
    fn connect(keys: Session, code: &str, url: &str, notify: JsValue);
    fn resume_saved(keys: Session, url: &str, notify: JsValue) -> bool;
    fn disconnect();
    fn copy(code: &str);
    fn confirm_safety();
    fn send_text();
    fn send_file();
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = window, js_name = selectTheme)]
    fn select_theme(mode: &str);
    #[wasm_bindgen(js_namespace = window, js_name = themeMode)]
    fn theme_mode() -> String;
    #[wasm_bindgen(js_namespace = window, js_name = isEnglish)]
    fn is_english() -> bool;
    #[wasm_bindgen(js_namespace = window, js_name = setEnglish)]
    fn set_english(english: bool);
}

#[wasm_bindgen(start)]
pub fn main() {
    console_error_panic_hook::set_once();
    leptos::mount::mount_to_body(App);
}

#[component]
fn Icon(path: &'static str) -> impl IntoView {
    view! {<svg aria-hidden="true" viewBox="0 0 24 24"><path d=path/></svg>}
}
// Keep these as Rust expressions. Leptos 0.7 otherwise parses the
// static subtrees as HTML templates instead of creating nodes directly.
const LOGO: &str = "logo.svg";
const BRAND: &str = "webim";
const LOCK: &str =
    "M6 10h12q2 0 2 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3M12 15v2";
const SHIELD: &str = "M12 2 3.5 5.5V11c0 5 4 9 8.5 11 4.5-2 8.5-6 8.5-11V5.5ZM8.5 12l2.5 2.5 5-5";
const ARROW: &str = "M4 12h16m-7-7 7 7-7 7";

#[component]
fn App() -> impl IntoView {
    let lang = RwSignal::new(Language::new(is_english()));
    let tr = move |zh: &'static str, en: &'static str| move || lang.get().choose(zh, en);
    let mode = RwSignal::new(theme_mode());
    let (phase, set_phase) = signal(String::from("idle"));
    let (network, set_network) = signal(String::from("offline"));
    let status = move || lang.get().status(&network.get());
    let (info, set_info) = signal(String::new());
    let (error, set_error) = signal(String::new());
    let (timer, set_timer) = signal(String::new());
    let (code, set_code) = signal(String::new());
    let (verification, set_verification) = signal(String::new());
    let (upload, set_upload) = signal(String::new());
    let (download, set_download) = signal(String::new());
    let information = information::Information::new(lang);
    let help = NodeRef::<leptos::html::Dialog>::new();
    let chatting = move || phase.get() == "ready";
    let locked = move || !chatting() || verification.get() != "unlocked";
    let paused = move || network.get() != "connected";
    let disabled = move || locked() || paused();
    let confirmed = move || matches!(verification.get().as_str(), "local" | "both" | "unlocked");
    let waiting = move || phase.get() == "waiting";
    let notify = move || {
        Closure::<dyn Fn(String, String)>::new(move |event: String, data: String| {
            match event.as_str() {
                "network" => set_network.set(data),
                "verification" => set_verification.set(data),
                "timer" => set_timer.set(data),
                "error" => set_error.set(data),
                "upload" => set_upload.set(data),
                "download" => set_download.set(data),
                _ => {
                    // Verification belongs only to this live encrypted session.
                    set_verification.set(String::new());
                    set_error.set(String::new());
                    set_info.set(data);
                    set_phase.set(event);
                }
            }
        })
        .into_js_value()
    };
    // A discarded page can recover the pending ticket, never the chat keys.
    Effect::new(move |_| {
        if phase.get_untracked() == "idle" {
            if let Ok(keys) = Session::fresh() {
                resume_saved(
                    keys,
                    option_env!("WEBIM_SIGNAL_URL").unwrap_or(""),
                    notify(),
                );
            }
        }
    });
    let start = move |ticket: String| {
        if phase.get_untracked() != "idle" {
            return;
        }
        let Ok(keys) = Session::fresh() else {
            set_error.set("random".into());
            return;
        };
        set_error.set(String::new());
        set_network.set("connecting".into());
        set_phase.set("pending".into());
        set_info.set("connecting".into());
        connect(
            keys,
            &ticket,
            option_env!("WEBIM_SIGNAL_URL").unwrap_or(""),
            notify(),
        );
    };
    let join = move |ev: web_sys::SubmitEvent| {
        ev.prevent_default();
        let ticket = code
            .get_untracked()
            .split_whitespace()
            .collect::<String>()
            .to_ascii_uppercase();
        if ticket.len() != 8
            || !ticket
                .chars()
                .all(|c| "ABCDEFGHJKLMNPQRSTUVWXYZ23456789".contains(c))
        {
            set_error.set("format".into());
            return;
        }
        start(ticket);
    };
    let cancel = move |_| {
        disconnect();
        set_code.set(String::new());
    };
    view! {
        <header>
            <div class="brand">
                <img src=LOGO alt=BRAND/><span aria-hidden="true">{BRAND}</span>
            </div>
            <div class="preferences">
                <div class="preference-group" role="group" aria-label=tr("语言", "Language")>
                    {[(false, "中文", "简体中文", "zh-CN"), (true, "EN", "English", "en")].into_iter().map(|(english, label, name, locale)| view! {
                        <button type="button" class="plain" lang=locale aria-label=name title=name
                            aria-pressed=move || (lang.get().english() == english).to_string()
                            on:click=move |_| {
                                set_english(english);
                                lang.set(Language::new(english));
                            }>{label}</button>
                    }).collect_view()}
                </div>
                <div class="preference-group" role="group" aria-label=tr("外观", "Appearance")>
                    {[
                        ("light", "浅色", "Light", "M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"),
                        ("dark", "深色", "Dark", "M21 13A9 9 0 1 1 11 3a7.5 7.5 0 0 0 10 10Z"),
                        ("auto", "跟随系统", "System", "M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0ZM12 2v20"),
                    ].into_iter().map(|(key, zh, en, icon)| view! {
                        <button type="button" class="plain" data-mode=key aria-label=tr(zh, en) title=tr(zh, en)
                            aria-pressed=move || (mode.get() == key).to_string()
                            on:click=move |_| {
                                select_theme(key);
                                mode.set(key.to_string());
                            }>
                            <Icon path=icon/>
                        </button>
                    }).collect_view()}
                </div>
            </div>
            <button class="plain help" aria-haspopup="dialog" aria-label=tr("使用说明", "Help")
                on:click=move |_| {let _ = help.get_untracked().unwrap().show_modal();}>
                <Icon path="M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2.2Q12 12 12 14M12 17v.1"/>
                {tr("帮助", "Help")}
            </button>
        </header>
        <main>
            <section class="pair" hidden=chatting>
                <div class="intro" hidden=move || phase.get() != "idle">
                    <h1>{tr("私密聊天", "Private chat")}</h1>
                    <p>{tr("无需注册，用连接码开启双人聊天", "Connect with a code. No account needed.")}</p>
                </div>
                <div class="actions">
                    <div class="choices" hidden=move || phase.get() != "idle">
                        <section class="choice">
                            <h2>{tr("发起聊天", "Start a chat")}</h2>
                            <p>{tr("一次性连接码，5 分钟内有效。", "Your one-time code lasts 5 minutes.")}</p>
                            <button class="primary" on:click=move |_| start(String::new())>
                                <Icon path="M5 12h14M12 5v14"/>{tr("创建连接码", "Create a code")}
                            </button>
                        </section>
                        <div class="divider">{tr("或", "or")}</div>
                        <section class="choice">
                            <h2>{tr("加入聊天", "Join a chat")}</h2>
                            <p>{tr("输入对方分享的 8 位连接码。", "Enter the 8-character code you received.")}</p>
                            <form on:submit=join>
                                <input aria-label=tr("连接码", "Connection code") autocomplete="off" spellcheck="false"
                                    autocapitalize="characters" aria-describedby="pair-error"
                                    placeholder=tr("输入连接码", "Enter code") maxlength="12" enterkeyhint="go"
                                    prop:value=code on:input=move |ev| {set_code.set(event_target_value(&ev));set_error.set(String::new());}/>
                                <button class="outline">{tr("加入", "Join")}<Icon path=ARROW/></button>
                            </form>
                        </section>
                    </div>
                    <div class="waiting" hidden=move || matches!(phase.get().as_str(),"idle"|"ready")>
                        <h2 role="status">{move || if waiting() {lang.get().choose("等待对方加入","Waiting for a peer")} else {lang.get().choose("正在建立连接","Connecting…")}}</h2>
                        <p>{move || if waiting() {lang.get().choose("请通过可信渠道将连接码发给对方。","Share this code through a trusted channel.").to_owned()} else {lang.get().status(&info.get())}}</p>
                        <div hidden=move || !waiting()>
                            <button class="ticket" title=tr("复制连接码", "Copy code") on:click=move |_| copy(&info.get_untracked())>
                                <strong>{info}</strong><Icon path="M9 9h12v12H9zM15 5V3H3v12h2"/>
                            </button>
                            <p class="timer"><Icon path="M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M12 6v6l4 2"/>
                                {move || lang.get().status(&timer.get())}</p>
                        </div>
                        <button class="plain cancel" on:click=cancel>{tr("取消连接", "Cancel")}</button>
                    </div>
                    <div class="transport" role="status">
                        <Icon path=SHIELD/>"Cloudflare TURN · "{status}
                    </div>
                    <p class="error" id="pair-error" role="alert">{move || lang.get().status(&error.get())}</p>
                </div>
                <div class="privacy"><Icon path=LOCK/>{tr("端到端加密 · 不保存聊天记录", "End-to-end encrypted · No chat history")}</div>
            </section>
            <section class="chat" hidden=move || !chatting()>
                <div class="chat-head">
                    <div class="identity">
                        <b role="status"><Icon path=LOCK/>{status}</b>
                        <small>"Cloudflare TURN · "{move || if locked() {lang.get().choose("待核对", "Unverified")} else {lang.get().choose("已核对", "Verified")}}</small>
                        <strong hidden=locked>{info}</strong>
                    </div>
                    <button class="outline" on:click=cancel>
                        <Icon path="M12 2v10M6 5a9 9 0 1 0 12 0"/>{tr("断开连接", "Disconnect")}
                    </button>
                </div>
                <div class="verification" hidden=move || !locked()>
                    <div>
                        <div class="seal"><Icon path=SHIELD/></div>
                        <h2>{tr("核对安全码", "Check the safety code")}</h2>
                        <strong>{info}</strong>
                        <p>{tr("请通过电话或当面逐组核对。若安全码不一致，请立即断开连接。",
                            "Compare all four groups by phone or in person. If they differ, disconnect immediately.")}</p>
                        <button class="primary" type="button" disabled=move || confirmed() || paused() on:click=move |_| confirm_safety()>
                            {tr("已核对安全码", "I’ve checked the safety code")}
                        </button>
                        <p role="status">{move || match verification.get().as_str() {
                            "local" => lang.get().choose("已确认，等待对方核对…", "Waiting for the other person to confirm…"),
                            "peer" => lang.get().choose("对方已确认，请核对后确认。", "The other person confirmed. Check the code before confirming."),
                            "both" => lang.get().choose("双方已确认，正在解锁…", "Both confirmed. Unlocking…"),
                            _ => lang.get().choose("双方确认后才能发送消息和文件。", "Both people must confirm to send messages and files."),
                        }}</p>
                    </div>
                </div>
                <div id="messages" hidden=locked data-empty=tr("通道已就绪，发送第一条消息吧", "Connected. Send your first message.") role="log" aria-label=tr("消息", "Messages")></div>
                <div class="feedback" aria-live="polite">
                    {[upload, download].into_iter().map(|state| view! {
                        <label hidden=move || state.get().is_empty()>
                            {move || if paused() {
                                lang.get().choose("传输已暂停", "Transfer paused").to_owned()
                            } else {
                                lang.get().status(&state.get())
                            }}
                            <progress max="100" value=move || state.get().split_once(':')
                                .and_then(|(_, n)| n.strip_suffix('%').map(str::to_owned))></progress>
                        </label>
                    }).collect_view()}
                    <span role="alert">{move || lang.get().status(&error.get())}</span>
                </div>
                <label class="expiry" hidden=locked>
                    {tr("我发送的内容自动清除", "Auto-delete my messages and files")}
                    <select id="expiry" disabled=disabled>
                        <option value="0">{tr("关闭", "Off")}</option>
                        <option value="30">{tr("30 秒", "30 sec")}</option>
                        <option value="300">{tr("5 分钟", "5 min")}</option>
                        <option value="3600">{tr("1 小时", "1 hour")}</option>
                    </select>
                </label>
                <form class="compose" on:submit=move |ev| { ev.prevent_default(); send_text(); }>
                    <label class="attach" title=tr("发送文件", "Send a file")>
                        <Icon path="M21 11 11 21A6 6 0 0 1 3 12L14 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3L16 6"/>
                        <input id="attachment" type="file" aria-label=tr("发送文件", "Send a file") on:change=move |_| send_file()
                            disabled=move || disabled() || !upload.get().is_empty()/>
                    </label>
                    <input id="draft" disabled=disabled enterkeyhint="send" autocomplete="off" aria-label=tr("消息", "Messages") placeholder=move || if locked() {lang.get().choose("核对后即可发送", "Verify to send")} else {lang.get().choose("输入消息或链接", "Message or link")} maxlength="4000"/>
                    <button disabled=disabled aria-label=tr("发送", "Send")><Icon path="M12 20V4m-7 7 7-7 7 7"/></button>
                </form>
            </section>
        </main>
        <footer>
            {information.links()}
        </footer>
        <dialog node_ref=help aria-labelledby="help-title">
            <h2 id="help-title">{tr("使用说明", "Help")}</h2>
            <ol>
                <li>{tr("一方创建连接码，另一方在 5 分钟内输入并加入。每个码只能使用一次。", "Create a code and share it with the other person. They have 5 minutes to join. Each code works once.")}</li>
                <li>{tr("通过电话或当面核对安全码。一致时双方点击确认，不一致时立即断开。", "Compare safety codes by phone or in person. Both people must confirm a match. Disconnect if the codes differ.")}</li>
                <li>{tr("可发送文字、网址或最大 64 MiB 的文件。传输时请保持页面打开。", "Send messages, links and files up to 64 MiB each. Keep this page open during transfers.")}</li>
                <li>{tr("断开或刷新会清空本页聊天。已下载的文件仍保留在设备上。", "Disconnecting or refreshing clears the chat. Downloads stay on your device.")}</li>
            </ol>
            {information.links()}
            <form method="dialog"><button class="primary">{tr("知道了", "Got it")}</button></form>
        </dialog>
        {information.dialog()}
    }
}
