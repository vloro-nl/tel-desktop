// vloro telefoon voor macOS en Windows: app.vloro.tel in een eigen venster,
// met een zwevende belkaart boven alles als iemand belt.
const {
  app,
  BrowserWindow,
  Menu,
  Notification,
  dialog,
  Tray,
  desktopCapturer,
  ipcMain,
  nativeImage,
  powerMonitor,
  screen,
  session,
  shell,
  systemPreferences,
} = require("electron");
const path = require("node:path");
const fs = require("node:fs");
const { startUpdater, install, updateReady, checkNow } = require("./updater");

const BASE = "https://app.vloro.tel";
const isMac = process.platform === "darwin";

let win = null;
let card = null;
let tray = null;
let quitting = false;
let ringing = null; // { id, name, video }
let inCall = false;
let callLive = false; // gesprek is opgenomen
let pendingDeepLink = null;
let myStatus = null; // { status, options: [{id,label}] }
let away = false; // automatisch afwezig gezet

// Eén keer openen; een tweede start (of vlorotel://-link op Windows) gaat naar het bestaande venster
if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", (_e, argv) => {
    const link = argv.find((a) => a.startsWith("vlorotel://"));
    if (link) handleDeepLink(link);
    showWindow();
  });
}
app.setAsDefaultProtocolClient("vlorotel");
app.on("open-url", (e, url) => {
  e.preventDefault();
  if (win) handleDeepLink(url);
  else pendingDeepLink = url;
});

/** Terug uit de browser na inloggen met Google: vlorotel://login?code=... */
function handleDeepLink(url) {
  try {
    const u = new URL(url);
    if (u.host === "login" && u.searchParams.get("code")) {
      win?.loadURL(`${BASE}/api/auth/app/${encodeURIComponent(u.searchParams.get("code"))}`);
      showWindow();
    }
  } catch {}
}

function showWindow() {
  if (!win) return;
  if (win.isMinimized()) win.restore();
  win.show();
  win.focus();
}

function toWeb(event, data) {
  if (!win) return;
  const arg = data === undefined ? "" : `, ${JSON.stringify(String(data))}`;
  win.webContents.executeJavaScript(`window.vloroNative && window.vloroNative(${JSON.stringify(event)}${arg})`).catch(() => {});
}

function createWindow() {
  win = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 380,
    minHeight: 560,
    backgroundColor: "#F3F1EC",
    title: "vloro telefoon",
    show: false,
    webPreferences: {
      additionalArguments: [`--vloro-version=${app.getVersion()}`],
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      sandbox: true,
      // Beltoon en gesprekken moeten ook doorlopen als het venster op de achtergrond staat
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });
  win.webContents.setUserAgent(`${win.webContents.getUserAgent()} VloroTel/${app.getVersion()}`);
  // Vanzelf gestart bij inloggen: stil in de menubalk, niet meteen een venster
  const atLogin = process.argv.includes("--bij-inloggen") || (isMac && app.getLoginItemSettings().wasOpenedAtLogin);
  win.once("ready-to-show", () => !atLogin && win.show());

  // Inloggen met Google kan niet in de app zelf: in de gewone browser, daarna terug via vlorotel://
  const external = (url) => {
    const u = new URL(url);
    if (u.origin === BASE && u.pathname.startsWith("/api/auth/google")) {
      shell.openExternal(`${BASE}/api/auth/google?app=1`);
      return true;
    }
    // Inloglink van een testaccount: in de browser, anders ben je in de app opeens die testcollega
    if (u.origin !== BASE || u.pathname.startsWith("/api/auth/link/") || u.hostname.endsWith("accounts.google.com")) {
      shell.openExternal(url);
      return true;
    }
    return false;
  };
  win.webContents.on("will-navigate", (e, url) => {
    if (external(url)) e.preventDefault();
  });
  win.webContents.setWindowOpenHandler(({ url, frameName }) => {
    // Zwevend gespreksvenster (PiP): een leeg venster dat de site zelf vult
    if (frameName === "vloro-pip" && url === "about:blank") {
      const { workArea } = screen.getPrimaryDisplay();
      return {
        action: "allow",
        overrideBrowserWindowOptions: {
          width: 340,
          height: 230,
          minWidth: 240,
          minHeight: 160,
          x: workArea.x + workArea.width - 340 - 24,
          y: workArea.y + workArea.height - 230 - 24,
          title: "vloro telefoon",
          alwaysOnTop: true,
          frame: false,
          resizable: true,
          minimizable: false,
          maximizable: false,
          fullscreenable: false,
          skipTaskbar: true,
          backgroundColor: "#111111",
          webPreferences: { backgroundThrottling: false },
        },
      };
    }
    if (!external(url)) win.loadURL(url);
    return { action: "deny" };
  });
  win.webContents.on("did-create-window", (child, { frameName }) => {
    if (frameName !== "vloro-pip") return;
    child.setAlwaysOnTop(true, "floating");
    child.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
  });
  // Tijdens een gesprek naar een ander programma: zwevend venster open, terug: weer dicht
  const away = () => callLive && toWeb("pip-open");
  win.on("blur", away);
  win.on("minimize", away);
  win.on("hide", away);
  win.on("focus", () => callLive && toWeb("pip-close"));

  // Venster dicht = verbergen; zo blijf je bereikbaar
  win.on("close", (e) => {
    if (!quitting) {
      e.preventDefault();
      win.hide();
    }
  });

  win.loadURL(BASE);
  if (pendingDeepLink) {
    handleDeepLink(pendingDeepLink);
    pendingDeepLink = null;
  }
}

/* ---------- Zwevende belkaart ---------- */

function showCard(info) {
  ringing = info;
  const { workArea } = screen.getPrimaryDisplay();
  const w = 400;
  const h = 216;
  if (!card) {
    card = new BrowserWindow({
      width: w,
      height: h,
      x: workArea.x + workArea.width - w - 24,
      y: workArea.y + workArea.height - h - 24,
      frame: false,
      transparent: true,
      resizable: false,
      movable: true,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      skipTaskbar: true,
      hasShadow: true,
      alwaysOnTop: true,
      focusable: true,
      show: false,
      ...(isMac ? { type: "panel" } : {}),
      webPreferences: { preload: path.join(__dirname, "card-preload.js"), contextIsolation: true, sandbox: true },
    });
    card.setAlwaysOnTop(true, "screen-saver");
    card.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
    card.loadFile(path.join(__dirname, "card.html"));
    card.on("closed", () => (card = null));
    card.webContents.once("did-finish-load", () => {
      card?.webContents.send("show", ringing);
      card?.showInactive();
    });
  } else {
    card.webContents.send("show", info);
    card.showInactive();
  }
  if (isMac) app.dock?.bounce("critical");
  else win?.flashFrame(true);
}

function hideCard(id) {
  if (id && ringing && ringing.id !== id) return;
  ringing = null;
  card?.close();
  card = null;
  if (isMac) app.dock?.cancelBounce?.(0);
  else win?.flashFrame(false);
}

ipcMain.on("incoming", (_e, json) => {
  try {
    const d = JSON.parse(json);
    // Zit je al in het venster? Dan toont de app zelf de belkaart.
    if (win?.isFocused() && win.isVisible()) return;
    showCard(d);
  } catch {}
});
ipcMain.on("incoming-gone", (_e, id) => hideCard(id));
ipcMain.on("card-answer", (_e, id) => {
  hideCard();
  showWindow();
  toWeb("answer", id);
});
ipcMain.on("card-decline", (_e, id) => {
  hideCard();
  toWeb("decline", id);
});

ipcMain.on("call", (_e, what) => {
  if (what === "started") {
    hideCard();
    inCall = true;
  } else if (what === "active") {
    inCall = true;
    callLive = true;
    // Zit je al ergens anders? Meteen zwevend venster
    if (win && (!win.isFocused() || !win.isVisible())) toWeb("pip-open");
  } else if (what === "ended") {
    inCall = false;
    callLive = false;
  }
  updateTray();
});
ipcMain.on("open-external", (_e, url) => {
  if (/^https?:\/\//.test(url)) shell.openExternal(url);
});
/* ---------- Meldingen (berichten e.d.) ----------
   Service-worker-meldingen werken niet in Electron, dus de site vraagt ze hier aan. */
const notices = new Map();
ipcMain.on("notify", (_e, json) => {
  let o;
  try { o = JSON.parse(json); } catch { return; }
  if (!Notification.isSupported()) return;
  // Niet melden als je het venster al voor je hebt
  if (win && win.isVisible() && win.isFocused() && !o.always) return;
  notices.get(o.tag)?.close();
  const n = new Notification({ title: String(o.title || "vloro telefoon"), body: String(o.body || ""), silent: false });
  n.on("click", () => {
    showWindow();
    toWeb("notice", JSON.stringify(o.data || {}));
  });
  n.on("close", () => notices.get(o.tag) === n && notices.delete(o.tag));
  notices.set(o.tag, n);
  n.show();
});
ipcMain.on("notify-close", (_e, tag) => {
  notices.get(tag)?.close();
  notices.delete(tag);
});
ipcMain.on("update-check", () => checkNow());
ipcMain.on("status", (_e, json) => {
  try { myStatus = JSON.parse(json); } catch { return; }
  updateTray();
});
ipcMain.on("unread", (_e, n) => {
  const count = Number(n) || 0;
  if (isMac) app.dock?.setBadge(count ? String(count) : "");
  else app.setBadgeCount(count);
});

/* ---------- Menubalk / systeemvak ---------- */

function updateTray() {
  if (!tray) return;
  const login = app.getLoginItemSettings(isMac ? undefined : { args: ["--bij-inloggen"] }).openAtLogin;
  const label = myStatus?.options.find((o) => o.id === myStatus.status)?.label;
  tray.setToolTip(inCall ? "vloro telefoon · in gesprek" : label ? `vloro telefoon · ${label}` : "vloro telefoon");
  tray.setContextMenu(
    Menu.buildFromTemplate([
      { label: inCall ? "Naar gesprek" : "vloro telefoon openen", click: () => { showWindow(); if (inCall) win?.loadURL(`${BASE}/gesprek`); } },
      ...(myStatus
        ? [
            { type: "separator" },
            { label: "Status", enabled: false },
            ...myStatus.options.map((o) => ({ label: o.label, type: "radio", checked: o.id === myStatus.status, click: () => { away = false; toWeb("set-status", o.id); } })),
          ]
        : []),
      { type: "separator" },
      ...(updateReady() ? [{ label: `Bijwerken naar ${updateReady()}`, click: () => void install() }, { type: "separator" }] : []),
      { label: "Controleren op updates", click: () => checkNow() },
      { label: "Starten bij inloggen", type: "checkbox", checked: login, click: (i) => { setLogin(i.checked); updateTray(); } },
      { type: "separator" },
      { label: "Stoppen", click: () => { quitting = true; app.quit(); } },
      { label: `Versie ${app.getVersion()}`, enabled: false },
    ]),
  );
}

function createTray() {
  const file = path.join(__dirname, "..", "build", isMac ? "trayTemplate.png" : "tray.png");
  const img = nativeImage.createFromPath(file);
  if (isMac) img.setTemplateImage(true);
  tray = new Tray(img);
  tray.on("click", () => (isMac ? tray.popUpContextMenu() : showWindow()));
  updateTray();
}

/* ---------- Toestemmingen (eerste start) ---------- */

const prefsFile = () => path.join(app.getPath("userData"), "instellingen.json");
function readPrefs() {
  try { return JSON.parse(fs.readFileSync(prefsFile(), "utf8")); } catch { return {}; }
}
function writePrefs(p) {
  try { fs.writeFileSync(prefsFile(), JSON.stringify(p)); } catch {}
}
const privacyPane = (what) => shell.openExternal(`x-apple.systempreferences:com.apple.preference.security?Privacy_${what}`);

async function setupPermissions() {
  if (!isMac) {
    const prefs = readPrefs();
    if (!prefs.welcomed && Notification.isSupported()) {
      new Notification({ title: "vloro telefoon staat klaar", body: "Je krijgt hier een melding als iemand belt of je een bericht stuurt." }).show();
      writePrefs({ ...prefs, welcomed: true });
    }
    return;
  }
  const prefs = readPrefs();
  const status = (t) => systemPreferences.getMediaAccessStatus(t);
  if (!prefs.setupDone) {
    await dialog.showMessageBox(win, {
      type: "info",
      buttons: ["Doorgaan"],
      message: "Welkom bij vloro telefoon",
      detail:
        "Om te kunnen bellen en vergaderen vraagt macOS zo om toestemming voor:\n\n" +
        "• je microfoon (bellen)\n• je camera (videobellen)\n• meldingen (als iemand belt of je een bericht stuurt)\n• schermopname (je scherm delen)\n\n" +
        "Klik bij elke vraag op Toestaan.",
    });
    await systemPreferences.askForMediaAccess("microphone").catch(() => {});
    await systemPreferences.askForMediaAccess("camera").catch(() => {});
    // Eerste melding: hiermee vraagt macOS om meldingen toe te staan
    if (Notification.isSupported()) new Notification({ title: "vloro telefoon staat klaar", body: "Zo zie je het als iemand belt of je een bericht stuurt." }).show();
    // Schermopname: macOS vraagt pas bij een eerste poging
    if (status("screen") !== "granted") await desktopCapturer.getSources({ types: ["screen"], thumbnailSize: { width: 1, height: 1 } }).catch(() => {});
    writePrefs({ ...prefs, setupDone: true });
    return;
  }
  // Later: microfoon geweigerd? Dan helpen we je naar de juiste instelling.
  const missing = [];
  if (status("microphone") === "denied") missing.push(["microfoon", "Microphone"]);
  if (status("camera") === "denied") missing.push(["camera", "Camera"]);
  if (status("microphone") === "not-determined") await systemPreferences.askForMediaAccess("microphone").catch(() => {});
  if (status("camera") === "not-determined") await systemPreferences.askForMediaAccess("camera").catch(() => {});
  if (missing.length) {
    const { response } = await dialog.showMessageBox(win, {
      type: "warning",
      buttons: ["Instellingen openen", "Later"],
      defaultId: 0,
      message: `vloro telefoon mag je ${missing.map((m) => m[0]).join(" en ")} niet gebruiken`,
      detail: "Zet vloro telefoon aan in Systeeminstellingen → Privacy en beveiliging, en start de app daarna opnieuw.",
    });
    if (response === 0) privacyPane(missing[0][1]);
  }
}

/* ---------- Vanzelf afwezig ----------
   Mac op slot, slaapstand of 10 minuten niets gedaan: afwezig. Terug: je oude status. */
const IDLE_SEC = 10 * 60;
function setAway(on) {
  if (on === away || (on && inCall)) return;
  away = on;
  toWeb("away", on ? "1" : "0");
}
function watchAway() {
  powerMonitor.on("lock-screen", () => setAway(true));
  powerMonitor.on("suspend", () => setAway(true));
  powerMonitor.on("unlock-screen", () => setAway(false));
  powerMonitor.on("resume", () => setTimeout(() => powerMonitor.getSystemIdleState(60) === "active" && setAway(false), 2000));
  setInterval(() => {
    const idle = powerMonitor.getSystemIdleTime();
    if (idle >= IDLE_SEC) setAway(true);
    else if (away && idle < 30 && powerMonitor.getSystemIdleState(60) !== "locked") setAway(false);
  }, 30_000);
}

function setLogin(on) {
  app.setLoginItemSettings({ openAtLogin: on, ...(isMac ? {} : { args: ["--bij-inloggen"] }) });
}

/** Eerste keer: vanzelf starten als je inlogt (uit te zetten in het menu). */
function loginDefault() {
  const prefs = readPrefs();
  if (prefs.loginDefault) return;
  setLogin(true);
  writePrefs({ ...readPrefs(), loginDefault: true });
}

/* ---------- Start ---------- */

app.whenReady().then(async () => {
  // Microfoon en camera alleen voor app.vloro.tel
  session.defaultSession.setPermissionRequestHandler((wc, permission, cb) => {
    const ok = wc.getURL().startsWith(BASE) && ["media", "notifications", "clipboard-sanitized-write", "fullscreen", "display-capture"].includes(permission);
    cb(ok);
  });
  session.defaultSession.setPermissionCheckHandler((wc, permission) => !!wc && wc.getURL().startsWith(BASE) && ["media", "notifications"].includes(permission));
  // Scherm delen: het keuzevenster van het systeem (macOS) of het hele scherm (Windows)
  session.defaultSession.setDisplayMediaRequestHandler(
    (_req, cb) => {
      desktopCapturer.getSources({ types: ["screen"] }).then((s) => cb(s[0] ? { video: s[0] } : {})).catch(() => cb({}));
    },
    { useSystemPicker: true },
  );

  const menu = Menu.buildFromTemplate([
    ...(isMac ? [{ role: "appMenu" }] : []),
    { role: "editMenu" },
    { label: "Weergave", submenu: [{ role: "reload", label: "Opnieuw laden" }, { role: "togglefullscreen" }, { type: "separator" }, { role: "zoomIn" }, { role: "zoomOut" }, { role: "resetZoom" }] },
    { role: "windowMenu" },
  ]);
  Menu.setApplicationMenu(menu);

  createWindow();
  createTray();
  loginDefault();
  updateTray();
  watchAway();
  win.webContents.once("did-finish-load", () => void setupPermissions());
  startUpdater({
    // Zelf gevraagd (knop): alleen niet tijdens een gesprek. Automatisch: ook niet als je de app gebruikt.
    canInstallNow: (manual) => !inCall && (manual || !(win && win.isFocused())),
    readyCb: () => updateTray(),
    status: (st) => toWeb("update", JSON.stringify(st)),
  });
  app.on("activate", () => showWindow());
});

app.on("before-quit", (e) => {
  quitting = true;
  // Update klaar? Dan bij afsluiten installeren (de volgende keer start de nieuwe versie)
  if (updateReady() && !inCall) {
    e.preventDefault();
    void install(false);
  }
});
app.on("window-all-closed", () => {
  // Blijft draaien in de menubalk/het systeemvak
});
