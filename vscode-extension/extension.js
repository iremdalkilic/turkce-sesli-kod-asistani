// @ts-check
"use strict";

const vscode = require("vscode");
const cp = require("child_process");
const fs = require("fs");
const path = require("path");

/** @type {WebSocket | null} */
let socket = null;
/** @type {cp.ChildProcess | null} */
let backendProcess = null;
/** @type {"disconnected" | "ready" | "recording" | "processing"} */
let currentState = "disconnected";
/** @type {vscode.StatusBarItem} */
let statusBar;
/** @type {vscode.OutputChannel} */
let outputChannel;
/** @type {NodeJS.Timeout | null} */
let reconnectTimer = null;
/** @type {vscode.WebviewView | null} */
let sidebarView = null;

/**
 * Her dosya için ayrı sohbet/oturum geçmişi:
 * key: tam dosya yolu -> { name, filePath, language, updatedAt, messages: [...] }
 * @type {Map<string, {name: string, filePath: string, language: string, updatedAt: string, messages: Array<{text: string, summary: string, type: string, ms: number, valid: boolean, time: string}>}>}
 */
const sessions = new Map();
/** @type {string | null} */
let activeSessionKey = null;
/** @type {vscode.ExtensionContext | null} */
let extContext = null;

function saveSessionsState() {
  if (!extContext) return;
  const serialized = Array.from(sessions.values()).slice(0, 20);
  extContext.globalState.update("sesliKod.sessions", serialized);
  extContext.globalState.update("sesliKod.activeSessionKey", activeSessionKey);
}

function loadSessionsState() {
  if (!extContext) return;
  const saved = extContext.globalState.get("sesliKod.sessions", []);
  if (Array.isArray(saved)) {
    for (const s of saved) {
      if (s && s.filePath && fs.existsSync(s.filePath)) {
        sessions.set(s.filePath, {
          name: s.name || path.basename(s.filePath),
          filePath: s.filePath,
          language: s.language || "python",
          updatedAt: s.updatedAt || "",
          messages: Array.isArray(s.messages) ? s.messages : [],
        });
      }
    }
  }
  const savedActive = extContext.globalState.get("sesliKod.activeSessionKey", null);
  if (savedActive && sessions.has(savedActive)) {
    activeSessionKey = savedActive;
  }
}

const LANG_EXTENSIONS = {
  python: ".py",
  javascript: ".js",
  html: ".html",
  css: ".css",
  cpp: ".cpp",
  c: ".c",
  java: ".java",
};

function getConfig() {
  return vscode.workspace.getConfiguration("sesliKod");
}

function getServerUrl() {
  return getConfig().get("serverUrl", "ws://127.0.0.1:8765");
}

function langFromIdOrFile(languageId, filePath) {
  if (languageId === "javascript" || languageId === "javascriptreact" || languageId === "typescript") return "javascript";
  if (languageId === "html") return "html";
  if (languageId === "css") return "css";
  if (languageId === "cpp") return "cpp";
  if (languageId === "c") return "c";
  if (languageId === "java") return "java";
  if (languageId === "python") return "python";
  const ext = path.extname(filePath || "").toLowerCase();
  for (const [lang, e] of Object.entries(LANG_EXTENSIONS)) {
    if (ext === e) return lang;
  }
  return "python";
}

function getActiveLanguage() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) {
    const sess = activeSessionKey ? sessions.get(activeSessionKey) : null;
    return sess ? sess.language : "python";
  }
  return langFromIdOrFile(editor.document.languageId, editor.document.fileName);
}

function getEditorContext() {
  const editor = vscode.window.activeTextEditor;
  if (!editor) return "";
  return editor.document.getText();
}

function resolveProjectDir() {
  const configured = getConfig().get("projectPath", "");
  if (configured && fs.existsSync(path.join(configured, "backend", "server.py"))) {
    return configured;
  }
  const folders = vscode.workspace.workspaceFolders || [];
  for (const f of folders) {
    if (fs.existsSync(path.join(f.uri.fsPath, "backend", "server.py"))) {
      return f.uri.fsPath;
    }
  }
  return configured;
}

function getWorkspaceRoot() {
  const folders = vscode.workspace.workspaceFolders || [];
  if (folders.length > 0) return folders[0].uri.fsPath;
  return resolveProjectDir() || process.cwd();
}

function sanitizeFileName(rawName, lang) {
  const trMap = { ç: "c", Ç: "c", ğ: "g", Ğ: "g", ı: "i", İ: "i", ö: "o", Ö: "o", ş: "s", Ş: "s", ü: "u", Ü: "u" };
  let clean = rawName
    .trim()
    .split("")
    .map((ch) => trMap[ch] || ch)
    .join("")
    .toLowerCase()
    .replace(/[^a-z0-9._-]/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_|_$/g, "");
  if (!clean) clean = "yeni_kod";
  const ext = LANG_EXTENSIONS[lang] || ".py";
  if (!path.extname(clean)) {
    clean += ext;
  }
  return clean;
}

function ensureSessionForEditor(editor) {
  if (!editor || editor.document.uri.scheme !== "file") return;
  const filePath = editor.document.fileName;
  const name = path.basename(filePath);
  const lang = langFromIdOrFile(editor.document.languageId, filePath);
  const now = new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
  if (!sessions.has(filePath)) {
    sessions.set(filePath, { name, filePath, language: lang, updatedAt: now, messages: [] });
  } else {
    const s = sessions.get(filePath);
    if (s) s.language = lang;
  }
  activeSessionKey = filePath;
  saveSessionsState();
}

function removeSession(filePath) {
  sessions.delete(filePath);
  if (activeSessionKey === filePath) {
    const first = sessions.keys().next();
    activeSessionKey = first.done ? null : first.value;
  }
  saveSessionsState();
  updateStatusBar();
}

async function createAndOpenFileSession(rawName, lang) {
  const safeName = sanitizeFileName(rawName, lang);
  const root = getWorkspaceRoot();
  const fullPath = path.join(root, safeName);

  if (!fs.existsSync(fullPath)) {
    fs.writeFileSync(fullPath, "", "utf8");
  }

  const doc = await vscode.workspace.openTextDocument(fullPath);
  const editor = await vscode.window.showTextDocument(doc, { preview: false });
  ensureSessionForEditor(editor);
  updateStatusBar();
  return editor;
}

async function switchToSession(filePath) {
  if (!sessions.has(filePath)) return;
  activeSessionKey = filePath;
  if (fs.existsSync(filePath)) {
    const doc = await vscode.workspace.openTextDocument(filePath);
    await vscode.window.showTextDocument(doc, { preview: false });
  }
  updateStatusBar();
}

function ensureBackendRunning() {
  if (!getConfig().get("autoStartServer", true)) return;
  if (backendProcess && !backendProcess.killed) return;

  const projectDir = resolveProjectDir();
  if (!projectDir) return;

  const venvPython = path.join(projectDir, ".venv", "Scripts", "python.exe");
  const pythonCmd = fs.existsSync(venvPython) ? venvPython : "python";
  const serverFile = path.join(projectDir, "backend", "server.py");
  if (!fs.existsSync(serverFile)) {
    outputChannel.appendLine(`Backend bulunamadı: ${serverFile}`);
    return;
  }

  outputChannel.appendLine(`Arka plan Python sunucusu başlatılıyor: ${pythonCmd} -m backend.server`);
  try {
    backendProcess = cp.spawn(pythonCmd, ["-m", "backend.server"], {
      cwd: projectDir,
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });

    backendProcess.stdout?.on("data", (d) => outputChannel.append(d.toString()));
    backendProcess.stderr?.on("data", (d) => outputChannel.append(d.toString()));
    backendProcess.on("exit", (code) => {
      outputChannel.appendLine(`Python sunucusu kapandı (kod: ${code}).`);
      backendProcess = null;
    });
  } catch (err) {
    outputChannel.appendLine(`Sunucu başlatma hatası: ${err}`);
  }
}

function syncSidebar() {
  if (!sidebarView) return;
  const activeSess = activeSessionKey ? sessions.get(activeSessionKey) : null;
  const sessionList = Array.from(sessions.values())
    .reverse()
    .map((s) => ({
      name: s.name,
      filePath: s.filePath,
      language: s.language,
      updatedAt: s.updatedAt || "",
      count: s.messages.length,
    }));

  sidebarView.webview.postMessage({
    type: "state",
    state: currentState,
    language: getActiveLanguage(),
    activeFile: activeSess ? activeSess.filePath : null,
    activeFileName: activeSess ? activeSess.name : "Dosya seçilmedi",
    sessions: sessionList,
    messages: activeSess ? activeSess.messages : [],
  });
}

function updateStatusBar() {
  if (!statusBar) return;

  if (currentState === "disconnected") {
    statusBar.text = "$(plug) Sesli Kod: Bağlanıyor...";
    statusBar.backgroundColor = undefined;
    statusBar.command = "sesliKod.connect";
  } else if (currentState === "recording") {
    statusBar.text = "$(record) Sesli Kod: Dinleniyor... (F8)";
    statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.errorBackground");
    statusBar.command = "sesliKod.toggleRecording";
  } else if (currentState === "processing") {
    statusBar.text = "$(loading~spin) Sesli Kod: Kod Yazılıyor...";
    statusBar.backgroundColor = new vscode.ThemeColor("statusBarItem.warningBackground");
    statusBar.command = undefined;
  } else {
    statusBar.text = `$(mic) Sesli Kod: Hazır (${getActiveLanguage()})`;
    statusBar.backgroundColor = undefined;
    statusBar.command = "sesliKod.toggleRecording";
  }
  syncSidebar();
}

function sendJson(obj) {
  if (socket && socket.readyState === 1) {
    socket.send(JSON.stringify(obj));
    return true;
  }
  return false;
}

async function applyCodeToEditor(code, replaceAll, newFileName, lang) {
  let editor = vscode.window.activeTextEditor;

  if (newFileName) {
    editor = await createAndOpenFileSession(newFileName, lang || getActiveLanguage());
    replaceAll = true;
  } else if (!editor) {
    const ext = LANG_EXTENSIONS[lang] || ".py";
    editor = await createAndOpenFileSession(`kod${ext}`, lang || "python");
  }

  ensureSessionForEditor(editor);

  await editor.edit((editBuilder) => {
    if (replaceAll) {
      const doc = editor.document;
      const fullRange = new vscode.Range(
        doc.positionAt(0),
        doc.positionAt(doc.getText().length)
      );
      editBuilder.replace(fullRange, code + "\n");
    } else {
      const pos = editor.selection.active;
      const lineText = editor.document.lineAt(pos.line).text;
      const prefix = lineText.trim().length > 0 && pos.character === lineText.length ? "\n" : "";
      editBuilder.insert(pos, prefix + code + "\n");
    }
  });
}

async function executeEditorAction(actionObj) {
  const editor = vscode.window.activeTextEditor;
  const action = actionObj.action;

  if (action === "create_file" && actionObj.filename) {
    await createAndOpenFileSession(actionObj.filename, actionObj.language || getActiveLanguage());
  } else if (action === "clear_file" && editor) {
    const doc = editor.document;
    const fullRange = new vscode.Range(doc.positionAt(0), doc.positionAt(doc.getText().length));
    await editor.edit((eb) => eb.delete(fullRange));
  } else if (action === "move_cursor" && editor) {
    const dir = actionObj.direction === "up" ? "up" : "down";
    const count = actionObj.count || 1;
    await vscode.commands.executeCommand("cursorMove", { to: dir, by: "line", value: count });
  } else if (action === "goto_line" && editor) {
    const lineIdx = Math.max(0, (actionObj.line || 1) - 1);
    const pos = new vscode.Position(Math.min(lineIdx, editor.document.lineCount - 1), 0);
    editor.selection = new vscode.Selection(pos, pos);
    editor.revealRange(new vscode.Range(pos, pos));
  } else if (action === "delete_line") {
    const count = actionObj.count || 1;
    for (let i = 0; i < count; i++) {
      await vscode.commands.executeCommand("editor.action.deleteLines");
    }
  } else if (action === "undo") {
    await vscode.commands.executeCommand("undo");
  } else if (action === "redo") {
    await vscode.commands.executeCommand("redo");
  } else if (action === "save") {
    await vscode.commands.executeCommand("workbench.action.files.save");
  } else if (action === "format") {
    await vscode.commands.executeCommand("editor.action.formatDocument");
  } else if (action === "indent") {
    await vscode.commands.executeCommand("editor.action.indentLines");
  } else if (action === "outdent") {
    await vscode.commands.executeCommand("editor.action.outdentLines");
  } else if (action === "toggle_comment") {
    await vscode.commands.executeCommand("editor.action.commentLine");
  } else if (action === "run" && editor) {
    await editor.document.save();
    const filePath = editor.document.fileName;
    const lang = getActiveLanguage();
    const prev = vscode.window.terminals.find((t) => t.name === "Sesli Kod");
    if (prev) prev.dispose();
    const terminal = vscode.window.createTerminal("Sesli Kod");
    terminal.show(true);
    if (lang === "javascript") {
      terminal.sendText(`node "${filePath}"`);
    } else if (lang === "html") {
      terminal.sendText(`start "" "${filePath}"`);
    } else {
      terminal.sendText(`python "${filePath}"`);
    }
  }
}

async function handleResult(payload) {
  outputChannel.appendLine(
    `[Groq] "${payload.raw_text}" | Tip=${payload.result_type} | STT=${payload.stt_ms}ms | LLM=${payload.llm_ms}ms`
  );

  if (payload.result_type === "empty") {
    vscode.window.setStatusBarMessage("Sesli Kod: Ses algılanamadı, tekrar deneyin.", 3000);
    return;
  }

  let summary = "";
  if (payload.result_type === "action" && payload.editor_action) {
    await executeEditorAction(payload.editor_action);
    summary = `Editör komutu uygulandı: ${payload.editor_action.action}`;
  } else if (payload.code) {
    await applyCodeToEditor(
      payload.code,
      Boolean(payload.replace_all),
      payload.new_file || null,
      payload.language
    );
    const activeName = activeSessionKey ? path.basename(activeSessionKey) : "dosya";
    summary = payload.new_file
      ? `${activeName} oluşturuldu ve kod yazıldı`
      : `${activeName} güncellendi`;
  }

  if (vscode.window.activeTextEditor) {
    ensureSessionForEditor(vscode.window.activeTextEditor);
  }
  const sess = activeSessionKey ? sessions.get(activeSessionKey) : null;
  if (sess) {
    const now = new Date().toLocaleTimeString("tr-TR", { hour: "2-digit", minute: "2-digit" });
    sess.updatedAt = now;
    sess.messages.push({
      text: payload.raw_text,
      summary,
      type: payload.result_type === "action" ? "IDE" : (payload.language || "python").toUpperCase(),
      ms: Math.round(payload.total_ms || 0),
      valid: Boolean(payload.is_valid),
      time: now,
    });
    if (sess.messages.length > 30) sess.messages.shift();
    // Aktif oturumu listenin en üstüne taşı
    sessions.delete(sess.filePath);
    sessions.set(sess.filePath, sess);
    saveSessionsState();
  }
  syncSidebar();
}

function scheduleReconnect() {
  if (reconnectTimer) return;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (!socket || socket.readyState !== 1) {
      ensureBackendRunning();
      connectServer(true);
    }
  }, 2500);
}

function connectServer(silent = false) {
  if (socket && (socket.readyState === 0 || socket.readyState === 1)) return;

  const WS = globalThis.WebSocket;
  if (!WS) {
    vscode.window.showErrorMessage("Bu VS Code sürümünde dahili WebSocket bulunamadı.");
    return;
  }

  ensureBackendRunning();
  const url = getServerUrl();
  try {
    socket = new WS(url);
  } catch (_err) {
    currentState = "disconnected";
    updateStatusBar();
    scheduleReconnect();
    return;
  }

  socket.onopen = () => {
    currentState = "ready";
    updateStatusBar();
    outputChannel.appendLine(`Groq Sesli Kod sunucusuna bağlandı: ${url}`);
    if (!silent) {
      vscode.window.setStatusBarMessage("Sesli Kod: Bağlandı!", 2500);
    }
  };

  socket.onmessage = async (event) => {
    try {
      const msg = JSON.parse(String(event.data));
      if (msg.type === "status") {
        currentState = msg.state || "ready";
        updateStatusBar();
      } else if (msg.type === "result") {
        await handleResult(msg.payload);
      } else if (msg.type === "error") {
        vscode.window.showErrorMessage(`Sesli Kod Hatası: ${msg.message}`);
      }
    } catch (err) {
      outputChannel.appendLine(`Mesaj hatası: ${err}`);
    }
  };

  socket.onerror = () => {};

  socket.onclose = () => {
    socket = null;
    currentState = "disconnected";
    updateStatusBar();
    scheduleReconnect();
  };
}

function toggleRecording() {
  if (!socket || socket.readyState !== 1) {
    connectServer(false);
    vscode.window.setStatusBarMessage("Sesli Kod: Sunucu başlatılıyor, 2 saniye sonra tekrar deneyin...", 3000);
    return;
  }
  if (currentState === "processing") return;

  if (currentState === "recording") {
    sendJson({
      type: "stop_recording",
      language: getActiveLanguage(),
      context: getEditorContext(),
    });
  } else {
    sendJson({ type: "start_recording" });
  }
}

function getSidebarHtml() {
  return `<!DOCTYPE html>
<html lang="tr">
<head>
<meta charset="UTF-8" />
<style>
  * { box-sizing: border-box; }
  html, body {
    height: 100%;
    margin: 0;
    padding: 0;
    overflow: hidden;
    font-family: var(--vscode-font-family);
    color: var(--vscode-foreground);
    font-size: 12.5px;
  }
  .app {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }

  /* ÜST BAR: + Yeni Sohbet + Dikey Sohbet Listesi (Antigravity Tarzı) */
  .topbar {
    padding: 8px 8px 6px;
    border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background);
  }
  .new-chat-btn {
    width: 100%;
    padding: 7px 10px;
    border-radius: 8px;
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.3));
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
    display: flex;
    align-items: center;
    gap: 7px;
    transition: background 0.15s, border-color 0.15s;
  }
  .new-chat-btn:hover {
    background: var(--vscode-list-hoverBackground);
    border-color: rgba(59, 130, 246, 0.55);
  }
  .sessions-header {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 8px 4px 4px;
    font-size: 10.5px;
    font-weight: 600;
    text-transform: uppercase;
    letter-spacing: 0.4px;
    opacity: 0.65;
    cursor: pointer;
    user-select: none;
  }
  .sessions-list {
    display: flex;
    flex-direction: column;
    gap: 2px;
    max-height: 155px;
    overflow-y: auto;
    padding-bottom: 2px;
  }
  .sessions-list.collapsed { display: none; }
  .session-row {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    padding: 6px 8px;
    border-radius: 7px;
    cursor: pointer;
    font-size: 12px;
    color: var(--vscode-foreground);
    opacity: 0.8;
    border: 1px solid transparent;
    transition: background 0.12s, opacity 0.12s;
  }
  .session-row:hover {
    background: var(--vscode-list-hoverBackground);
    opacity: 1;
  }
  .session-row.active {
    opacity: 1;
    background: rgba(255, 255, 255, 0.08);
    border-color: rgba(255, 255, 255, 0.14);
    font-weight: 600;
  }
  .session-name {
    flex: 1;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .session-right {
    display: flex;
    align-items: center;
    gap: 5px;
    flex-shrink: 0;
  }
  .session-time {
    font-size: 10.5px;
    opacity: 0.58;
  }
  .session-del {
    display: none;
    background: none;
    border: none;
    color: var(--vscode-foreground);
    opacity: 0.6;
    cursor: pointer;
    padding: 0 2px;
    font-size: 12px;
    line-height: 1;
  }
  .session-row:hover .session-del { display: inline; }
  .session-del:hover { opacity: 1; color: #f87171; }

  /* Yeni Dosya Formu */
  .new-form {
    display: none;
    margin-top: 8px;
    padding: 8px;
    border-radius: 10px;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.3));
    gap: 6px;
    flex-direction: column;
  }
  .new-form.open { display: flex; }
  .new-form input, .new-form select {
    width: 100%;
    padding: 6px 8px;
    border-radius: 7px;
    border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.35));
    background: var(--vscode-input-background);
    color: var(--vscode-input-foreground);
    font-size: 12px;
  }
  .new-form-actions {
    display: flex;
    gap: 6px;
  }
  .btn-primary {
    flex: 1;
    padding: 6px;
    border: none;
    border-radius: 7px;
    background: #3b82f6;
    color: #fff;
    font-weight: 600;
    font-size: 11.5px;
    cursor: pointer;
  }
  .btn-ghost {
    padding: 6px 10px;
    border: none;
    border-radius: 7px;
    background: transparent;
    color: var(--vscode-foreground);
    opacity: 0.75;
    font-size: 11.5px;
    cursor: pointer;
  }

  /* Hızlı Aksiyon Barı */
  .quickbar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 10px;
    border-bottom: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.16));
    gap: 5px;
  }
  .quick-btns {
    display: flex;
    gap: 5px;
  }
  .q-btn {
    padding: 3px 8px;
    border-radius: 6px;
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.28));
    background: var(--vscode-editor-background);
    color: var(--vscode-foreground);
    font-size: 11px;
    cursor: pointer;
  }
  .q-btn:hover { background: var(--vscode-list-hoverBackground); }
  .lang-tag {
    font-size: 10px;
    font-weight: 700;
    padding: 2px 7px;
    border-radius: 999px;
    background: rgba(59, 130, 246, 0.18);
    color: #60a5fa;
  }

  /* ORTA ALAN: Sohbet Akışı */
  .chat-feed {
    flex: 1;
    overflow-y: auto;
    padding: 12px 10px;
    display: flex;
    flex-direction: column;
    gap: 10px;
  }
  .empty-state {
    margin: auto 0;
    text-align: center;
    opacity: 0.72;
    padding: 16px 8px;
    line-height: 1.5;
  }
  .empty-state .icon { font-size: 26px; margin-bottom: 6px; }
  .msg-group {
    display: flex;
    flex-direction: column;
    gap: 4px;
  }
  .bubble-user {
    align-self: flex-end;
    max-width: 92%;
    padding: 8px 11px;
    border-radius: 12px 12px 3px 12px;
    background: rgba(59, 130, 246, 0.2);
    border: 1px solid rgba(59, 130, 246, 0.35);
    font-size: 12px;
    line-height: 1.4;
  }
  .bubble-bot {
    align-self: flex-start;
    max-width: 95%;
    padding: 6px 10px;
    border-radius: 12px 12px 12px 3px;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.22));
    font-size: 11px;
    opacity: 0.9;
  }
  .meta-line {
    font-size: 10px;
    opacity: 0.65;
    margin-top: 2px;
  }

  /* ALT DOCK: Modern Tek Mikrofon + Komut Çubuğu */
  .dock {
    padding: 8px 10px 10px;
    border-top: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.22));
    background: var(--vscode-sideBar-background);
  }
  .live-pill {
    display: none;
    align-items: center;
    justify-content: center;
    gap: 6px;
    font-size: 11px;
    font-weight: 600;
    padding: 4px 10px;
    border-radius: 999px;
    margin-bottom: 7px;
  }
  .live-pill.recording {
    display: flex;
    background: rgba(239, 68, 68, 0.16);
    color: #f87171;
    border: 1px solid rgba(239, 68, 68, 0.4);
  }
  .live-pill.processing {
    display: flex;
    background: rgba(245, 158, 11, 0.16);
    color: #fbbf24;
    border: 1px solid rgba(245, 158, 11, 0.4);
  }
  .composer {
    display: flex;
    align-items: center;
    gap: 6px;
    padding: 5px 6px 5px 11px;
    border-radius: 999px;
    background: var(--vscode-editor-background);
    border: 1px solid var(--vscode-widget-border, rgba(128,128,128,0.35));
    transition: border-color 0.2s, box-shadow 0.2s;
  }
  .composer:focus-within {
    border-color: #3b82f6;
  }
  .composer.recording {
    border-color: #ef4444;
    box-shadow: 0 0 0 2px rgba(239, 68, 68, 0.25);
  }
  .composer input {
    flex: 1;
    min-width: 0;
    border: none;
    outline: none;
    background: transparent;
    color: var(--vscode-foreground);
    font-size: 12px;
  }
  .mic-fab {
    width: 36px;
    height: 36px;
    flex-shrink: 0;
    border-radius: 50%;
    border: none;
    cursor: pointer;
    display: flex;
    align-items: center;
    justify-content: center;
    background: linear-gradient(135deg, #3b82f6, #2563eb);
    color: #ffffff;
    box-shadow: 0 2px 10px rgba(37, 99, 235, 0.4);
    transition: transform 0.12s, background 0.2s, box-shadow 0.2s;
  }
  .mic-fab:hover { transform: scale(1.06); }
  .mic-fab:active { transform: scale(0.95); }
  .mic-fab.recording {
    background: linear-gradient(135deg, #ef4444, #dc2626);
    box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65);
    animation: ringPulse 1.2s infinite;
  }
  .mic-fab.processing {
    background: linear-gradient(135deg, #f59e0b, #d97706);
    cursor: wait;
  }
  @keyframes ringPulse {
    0% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.65); }
    70% { box-shadow: 0 0 0 11px rgba(239, 68, 68, 0); }
    100% { box-shadow: 0 0 0 0 rgba(239, 68, 68, 0); }
  }
</style>
</head>
<body>
  <div class="app">
    <div class="topbar">
      <button class="new-chat-btn" id="openNewBtn">＋ Yeni Sohbet / Dosya</button>

      <div class="new-form" id="newForm">
        <input id="fileNameInput" type="text" placeholder="Dosya adı (örn: hesap_makinesi)" />
        <select id="langSelect">
          <option value="python">Python (.py)</option>
          <option value="javascript">JavaScript (.js)</option>
          <option value="html">HTML (.html)</option>
          <option value="css">CSS (.css)</option>
          <option value="cpp">C++ (.cpp)</option>
          <option value="java">Java (.java)</option>
        </select>
        <div class="new-form-actions">
          <button class="btn-primary" id="createFileBtn">Oluştur & Aç</button>
          <button class="btn-ghost" id="cancelNewBtn">İptal</button>
        </div>
      </div>

      <div class="sessions-header" id="sessionsHeader">
        <span>Sohbetler</span>
        <span id="sessionsChevron">▾</span>
      </div>
      <div class="sessions-list" id="sessionTabs"></div>
    </div>

    <div class="quickbar">
      <div class="quick-btns">
        <button class="q-btn" data-action="run">▶ Çalıştır</button>
        <button class="q-btn" data-action="clear_file">🧹 Temizle</button>
        <button class="q-btn" data-action="undo">↩ Geri Al</button>
      </div>
      <span class="lang-tag" id="langBadge">PYTHON</span>
    </div>

    <div class="chat-feed" id="chatFeed">
      <div class="empty-state">
        <div class="icon">🎙️</div>
        <div><strong>Yeni bir dosya oluşturun</strong> veya alttaki <strong>mikrofona</strong> tıklayıp Türkçe konuşun.</div>
      </div>
    </div>

    <div class="dock">
      <div class="live-pill" id="livePill"></div>
      <div class="composer" id="composer">
        <input id="cmdInput" type="text" placeholder="Komut yaz veya mikrofona bas..." />
        <button class="mic-fab" id="micFab" title="Konuşmayı Başlat / Durdur (F8)">
          <svg id="micIcon" width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round">
            <path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/>
            <path d="M19 10v2a7 7 0 0 1-14 0v-2"/>
            <line x1="12" y1="19" x2="12" y2="22"/>
          </svg>
        </button>
      </div>
    </div>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    const openNewBtn = document.getElementById("openNewBtn");
    const newForm = document.getElementById("newForm");
    const cancelNewBtn = document.getElementById("cancelNewBtn");
    const createFileBtn = document.getElementById("createFileBtn");
    const fileNameInput = document.getElementById("fileNameInput");
    const langSelect = document.getElementById("langSelect");
    const sessionTabs = document.getElementById("sessionTabs");
    const langBadge = document.getElementById("langBadge");
    const chatFeed = document.getElementById("chatFeed");
    const livePill = document.getElementById("livePill");
    const composer = document.getElementById("composer");
    const cmdInput = document.getElementById("cmdInput");
    const micFab = document.getElementById("micFab");

    const MIC_SVG = '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z"/><path d="M19 10v2a7 7 0 0 1-14 0v-2"/><line x1="12" y1="19" x2="12" y2="22"/></svg>';
    const STOP_SVG = '<svg width="15" height="15" viewBox="0 0 24 24" fill="currentColor"><rect x="5" y="5" width="14" height="14" rx="3"/></svg>';
    const SPIN_SVG = '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.5"><circle cx="12" cy="12" r="9" stroke-opacity="0.3"/><path d="M21 12a9 9 0 0 0-9-9"/></svg>';

    openNewBtn.addEventListener("click", () => {
      newForm.classList.toggle("open");
      if (newForm.classList.contains("open")) fileNameInput.focus();
    });
    cancelNewBtn.addEventListener("click", () => newForm.classList.remove("open"));

    function doCreateFile() {
      const name = fileNameInput.value.trim();
      if (!name) { fileNameInput.focus(); return; }
      vscode.postMessage({ type: "createFile", name, language: langSelect.value });
      fileNameInput.value = "";
      newForm.classList.remove("open");
    }
    createFileBtn.addEventListener("click", doCreateFile);
    fileNameInput.addEventListener("keydown", (e) => { if (e.key === "Enter") doCreateFile(); });

    micFab.addEventListener("click", () => vscode.postMessage({ type: "toggle" }));

    document.querySelectorAll(".q-btn").forEach((btn) => {
      btn.addEventListener("click", () => {
        vscode.postMessage({ type: "quickAction", action: btn.getAttribute("data-action") });
      });
    });

    cmdInput.addEventListener("keydown", (e) => {
      if (e.key === "Enter") {
        const val = cmdInput.value.trim();
        if (!val) return;
        vscode.postMessage({ type: "textCommand", text: val });
        cmdInput.value = "";
      }
    });

    const sessionsHeader = document.getElementById("sessionsHeader");
    const sessionsChevron = document.getElementById("sessionsChevron");
    sessionsHeader.addEventListener("click", () => {
      sessionTabs.classList.toggle("collapsed");
      sessionsChevron.textContent = sessionTabs.classList.contains("collapsed") ? "▸" : "▾";
    });

    function esc(s) {
      return String(s || "").replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");
    }

    window.addEventListener("message", (event) => {
      const msg = event.data;
      if (msg.type !== "state") return;

      langBadge.textContent = (msg.language || "python").toUpperCase();

      // Dikey Sohbetler Listesi (Antigravity tarzı)
      const list = msg.sessions || [];
      if (list.length === 0) {
        sessionTabs.innerHTML = '<div style="font-size:11px;opacity:0.5;padding:4px 6px;">Henüz sohbet yok.</div>';
      } else {
        sessionTabs.innerHTML = list.map((s) =>
          '<div class="session-row' + (s.filePath === msg.activeFile ? ' active' : '') + '" data-path="' + esc(s.filePath) + '">' +
            '<span class="session-name" title="' + esc(s.name) + '">' + esc(s.name) + '</span>' +
            '<span class="session-right">' +
              '<span class="session-time">' + esc(s.updatedAt || s.language.toUpperCase()) + '</span>' +
              '<button class="session-del" data-del="' + esc(s.filePath) + '" title="Listeden kaldır">×</button>' +
            '</span>' +
          '</div>'
        ).join("");

        sessionTabs.querySelectorAll(".session-row").forEach((el) => {
          el.addEventListener("click", () => {
            vscode.postMessage({ type: "switchSession", filePath: el.getAttribute("data-path") });
          });
        });
        sessionTabs.querySelectorAll(".session-del").forEach((btn) => {
          btn.addEventListener("click", (e) => {
            e.stopPropagation();
            vscode.postMessage({ type: "removeSession", filePath: btn.getAttribute("data-del") });
          });
        });
      }

      // Mikrofon ve durum
      micFab.className = "mic-fab";
      composer.className = "composer";
      livePill.className = "live-pill";
      livePill.textContent = "";

      if (msg.state === "recording") {
        micFab.classList.add("recording");
        composer.classList.add("recording");
        micFab.innerHTML = STOP_SVG;
        livePill.classList.add("recording");
        livePill.textContent = "● Dinleniyor — bitirmek için tekrar tıklayın";
      } else if (msg.state === "processing") {
        micFab.classList.add("processing");
        micFab.innerHTML = SPIN_SVG;
        livePill.classList.add("processing");
        livePill.textContent = "⏳ Groq koda çeviriyor ve AST doğruluyor...";
      } else {
        micFab.innerHTML = MIC_SVG;
      }

      // Sohbet akışı
      const items = msg.messages || [];
      if (items.length === 0) {
        chatFeed.innerHTML =
          '<div class="empty-state">' +
            '<div class="icon">🎙️</div>' +
            '<div><strong>' + esc(msg.activeFileName) + '</strong> oturumu hazır.<br/>Alttaki mikrofona tıklayıp konuşun veya <strong>+ Yeni Dosya</strong> açın.</div>' +
          '</div>';
      } else {
        chatFeed.innerHTML = items.map((m) =>
          '<div class="msg-group">' +
            '<div class="bubble-user">' + esc(m.text) + '</div>' +
            '<div class="bubble-bot">' +
              '<div>✓ ' + esc(m.summary) + '</div>' +
              '<div class="meta-line">' + esc(m.type) + (m.valid ? ' • AST ✓' : '') + ' • ' + m.ms + ' ms • ' + esc(m.time) + '</div>' +
            '</div>' +
          '</div>'
        ).join("");
        chatFeed.scrollTop = chatFeed.scrollHeight;
      }
    });

    vscode.postMessage({ type: "ready" });
  </script>
</body>
</html>`;
}

/**
 * @param {vscode.ExtensionContext} context
 */
function activate(context) {
  extContext = context;
  loadSessionsState();
  outputChannel = vscode.window.createOutputChannel("Türkçe Sesli Kod Asistanı");
  statusBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
  statusBar.show();

  if (vscode.window.activeTextEditor) {
    ensureSessionForEditor(vscode.window.activeTextEditor);
  }
  updateStatusBar();

  /** @type {vscode.WebviewViewProvider} */
  const sidebarProvider = {
    resolveWebviewView(webviewView) {
      sidebarView = webviewView;
      webviewView.webview.options = { enableScripts: true };
      webviewView.webview.html = getSidebarHtml();
      webviewView.onDidDispose(() => {
        if (sidebarView === webviewView) sidebarView = null;
      });
      webviewView.webview.onDidReceiveMessage(async (msg) => {
        if (msg.type === "ready") {
          syncSidebar();
        } else if (msg.type === "toggle") {
          toggleRecording();
        } else if (msg.type === "createFile" && msg.name) {
          await createAndOpenFileSession(msg.name, msg.language || "python");
        } else if (msg.type === "switchSession" && msg.filePath) {
          await switchToSession(msg.filePath);
        } else if (msg.type === "removeSession" && msg.filePath) {
          removeSession(msg.filePath);
        } else if (msg.type === "quickAction") {
          await executeEditorAction({ action: msg.action });
        } else if (msg.type === "textCommand" && msg.text) {
          sendJson({
            type: "text_command",
            text: msg.text,
            language: getActiveLanguage(),
            context: getEditorContext(),
          });
        }
      });
      syncSidebar();
    },
  };

  context.subscriptions.push(
    statusBar,
    outputChannel,
    vscode.window.registerWebviewViewProvider("sesliKod.sidebarView", sidebarProvider),
    vscode.commands.registerCommand("sesliKod.connect", () => connectServer(false)),
    vscode.commands.registerCommand("sesliKod.toggleRecording", toggleRecording),
    vscode.commands.registerCommand("sesliKod.sendTextCommand", async () => {
      if (!socket || socket.readyState !== 1) {
        vscode.window.showWarningMessage("Sunucu henüz hazır değil.");
        return;
      }
      const text = await vscode.window.showInputBox({
        prompt: "Türkçe kodlama komutu girin",
        placeHolder: "Örn: vize final hesaplayan python kodu yaz",
      });
      if (text) {
        sendJson({
          type: "text_command",
          text,
          language: getActiveLanguage(),
          context: getEditorContext(),
        });
      }
    }),
    vscode.window.onDidChangeActiveTextEditor((editor) => {
      if (editor) ensureSessionForEditor(editor);
      updateStatusBar();
    })
  );

  connectServer(true);
}

function deactivate() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (socket) {
    socket.close();
    socket = null;
  }
  if (backendProcess && !backendProcess.killed) {
    backendProcess.kill();
    backendProcess = null;
  }
}

module.exports = { activate, deactivate };
