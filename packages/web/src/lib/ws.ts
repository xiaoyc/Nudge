import type { WsEvent } from "@nudge/shared";

export function connectNudgeWs(onEvent: (ev: WsEvent) => void, onReconnect?: () => void): () => void {
  let closed = false;
  let ws: WebSocket | null = null;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let hasConnectedOnce = false;

  const connect = () => {
    if (closed) return;
    const proto = location.protocol === "https:" ? "wss:" : "ws:";
    ws = new WebSocket(`${proto}//${location.host}/ws`);
    ws.onopen = () => {
      if (hasConnectedOnce) onReconnect?.();
      hasConnectedOnce = true;
    };
    ws.onmessage = (e) => {
      try {
        onEvent(JSON.parse(String(e.data)) as WsEvent);
      } catch {
        // ignore
      }
    };
    ws.onclose = () => {
      if (closed) return;
      retryTimer = setTimeout(connect, 1500);
    };
  };

  connect();
  return () => {
    closed = true;
    if (retryTimer) clearTimeout(retryTimer);
    ws?.close();
  };
}
