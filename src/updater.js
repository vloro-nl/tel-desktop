// Automatisch bijwerken: haalt de nieuwste versie van GitHub (vloro-nl/tel-desktop)
// en installeert die zelf. macOS: app vervangen en herstarten. Windows: installer stil draaien.
const { app } = require("electron");
const { execFile, spawn } = require("node:child_process");
const fs = require("node:fs");
const fsp = require("node:fs/promises");
const path = require("node:path");

const REPO = "vloro-nl/tel-desktop";
const isMac = process.platform === "darwin";
const run = (cmd, args) =>
  new Promise((ok, fail) => execFile(cmd, args, { maxBuffer: 20e6 }, (e, out, err) => (e ? fail(new Error(err || e.message)) : ok(String(out) + String(err)))));

const newer = (a, b) => {
  const x = a.split(".").map(Number);
  const y = b.split(".").map(Number);
  for (let i = 0; i < 3; i++) if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  return false;
};

let ready = null;
let relaunchPath = null; // als de app een andere naam krijgt // { version, apply: () => Promise<void> }
let busy = false;
const log = (...a) => console.log("[update]", ...a);

/** Ondertekening (certificaat) van een .app, om te checken dat de update echt van ons is. */
async function authority(appPath) {
  const out = await run("codesign", ["-dvvv", appPath]);
  return (out.match(/^Authority=.*$/gm) || []).join("|");
}

async function download(url, file) {
  const res = await fetch(url, { headers: { "User-Agent": "vloro-tel" }, redirect: "follow" });
  if (!res.ok) throw new Error(`download ${res.status}`);
  await fsp.writeFile(file, Buffer.from(await res.arrayBuffer()));
}

async function check() {
  if (busy || ready || !app.isPackaged) return;
  busy = true;
  try {
    const res = await fetch(`https://api.github.com/repos/${REPO}/releases/latest`, { headers: { "User-Agent": "vloro-tel", Accept: "application/vnd.github+json" } });
    if (!res.ok) return log("check", res.status);
    const rel = await res.json();
    const version = String(rel.tag_name || "").replace(/^v/, "");
    if (!version || !newer(version, app.getVersion())) return;
    const want = isMac ? "vloro-tel-mac.zip" : "vloro-tel-win.exe";
    const asset = (rel.assets || []).find((a) => a.name === want);
    if (!asset) return;
    log("nieuwe versie", version);
    const dir = path.join(app.getPath("userData"), "update");
    await fsp.rm(dir, { recursive: true, force: true });
    await fsp.mkdir(dir, { recursive: true });
    const file = path.join(dir, want);
    await download(asset.browser_download_url, file);

    if (isMac) {
      const current = path.resolve(process.execPath, "../../..");
      await run("ditto", ["-x", "-k", file, dir]);
      const fresh = (await fsp.readdir(dir)).find((n) => n.endsWith(".app"));
      if (!fresh) throw new Error("geen .app in zip");
      const next = path.join(dir, fresh);
      await run("codesign", ["--verify", "--deep", "--strict", next]);
      // Zelfde certificaat als de app die nu draait? (anders niet installeren)
      const [a, b] = await Promise.all([authority(current).catch(() => ""), authority(next)]);
      if (a && a !== b) throw new Error("ander certificaat, update overgeslagen");
      ready = {
        version,
        apply: async () => {
          const old = `${current}.oud`;
          const tmp = `${current}.nieuw`;
          await fsp.rm(tmp, { recursive: true, force: true });
          await run("ditto", [next, tmp]); // naast de huidige app, zelfde schijf
          await fsp.rm(old, { recursive: true, force: true });
          await fsp.rename(current, old);
          await fsp.rename(tmp, current);
          fsp.rm(old, { recursive: true, force: true }).catch(() => {});
          // Nieuwe naam voor de app? Dan ook het bestand hernoemen.
          const named = path.join(path.dirname(current), fresh);
          if (named !== current && !fs.existsSync(named)) {
            await fsp.rename(current, named);
            relaunchPath = path.join(named, "Contents", "MacOS", path.basename(process.execPath).replace(/^vloro tel$/, "vloro telefoon"));
          }
        },
      };
    } else {
      ready = {
        version,
        apply: async (relaunchAfter) => {
          // Stil installeren en daarna de app weer starten
          spawn(file, relaunchAfter ? ["/S", "--force-run"] : ["/S"], { detached: true, stdio: "ignore" }).unref();
        },
      };
    }
    log("klaar om te installeren", version);
    onReady?.(version);
  } catch (e) {
    log("mislukt", e.message);
  } finally {
    busy = false;
  }
}

let onReady = null;

/** Installeert de klaarstaande update en herstart de app. */
async function install(relaunch = true) {
  if (!ready) return false;
  const r = ready;
  ready = null;
  try {
    await r.apply(relaunch);
    if (isMac && relaunch) app.relaunch(relaunchPath && fs.existsSync(relaunchPath) ? { execPath: relaunchPath } : undefined);
    app.exit(0);
    return true;
  } catch (e) {
    log("installeren mislukt", e.message);
    return false;
  }
}

/**
 * Start het bijwerken. canInstallNow(): mag het nu meteen (geen gesprek, venster niet in gebruik)?
 * readyCb(version): voor bv. een menu-item "Bijwerken naar …".
 */
function startUpdater({ canInstallNow, readyCb }) {
  onReady = (v) => {
    readyCb?.(v);
    // Net opgestart en niemand bezig? Meteen bijwerken (duurt een paar seconden).
    if (process.uptime() < 120 && canInstallNow()) void install();
  };
  setTimeout(() => void check(), 5000);
  setInterval(() => void check(), 4 * 60 * 60 * 1000);
  // Elk uur: klaarstaande update installeren als er niemand bezig is
  setInterval(() => ready && canInstallNow() && void install(), 60 * 60 * 1000);
}

const updateReady = () => (ready ? ready.version : null);

module.exports = { startUpdater, install, updateReady };
