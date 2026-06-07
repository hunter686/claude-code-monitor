const fs = require("fs");
const path = require("path");

const runtimeCache = { key: null, names: new Map() };
const transcriptCache = new Map();

function claudeDir() {
  return path.join(process.env.HOME || process.env.USERPROFILE || "", ".claude");
}

function cleanName(value) {
  if (!value || typeof value !== "string") return null;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isGeneratedName(name, sessionId) {
  if (!name) return true;
  if (name === sessionId) return true;
  return /^Session [0-9a-f]{8}$/i.test(name);
}

function getRuntimeSessionNames() {
  const dir = path.join(claudeDir(), "sessions");
  let files;
  try {
    files = fs.readdirSync(dir).filter((file) => file.endsWith(".json"));
  } catch {
    runtimeCache.key = null;
    runtimeCache.names = new Map();
    return runtimeCache.names;
  }

  const key = files
    .map((file) => {
      try {
        const stat = fs.statSync(path.join(dir, file));
        return `${file}:${stat.mtimeMs}:${stat.size}`;
      } catch {
        return `${file}:missing`;
      }
    })
    .join("|");

  if (runtimeCache.key === key) return runtimeCache.names;

  const names = new Map();
  for (const file of files) {
    try {
      const parsed = JSON.parse(fs.readFileSync(path.join(dir, file), "utf8"));
      const sessionId = cleanName(parsed.sessionId);
      const name = cleanName(parsed.name);
      if (sessionId && name) names.set(sessionId, name);
    } catch {
      // Ignore malformed runtime metadata.
    }
  }

  runtimeCache.key = key;
  runtimeCache.names = names;
  return names;
}

function findTranscriptPath(sessionId) {
  const projectsDir = path.join(claudeDir(), "projects");
  try {
    for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const candidate = path.join(projectsDir, entry.name, `${sessionId}.jsonl`);
      if (fs.existsSync(candidate)) return candidate;
    }
  } catch {
    // Ignore missing Claude projects directory.
  }
  return null;
}

function getTranscriptSessionName(sessionId) {
  const transcriptPath = findTranscriptPath(sessionId);
  if (!transcriptPath) return null;

  let stat;
  try {
    stat = fs.statSync(transcriptPath);
  } catch {
    return null;
  }

  const cached = transcriptCache.get(transcriptPath);
  if (cached && cached.mtimeMs === stat.mtimeMs && cached.size === stat.size) {
    return cached.name;
  }

  let name = null;
  try {
    const content = fs.readFileSync(transcriptPath, "utf8");
    for (const line of content.split("\n")) {
      if (!line) continue;
      try {
        const entry = JSON.parse(line);
        name = cleanName(entry.agentName) || cleanName(entry.customTitle) || name;
      } catch {
        // Ignore malformed transcript lines.
      }
    }
  } catch {
    name = null;
  }

  transcriptCache.set(transcriptPath, { mtimeMs: stat.mtimeMs, size: stat.size, name });
  return name;
}

function getPreferredSessionName(session) {
  const sessionId = session?.id || session?.session_id;
  if (!sessionId) return null;

  const runtimeName = cleanName(getRuntimeSessionNames().get(sessionId));
  if (runtimeName) return runtimeName;

  const transcriptName = getTranscriptSessionName(sessionId);
  if (transcriptName) return transcriptName;

  const storedName = cleanName(session.name);
  return isGeneratedName(storedName, sessionId) ? null : storedName;
}

function applyPreferredSessionName(session) {
  const preferredName = getPreferredSessionName(session);
  return preferredName ? { ...session, name: preferredName } : session;
}

module.exports = {
  applyPreferredSessionName,
  getPreferredSessionName,
  isGeneratedName,
};
