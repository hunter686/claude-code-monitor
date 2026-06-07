class TelegramClient {
  constructor({ token, chatId }) {
    this.token = token;
    this.chatId = chatId ? String(chatId) : null;
    this.offset = 0;
    this.baseUrl = `https://api.telegram.org/bot${token}`;
  }

  async request(method, payload) {
    const res = await fetch(`${this.baseUrl}/${method}`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify(payload),
    });
    const body = await res.json().catch(() => ({}));
    if (!res.ok || !body.ok) {
      throw new Error(`Telegram ${method} failed: ${JSON.stringify(body)}`);
    }
    return body.result;
  }

  async sendMessage(text, options = {}) {
    if (!this.chatId) {
      throw new Error("TELEGRAM_CHAT_ID is required before sending approval messages");
    }
    return this.request("sendMessage", {
      chat_id: this.chatId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      ...options,
    });
  }

  async editMessageText({ chatId, messageId, text, replyMarkup }) {
    return this.request("editMessageText", {
      chat_id: chatId,
      message_id: messageId,
      text,
      parse_mode: "HTML",
      disable_web_page_preview: true,
      reply_markup: replyMarkup,
    });
  }

  async answerCallbackQuery(callbackQueryId, text) {
    return this.request("answerCallbackQuery", {
      callback_query_id: callbackQueryId,
      text,
      show_alert: false,
    });
  }

  async getUpdates(timeout = 20) {
    const updates = await this.request("getUpdates", {
      offset: this.offset,
      timeout,
      allowed_updates: ["message", "callback_query"],
    });
    for (const update of updates) {
      this.offset = Math.max(this.offset, update.update_id + 1);
    }
    return updates;
  }
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

module.exports = {
  TelegramClient,
  escapeHtml,
};
