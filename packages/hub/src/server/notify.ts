export interface NotifyPayload {
  type: string;
  title: string;
  refId: string;
  url?: string;
}

/**
 * §8.3 Lightweight mobile push notification hook (~25 lines).
 * Sends ONLY title, type, and deep-link URL — never source code or secrets.
 */
export async function sendPushNotification(payload: NotifyPayload): Promise<void> {
  const ntfyUrl = process.env.NUDGE_NTFY_URL;
  const barkUrl = process.env.NUDGE_BARK_URL;
  const tgToken = process.env.NUDGE_TELEGRAM_BOT_TOKEN;
  const tgChat = process.env.NUDGE_TELEGRAM_CHAT_ID;
  const baseUrl = process.env.NUDGE_PUBLIC_URL ?? "http://127.0.0.1:4173";
  const link = payload.url ?? `${baseUrl}/?inbox=${encodeURIComponent(payload.refId)}`;
  const text = `[Nudge · ${payload.type}] ${payload.title}\n${link}`;

  try {
    if (ntfyUrl) {
      await fetch(ntfyUrl, {
        method: "POST",
        headers: { Title: `Nudge: ${payload.type}`, Click: link },
        body: text,
      });
    } else if (barkUrl) {
      await fetch(`${barkUrl.replace(/\/$/, "")}/${encodeURIComponent("Nudge: " + payload.type)}/${encodeURIComponent(payload.title)}?url=${encodeURIComponent(link)}`);
    } else if (tgToken && tgChat) {
      await fetch(`https://api.telegram.org/bot${tgToken}/sendMessage`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ chat_id: tgChat, text }),
      });
    }
  } catch (err) {
    console.warn("[notify] push failed:", err);
  }
}
