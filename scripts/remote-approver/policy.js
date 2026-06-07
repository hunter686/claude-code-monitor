/**
 * Conservative policy helpers for the remote Claude Code approver.
 * The first version only auto-blocks clearly dangerous prompts; everything
 * else requires a Telegram approval before typing into iTerm2.
 */

const PROMPT_PATTERNS = [
  /want to proceed\??/i,
  /do you want to proceed\??/i,
  /allow (?:this )?(?:command|operation|action)\??/i,
  /ok to (?:do|run|execute|cd|change|reset)/i,
  /proceed\?\s*$/i,
];

const BLOCK_PATTERNS = [
  {
    reason: "file_or_folder_deletion",
    pattern:
      /\b(rm\s+-|rm\s+|unlink\s+|rmdir\s+|trash\s+|find\b[\s\S]{0,160}\s-delete\b|delete\s+(?:file|folder|directory|files|folders|directories))\b/i,
  },
  {
    reason: "git_reset_hard",
    pattern: /\bgit\s+reset\s+--hard\b/i,
  },
  {
    reason: "git_clean",
    pattern: /\bgit\s+clean\b/i,
  },
  {
    reason: "push_to_base_branch",
    pattern: /\bgit\s+push\b[^\n]*(?:\bmain\b|\bmaster\b)/i,
  },
  {
    reason: "sudo_or_system_level",
    pattern: /\bsudo\b|\/etc\/|\/System\/|launchctl\s+(?:load|unload|bootout|bootstrap)/i,
  },
];

function normalizeText(text) {
  return String(text || "")
    .replace(/\r/g, "")
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, "");
}

function tailLines(text, maxLines = 80) {
  const lines = normalizeText(text).split("\n");
  return lines.slice(Math.max(0, lines.length - maxLines)).join("\n").trim();
}

function detectApprovalPrompt(text) {
  const promptTail = tailLines(text, 20);
  const excerpt = tailLines(text, 80);
  if (!excerpt) return null;
  const matched = PROMPT_PATTERNS.find((pattern) => pattern.test(promptTail));
  if (!matched) return null;
  return {
    excerpt,
    matched_pattern: matched.source,
  };
}

function classifyPrompt(text) {
  const prompt = detectApprovalPrompt(text);
  if (!prompt) {
    return { detected: false, risk: "none", action: "ignore", reasons: [], excerpt: "" };
  }

  const reasons = BLOCK_PATTERNS.filter(({ pattern }) => pattern.test(prompt.excerpt)).map(
    ({ reason }) => reason
  );
  if (reasons.length > 0) {
    return {
      detected: true,
      risk: "high",
      action: "block",
      reasons,
      excerpt: prompt.excerpt,
      matched_pattern: prompt.matched_pattern,
    };
  }

  return {
    detected: true,
    risk: "manual",
    action: "ask",
    reasons: [],
    excerpt: prompt.excerpt,
    matched_pattern: prompt.matched_pattern,
  };
}

function fingerprintPrompt(text) {
  const excerpt = tailLines(text, 80)
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join("\n");
  let hash = 2166136261;
  for (let i = 0; i < excerpt.length; i++) {
    hash ^= excerpt.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  return (hash >>> 0).toString(16);
}

module.exports = {
  classifyPrompt,
  detectApprovalPrompt,
  fingerprintPrompt,
  tailLines,
};
