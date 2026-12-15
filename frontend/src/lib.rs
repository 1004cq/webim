mod crypto;
mod i18n;
use i18n::Language;

use crypto::Session;
use leptos::prelude::*;
use wasm_bindgen::prelude::*;

#[wasm_bindgen(module = "/src/webrtc.js")]
extern "C" {
    fn connect(keys: Session, code: &str, url: &str, ice: &str, notify: JsValue);
    fn disconnect();
    fn copy(code: &str);
    fn send_text();
    fn send_file();
}

#[wasm_bindgen]
extern "C" {
    #[wasm_bindgen(js_namespace = window, js_name = selectTheme)]
    fn select_theme(mode: &str);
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
const LOCK: &str =
    "M6 10h12q2 0 2 2v8q0 2-2 2H6q-2 0-2-2v-8q0-2 2-2ZM7 10V7a5 5 0 0 1 10 0v3M12 15v2";
const ARROW: &str = "M4 12h16m-7-7 7 7-7 7";

#[component]
fn App() -> impl IntoView {
    let lang = RwSignal::new(Language::new(is_english()));
    let tr = move |zh: &'static str, en: &'static str| move || lang.get().choose(zh, en);
    let toggle_language = move |_| {
        let english = !lang.get_untracked().english();
        set_english(english);
        lang.set(Language::new(english));
    };
    let (phase, set_phase) = signal(String::from("idle"));
    let (info, set_info) = signal(String::new());
    let (error, set_error) = signal(String::new());
    let (timer, set_timer) = signal(String::new());
    let (code, set_code) = signal(String::new());
    let (upload, set_upload) = signal(String::new());
    let (download, set_download) = signal(String::new());
    let help = NodeRef::<leptos::html::Dialog>::new();
    let chatting = move || phase.get() == "ready";
    let waiting = move || phase.get() == "waiting";
    let start = move |ticket: String| {
        if phase.get_untracked() != "idle" {
            return;
        }
        let Ok(keys) = Session::fresh() else {
            set_error.set("random".into());
            return;
        };
        set_error.set(String::new());
        set_phase.set("pending".into());
        set_info.set("connecting".into());
        let notify =
            Closure::<dyn Fn(String, String)>::new(move |event: String, data: String| match event
                .as_str()
            {
                "timer" => set_timer.set(data),
                "error" => set_error.set(data),
                "upload" => set_upload.set(data),
                "download" => set_download.set(data),
                _ => {
                    set_error.set(String::new());
                    set_info.set(data);
                    set_phase.set(event);
                }
            });
        connect(
            keys,
            &ticket,
            option_env!("WEBIM_SIGNAL_URL").unwrap_or(""),
            option_env!("WEBIM_ICE_SERVERS").unwrap_or(""),
            notify.into_js_value(),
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
                <svg viewBox="0 0 36 36" aria-hidden="true">
                    <path fill="currentColor" stroke="none" d="M2 11Q2 3 10 3H26Q34 3 34 11V22Q34 29 26 29H15L7 35V29Q2 28 2 22Z"/>
                    <path stroke="white" stroke-width="2.6" d="M10 13l4 8 4-7 4 7 4-8"/>
                </svg>"webim"
            </div>
            <div class="tools">
                <button class="plain language" on:click=toggle_language
                    title=tr("Switch to English", "切换至中文") aria-label=tr("Switch to English", "切换至中文")>
                    {tr("EN", "中文")}
                </button>
                <div class="themes" role="group" aria-label=tr("外观模式", "Appearance")>
                    <button class="light" title=tr("浅色模式", "Light mode") aria-label=tr("浅色模式", "Light mode") on:click=move |_| select_theme("light")>
                        <Icon path="M17 12a5 5 0 1 1-10 0 5 5 0 0 1 10 0M12 2v2m0 16v2M2 12h2m16 0h2M4.9 4.9l1.4 1.4m11.4 11.4 1.4 1.4M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/>
                    </button>
                    <button class="dark" title=tr("暗色模式", "Dark mode") aria-label=tr("暗色模式", "Dark mode") on:click=move |_| select_theme("dark")>
                        <Icon path="M21 13A9 9 0 1 1 11 3a7.5 7.5 0 0 0 10 10Z"/>
                    </button>
                    <button class="auto" title=tr("跟随系统", "Use system theme") aria-label=tr("跟随系统", "Use system theme") on:click=move |_| select_theme("auto")>
                        <Icon path="M4 4h16q2 0 2 2v9q0 2-2 2H4q-2 0-2-2V6q0-2 2-2ZM12 17v4M8 21h8"/>
                    </button>
                </div>
            <button class="plain help" aria-label=tr("使用说明", "Help") on:click=move |_| {let _ = help.get().unwrap().show_modal();}>
                <Icon path="M22 12a10 10 0 1 1-20 0 10 10 0 1 1 20 0M9 9a3 3 0 1 1 5 2.2Q12 12 12 14M12 17v.1"/>
                {tr("使用说明", "Help")}
            </button>
            </div>
        </header>
        <main>
            <section class="pair" hidden=chatting>
                <div class="art">
                    <img src="connection.svg" alt=""/>
                    <h1>{tr("私密直连", "Private chat")}</h1>
                    <p>{tr("无需注册，开启点对点加密聊天", "Peer-to-peer chat. No account needed.")}</p>
                </div>
                <div class="actions">
                    <div hidden=move || phase.get() != "idle">
                        <h2>{tr("建立连接", "Connect")}</h2>
                        <p>{tr("创建连接码，或使用对方的连接码加入。", "Create a code or enter one to join a chat.")}</p>
                        <button class="primary" on:click=move |_| start(String::new())>
                            <Icon path="M5 12h14M12 5v14"/>{tr("创建连接码", "Create a code")}
                        </button>
                        <div class="divider">{tr("或", "or")}</div>
                        <form on:submit=join>
                            <input aria-label=tr("连接码", "Connection code") autocomplete="off" placeholder=tr("输入 8 位连接码", "8-character code") maxlength="12"
                                prop:value=code on:input=move |ev| {set_code.set(event_target_value(&ev));set_error.set(String::new());}/>
                            <button class="outline">{tr("加入", "Join")}<Icon path=ARROW/></button>
                        </form>
                    </div>
                    <div hidden=move || matches!(phase.get().as_str(),"idle"|"ready")>
                        <h2>{move || if waiting() {lang.get().choose("等待对方加入","Waiting for a peer")} else {lang.get().choose("正在建立连接","Connecting…")}}</h2>
                        <p>{move || if waiting() {lang.get().choose("请通过可信渠道将连接码发给对方。","Share this code through a trusted channel.").to_owned()} else {lang.get().status(&info.get())}}</p>
                        <div hidden=move || !waiting()>
                            <button class="ticket" on:click=move |_| copy(&info.get_untracked())>
                                <strong>{info}</strong><Icon path="M9 9h12v12H9zM15 5V3H3v12h2"/>
                            </button>
                            <p class="timer">{move || lang.get().status(&timer.get())}</p>
                        </div>
                        <button class="outline cancel" on:click=cancel>{tr("取消连接", "Cancel")}</button>
                    </div>
                    <p class="error" role="alert">{move || lang.get().status(&error.get())}</p>
                </div>
            </section>
            <section class="chat" hidden=move || !chatting()>
                <div class="chat-head">
                    <div><b><Icon path=LOCK/>{tr("已加密连接", "Encrypted chat")}</b><small>{tr("请与对方核对安全码 ", "Compare safety codes: ")}<strong>{info}</strong></small></div>
                    <button class="outline" on:click=cancel>{tr("断开连接", "Disconnect")}</button>
                </div>
                <div id="messages" data-empty=tr("通道已就绪，发送第一条消息吧", "Connected. Send your first message.") role="log" aria-label=tr("消息", "Messages")></div>
                <div class="feedback" aria-live="polite"><span>{move || lang.get().status(&upload.get())}</span><span>{move || lang.get().status(&download.get())}</span><span>{move || lang.get().status(&error.get())}</span></div>
                <form class="compose" on:submit=move |ev| { ev.prevent_default(); send_text(); }>
                    <label class="attach" title=tr("发送文件", "Send a file")>
                        <Icon path="M21 11 11 21A6 6 0 0 1 3 12L14 2a4 4 0 0 1 6 6L9 18a2 2 0 0 1-3-3L16 6"/>
                        <input id="attachment" type="file" aria-label=tr("发送文件", "Send a file") on:change=move |_| send_file()
                            disabled=move || !upload.get().is_empty()/>
                    </label>
                    <input id="draft" autocomplete="off" aria-label=tr("消息", "Messages") placeholder=tr("输入消息或链接", "Message or link") maxlength="4000"/>
                    <button aria-label=tr("发送", "Send")><Icon path=ARROW/></button>
                </form>
            </section>
        </main>
        <footer><Icon path=LOCK/>{tr("端到端加密", "End-to-end encrypted")}<i/>{tr("一次性连接码", "One-time codes")}<i/>{tr("无云端记录", "No cloud history")}</footer>
        <dialog node_ref=help>
            <h2>{tr("使用说明", "Help")}</h2>
            <ol>
                <li>{tr("一方创建连接码，另一方在 5 分钟内输入并加入。每个码只能使用一次。", "Create a code and share it with the other person. They have 5 minutes to join. Each code works once.")}</li>
                <li>{tr("连接后，通过电话等可信渠道核对双方安全码。若不一致，请立即断开。", "Compare safety codes over a trusted channel, such as a phone call. Disconnect immediately if they differ.")}</li>
                <li>{tr("可发送文字、网址或最大 64 MiB 的文件。传输时请保持页面打开。", "Send messages, links and files up to 64 MiB each. Keep this page open during transfers.")}</li>
                <li>{tr("断开或刷新会清空本页聊天。已下载的文件仍保留在设备上。", "Disconnecting or refreshing clears the chat. Downloads stay on your device.")}</li>
            </ol>
            <form method="dialog"><button class="primary">{tr("知道了", "Got it")}</button></form>
        </dialog>
    }
}
