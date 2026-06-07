const { execFile } = require("child_process");

function osa(script) {
  return new Promise((resolve, reject) => {
    execFile("osascript", ["-e", script], { timeout: 10000 }, (error, stdout, stderr) => {
      if (error) {
        error.stderr = stderr;
        reject(error);
        return;
      }
      resolve(stdout);
    });
  });
}

function appName() {
  return process.env.REMOTE_APPROVER_ITERM_APP || "iTerm";
}

function sessionSelectorScript() {
  const windowIndex = process.env.REMOTE_APPROVER_ITERM_WINDOW;
  const tabIndex = process.env.REMOTE_APPROVER_ITERM_TAB;
  const sessionIndex = process.env.REMOTE_APPROVER_ITERM_SESSION;

  const windowExpr = windowIndex ? `window ${Number(windowIndex)}` : "current window";
  if (!tabIndex && !sessionIndex) return `current session of ${windowExpr}`;

  const tabExpr = tabIndex ? `tab ${Number(tabIndex)} of ${windowExpr}` : `current tab of ${windowExpr}`;
  return sessionIndex ? `session ${Number(sessionIndex)} of ${tabExpr}` : `current session of ${tabExpr}`;
}

async function captureSessionText() {
  const target = sessionSelectorScript();
  return osa(`
tell application "${appName()}"
  if not running then return ""
  if (count of windows) is 0 then return ""
  return contents of ${target}
end tell
`);
}

async function writeToSession(text) {
  const target = sessionSelectorScript();
  const safeText = String(text).replace(/\\/g, "\\\\").replace(/"/g, '\\"');
  return osa(`
tell application "${appName()}"
  if not running then error "iTerm is not running"
  if (count of windows) is 0 then error "iTerm has no windows"
  tell ${target}
    write text "${safeText}"
  end tell
end tell
`);
}

module.exports = {
  captureSessionText,
  writeToSession,
};
