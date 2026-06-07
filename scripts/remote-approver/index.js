#!/usr/bin/env node

const fs = require("fs");
const path = require("path");
const { classifyPrompt, fingerprintPrompt } = require("./policy");
const { captureSessionText, writeToSession } = require("./iterm");
const { TelegramClient, escapeHtml } = require("./telegram");

function loadLocalEnv() {
  for (const filename of [".env.local", ".env"]) {
    const filePath = path.join(__dirname, "..", "..", filename);
    if (!fs.existsSync(filePath)) continue;
    const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq <= 0) continue;
      const key = trimmed.slice(0, eq).trim();
      let value = trimmed.slice(eq + 1).trim();
      if (
        (value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'"))
      ) {
        value = value.slice(1, -1);
      }
      if (process.env[key] === undefined) process.env[key] = value;
    }
  }
}

loadLocalEnv();

const POLL_MS = Number.parseInt(process.env.REMOTE_APPROVER_POLL_MS || "5000", 10);
const APPROVE_TEXT = process.env.REMOTE_APPROVER_APPROVE_TEXT || "yes";
const DENY_TEXT = process.env.REMOTE_APPROVER_DENY_TEXT || "no";
const DRY_RUN = process.env.REMOTE_APPROVER_DRY_RUN === "1";
const AUTO_DENY_BLOCKED = process.env.REMOTE_APPROVER_AUTO_DENY_BLOCKED !== "0";
const MAX_EXCERPT_CHARS = Number.parseInt(
  process.env.REMOTE_APPROVER_MAX_EXCERPT_CHARS || "2800",
  10
);

const token = process.env.TELEGRAM_BOT_TOKEN;
const chatId = process.env.TELEGRAM_CHAT_ID;
if (!token) {
  console.error("TELEGRAM_BOT_TOKEN is required.");
  process.exit(1);
}

const telegram = new TelegramClient({ token, chatId });
const pending = new Map();
const seenFingerprints = new Set();
let stopped = false;

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortExcerpt(excerpt) {
  const text = String(excerpt || "").trim();
  if (text.length <= MAX_EXCERPT_CHARS) return text;
  return `${text.slice(0, MAX_EXCERPT_CHARS)}\n... [truncated]`;
}

function approvalMessage(id, classification) {
  return [
    "<b>Claude Code approval requested</b>",
    "",
    `Risk: <b>${escapeHtml(classification.risk)}</b>`,
    `Request id: <code>${escapeHtml(id)}</code>`,
    "",
    "<b>Terminal excerpt</b>",
    `<pre>${escapeHtml(shortExcerpt(classification.excerpt))}</pre>`,
  ].join("\n");
}

function blockedMessage(id, classification, denied) {
  return [
    "<b>Blocked Claude Code operation</b>",
    "",
    `Risk: <b>${escapeHtml(classification.risk)}</b>`,
    `Request id: <code>${escapeHtml(id)}</code>`,
    `Reasons: <code>${escapeHtml(classification.reasons.join(", "))}</code>`,
    `Typed deny: <b>${denied ? "yes" : "no"}</b>`,
    "",
    "<b>Terminal excerpt</b>",
    `<pre>${escapeHtml(shortExcerpt(classification.excerpt))}</pre>`,
  ].join("\n");
}

function keyboard(id) {
  return {
    inline_keyboard: [
      [
        { text: "Approve once", callback_data: `approve:${id}` },
        { text: "Deny", callback_data: `deny:${id}` },
      ],
    ],
  };
}

async function typeDecision(text) {
  if (DRY_RUN) {
    console.log(`[dry-run] would type into iTerm2: ${text}`);
    return;
  }
  await writeToSession(text);
}

async function handlePrompt(classification, fingerprint) {
  if (seenFingerprints.has(fingerprint)) return;
  for (const item of pending.values()) {
    if (item.fingerprint === fingerprint) return;
  }

  const id = `${Date.now().toString(36)}-${fingerprint}`;
  if (classification.action === "block") {
    let denied = false;
    let denyError = null;
    if (AUTO_DENY_BLOCKED) {
      try {
        await typeDecision(DENY_TEXT);
        denied = true;
      } catch (error) {
        denyError = error;
      }
    }
    await telegram.sendMessage(blockedMessage(id, classification, denied));
    rememberFingerprint(fingerprint);
    if (denyError) {
      console.error(`blocked ${id}, but deny typing failed: ${denyError.message}`);
    }
    console.log(`blocked ${id}: ${classification.reasons.join(", ")}`);
    return;
  }

  pending.set(id, {
    id,
    fingerprint,
    classification,
    createdAt: new Date().toISOString(),
    status: "pending",
  });
  await telegram.sendMessage(approvalMessage(id, classification), { reply_markup: keyboard(id) });
  rememberFingerprint(fingerprint);
  console.log(`approval requested ${id}`);
}

function rememberFingerprint(fingerprint) {
  seenFingerprints.add(fingerprint);
  if (seenFingerprints.size > 200) {
    const first = seenFingerprints.values().next().value;
    seenFingerprints.delete(first);
  }
}

async function pollItermOnce() {
  const text = await captureSessionText();
  const classification = classifyPrompt(text);
  if (!classification.detected) return;
  await handlePrompt(classification, fingerprintPrompt(classification.excerpt));
}

function isAuthorized(update) {
  if (!chatId) return false;
  const sourceChatId =
    update.callback_query?.message?.chat?.id ?? update.message?.chat?.id ?? update.callback_query?.from?.id;
  return String(sourceChatId) === String(chatId);
}

async function handleCallback(callback) {
  const [action, id] = String(callback.data || "").split(":");
  if (!id || !pending.has(id)) {
    await telegram.answerCallbackQuery(callback.id, "Request not found or already handled");
    return;
  }

  const item = pending.get(id);
  if (item.status !== "pending") {
    await telegram.answerCallbackQuery(callback.id, `Already ${item.status}`);
    return;
  }

  if (action === "approve") {
    await typeDecision(APPROVE_TEXT);
    item.status = "approved";
    pending.delete(id);
    await telegram.answerCallbackQuery(callback.id, "Approved");
    await telegram.editMessageText({
      chatId: callback.message.chat.id,
      messageId: callback.message.message_id,
      text: `${approvalMessage(id, item.classification)}\n\n<b>Status: approved</b>`,
      replyMarkup: { inline_keyboard: [] },
    });
    console.log(`approved ${id}`);
    return;
  }

  if (action === "deny") {
    await typeDecision(DENY_TEXT);
    item.status = "denied";
    pending.delete(id);
    await telegram.answerCallbackQuery(callback.id, "Denied");
    await telegram.editMessageText({
      chatId: callback.message.chat.id,
      messageId: callback.message.message_id,
      text: `${approvalMessage(id, item.classification)}\n\n<b>Status: denied</b>`,
      replyMarkup: { inline_keyboard: [] },
    });
    console.log(`denied ${id}`);
  }
}

async function pollTelegramLoop() {
  while (!stopped) {
    try {
      const updates = await telegram.getUpdates(20);
      for (const update of updates) {
        if (!isAuthorized(update)) {
          const chat = update.message?.chat || update.callback_query?.message?.chat;
          if (chat?.id) {
            console.warn(`ignored unauthorized Telegram update from chat ${chat.id}`);
          }
          continue;
        }
        if (update.callback_query) await handleCallback(update.callback_query);
        if (update.message?.text === "/ping") {
          await telegram.sendMessage("remote approver is running");
        }
      }
    } catch (error) {
      console.error(`Telegram poll failed: ${error.message}`);
      await sleep(5000);
    }
  }
}

async function pollItermLoop() {
  while (!stopped) {
    try {
      await pollItermOnce();
    } catch (error) {
      console.error(`iTerm2 poll failed: ${error.message}`);
    }
    await sleep(Number.isFinite(POLL_MS) && POLL_MS > 0 ? POLL_MS : 5000);
  }
}

process.on("SIGINT", () => {
  stopped = true;
});
process.on("SIGTERM", () => {
  stopped = true;
});

console.log(
  `remote approver started: poll=${POLL_MS}ms dry_run=${DRY_RUN ? "1" : "0"} auto_deny_blocked=${
    AUTO_DENY_BLOCKED ? "1" : "0"
  }`
);
Promise.all([pollTelegramLoop(), pollItermLoop()]).catch((error) => {
  console.error(error);
  process.exit(1);
});
