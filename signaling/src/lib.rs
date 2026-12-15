use worker::*;

#[event(fetch)]
pub async fn main(req: Request, env: Env, _ctx: Context) -> Result<Response> {
    // TODO: WebSocket 信令逻辑
    // 仅用于 WebRTC SDP / ICE 交换，不传输消息内容

    Response::ok("webim signaling (Cloudflare Worker)")
}
