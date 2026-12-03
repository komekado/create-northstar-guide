// Northstar 進度收集器
// 從 Minecraft 伺服器（UltraServers）以 SFTP 下載 world 統計檔，
// 計算各玩家的攻略階段與材料收集量，寫入 data/progress.json 並 push 到 GitHub。
//
// 設定：同資料夾的 config.json（見 config.example.json）

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { execFileSync } from "node:child_process";
import SftpClient from "ssh2-sftp-client";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = join(HERE, "..");

// ── 設定 ─────────────────────────────────────────────
// 優先順序：環境變數（GitHub Actions 用 COLLECT_* secrets）> config.json
let cfg = {};
const cfgPath = join(HERE, "config.json");
if (existsSync(cfgPath)) cfg = JSON.parse(readFileSync(cfgPath, "utf8"));
cfg.host = process.env.COLLECT_HOST || cfg.host;
cfg.port = Number(process.env.COLLECT_PORT) || cfg.port;
cfg.user = process.env.COLLECT_USER || cfg.user;
cfg.password = process.env.COLLECT_PASSWORD || cfg.password;
cfg.remoteBase = process.env.COLLECT_BASE || cfg.remoteBase;
cfg.serverName = process.env.COLLECT_SERVER_NAME || cfg.serverName;
if (!cfg.host || !cfg.user || !cfg.password || !cfg.remoteBase) {
  console.error("缺少 SFTP 設定（config.json 或 COLLECT_* 環境變數）。");
  process.exit(1);
}

// ── 階段 / 材料定義 ──────────────────────────────────
// 階段：crafted 或 picked_up 有該物品即達成（液態燃料無法追蹤，以引擎間接推定）
const STAGE_ITEMS = {
  telescope: ["northstar:telescope"],
  starmap:   ["northstar:star_map*"],
  engine:    ["northstar:jet_engine"],
  station:   ["northstar:rocket_station"],
  controls:  ["northstar:rocket_controls"],
};

// 材料：picked_up 與 crafted 相加（通常不重複計算）
const MATERIAL_RULES = [
  { key: "iron_sheet",          pick: ["create:iron_sheet"],                 craft: ["create:iron_sheet"] },
  { key: "iron_ingot",          pick: ["minecraft:iron_ingot"],              craft: [] },
  { key: "wool",                pick: ["minecraft:wool", "minecraft:*_wool"],craft: [] },
  { key: "amethyst",            pick: ["minecraft:amethyst_shard"],          craft: [] },
  { key: "tinted_glass",        pick: ["minecraft:tinted_glass"],            craft: ["minecraft:tinted_glass"] },
  { key: "copper_ingot",        pick: ["minecraft:copper_ingot"],            craft: [] },
  { key: "gold_ingot",          pick: ["minecraft:gold_ingot"],              craft: [] },
  { key: "brass_ingot",         pick: ["create:brass_ingot"],                craft: ["create:brass_ingot"] },
  { key: "precision_mechanism", pick: ["create:precision_mechanism"],        craft: ["create:precision_mechanism"] },
  { key: "coal",                pick: ["minecraft:coal"],                    craft: [] },
  { key: "paper",               pick: ["minecraft:paper"],                   craft: ["minecraft:paper"] },
  { key: "super_glue",          pick: ["create:super_glue"],                 craft: ["create:super_glue"] },
];

function matchKeys(map, patterns) {
  let total = 0;
  for (const key of Object.keys(map)) {
    for (const p of patterns) {
      if (p.endsWith("*")) { if (key.startsWith(p.slice(0, -1))) { total += map[key]; break; } }
      else if (p.includes("*")) {
        const re = new RegExp("^" + p.replace(/\*/g, "[a-z_]*") + "$");
        if (re.test(key)) { total += map[key]; break; }
      }
      else if (key === p) { total += map[key]; break; }
    }
  }
  return total;
}

// ── SFTP 下載 ────────────────────────────────────────
const sftp = new SftpClient();
let chestweb = null;     // world/chestweb.json（ChestWeb mod）
let usercache = [];
const statsFiles = [];   // { name, json }
const advFiles = [];     // { uuid, json }

// --probe：登入後印出實際環境，幫助確認路徑
if (process.argv.includes("--probe")) {
  const c = new SftpClient();
  try {
    await c.connect({ host: cfg.host, port: cfg.port || 22, username: cfg.user, password: cfg.password });
    console.log("cwd:", await c.realPath("."));
    for (const dir of [".", "/", "/home", "/home/container", "/container", "/minecraft", cfg.remoteBase]) {
      try {
        const list = await c.list(dir);
        console.log(`\n[dir] ${dir} →`);
        console.log(list.map(e => (e.type === "d" ? "[D] " : "    ") + e.name).join("\n"));
      } catch (e) {
        console.log(`\n[dir] ${dir} → list 失敗: ${e.message}`);
      }
    }
  } finally { await c.end(); }
  process.exit(0);
}

try {
  await sftp.connect({ host: cfg.host, port: cfg.port || 22, username: cfg.user, password: cfg.password });
  let base = cfg.remoteBase.replace(/\/$/, "");
  const serverRoot = base.slice(0, base.lastIndexOf("/")) || "/";

  // 確認 world 資料夾存在；不行就列出上層目錄找線索、或從 server.properties 的 level-name 推測
  try {
    await sftp.list(base);
  } catch {
    console.warn(`警告：list ${base} 失敗，列出 ${serverRoot} 找線索…`);
    try {
      const entries = await sftp.list(serverRoot);
      console.log(`${serverRoot} 內容：` + entries.map(e => (e.type === "d" ? "[D] " : "    ") + e.name).join(" | "));
      const propsEntry = entries.find(e => e.name === "server.properties");
      if (propsEntry) {
        const props = (await sftp.get(`${serverRoot}/server.properties`)).toString("utf8");
        const m = props.match(/^level-name=(.+)$/m);
        if (m) {
          base = `${serverRoot}/${m[1].trim()}`;
          console.log(`改用 world 路徑：${base}`);
          await sftp.list(base);
        }
      }
    } catch (e) {
      throw new Error(`無法確認 world 資料夾（試過 ${cfg.remoteBase}）—— 請根據上面列出的目錄內容修正 config.json 的 remoteBase。${e}`);
    }
  }

  async function safeList(dir) {
    try { return await sftp.list(dir); }
    catch { console.warn(`警告：list ${dir} 失敗（資料夾不存在？）`); return []; }
  }

  // usercache.json 在伺服器根目錄（world 的上一層），其次才試 world 內
  for (const p of [`${serverRoot}/usercache.json`, `${base}/usercache.json`]) {
    try { usercache = JSON.parse((await sftp.get(p)).toString("utf8")); break; } catch {}
  }
  if (!usercache.length) console.warn("警告：讀不到 usercache.json，玩家名稱將以 UUID 顯示");

  const advList = await safeList(`${base}/advancements`);
  for (const f of advList.filter(f => f.name.endsWith(".json"))) {
    const json = JSON.parse((await sftp.get(`${base}/advancements/${f.name}`)).toString("utf8"));
    advFiles.push({ uuid: f.name.replace(/\.json$/, ""), json });
  }

  const statList = await safeList(`${base}/stats`);
  for (const f of statList.filter(f => f.name.endsWith(".json"))) {
    const json = JSON.parse((await sftp.get(`${base}/stats/${f.name}`)).toString("utf8"));
    statsFiles.push({ uuid: f.name.replace(/\.json$/, ""), json });
  }

  // ChestWeb mod が書き出す共有チェストデータ（無くても続行）
  try {
    chestweb = JSON.parse((await sftp.get(`${base}/chestweb.json`)).toString("utf8"));
  } catch { console.warn("警告：chestweb.json が読めません（ChestWeb mod 未導入 or まだ書き出しなし）"); }
} finally {
  await sftp.end();
}

const uuidToName = Object.fromEntries(usercache.map(u => [u.uuid, u.name]));

if (!statsFiles.length && !advFiles.length) {
  console.error(`錯誤：world 資料夾裡沒有 stats/advancements 檔案 —— 請確認 remoteBase（目前：${cfg.remoteBase}）是否指向正確的 world 資料夾。`);
  process.exit(1);
}

// ── 計算各玩家進度 ───────────────────────────────────
const players = [];
const uuids = new Set([...statsFiles.map(s => s.uuid), ...advFiles.map(a => a.uuid)]);

for (const uuid of uuids) {
  const sf = statsFiles.find(s => s.uuid === uuid);
  const af = advFiles.find(a => a.uuid === uuid);
  const picked = (sf?.json?.stats?.["minecraft:picked_up"]) || {};
  const crafted = (sf?.json?.stats?.["minecraft:crafted"]) || {};

  const stages = {};
  for (const [stage, patterns] of Object.entries(STAGE_ITEMS)) {
    stages[stage] = matchKeys(picked, patterns) + matchKeys(crafted, patterns) > 0;
  }
  stages.moon = !!(af?.json?.["northstar:one_small_step"]?.done);
  stages.mars = !!(af?.json?.["northstar:one_giant_leap"]?.done);

  const materials = {};
  for (const rule of MATERIAL_RULES) {
    materials[rule.key] = matchKeys(picked, rule.pick) + matchKeys(crafted, rule.craft);
  }

  players.push({ name: uuidToName[uuid] || uuid.slice(0, 8), stages, materials });
}

players.sort((a, b) => a.name.localeCompare(b.name));

// 階段以伺服器全體計量：任一玩家達成即為完成，並記錄達成者
const STAGE_KEYS = [...Object.keys(STAGE_ITEMS), "moon", "mars"];
const stages = {};
for (const k of STAGE_KEYS) {
  const by = players.filter(p => p.stages[k]).map(p => p.name);
  stages[k] = { done: by.length > 0, by };
}

// ── 寫入並推送 ───────────────────────────────────────
const now = new Date();
const updated = new Date(now.getTime() - now.getTimezoneOffset() * 60000).toISOString().slice(0, 16) + " (UTC+8)";
const out = {
  sample: false,
  updated,
  server: cfg.serverName || "MineAllSMP",
  stages,
  players: players.map(p => ({ name: p.name, materials: p.materials })),
};

const outPath = join(REPO, "data", "progress.json");
const prev = existsSync(outPath) ? readFileSync(outPath, "utf8") : "";
const next = JSON.stringify(out, null, 2) + "\n";

// chestweb.json（ChestWeb mod 的共享箱資料）→ data/chestweb.json
const cwPath = join(REPO, "data", "chestweb.json");
const cwPrev = existsSync(cwPath) ? readFileSync(cwPath, "utf8") : "";
const cwNext = chestweb ? JSON.stringify(chestweb, null, 2) + "\n" : null;

const progressChanged = prev !== next;
const chestwebChanged = cwNext !== null && cwPrev !== cwNext;

if (!progressChanged && !chestwebChanged) {
  console.log(`[${updated}] 資料無變化，不推送。`);
  process.exit(0);
}

if (progressChanged) writeFileSync(outPath, next, "utf8");
if (chestwebChanged) writeFileSync(cwPath, cwNext, "utf8");

const files = [progressChanged && "data/progress.json", chestwebChanged && "data/chestweb.json"].filter(Boolean);

// node 的 spawnSync 找不到 .cmd 包裝的 git —— 先解析出可執行的 git
let GIT = null;
for (const c of ["git", "C:\\Program Files\\Git\\cmd\\git.exe", "C:\\Program Files\\Git\\bin\\git.exe"]) {
  try { execFileSync(c, ["--version"], { stdio: "ignore" }); GIT = c; break; } catch {}
}
if (!GIT) { console.error("錯誤：找不到 git。"); process.exit(1); }

execFileSync(GIT, ["add", ...files], { cwd: REPO });
execFileSync(GIT, ["-c", "user.name=komekado", "-c", "user.email=komekado@users.noreply.github.com",
  "commit", "-m", `progress update ${now.toISOString()}`], { cwd: REPO });
execFileSync(GIT, ["push"], { cwd: REPO });
console.log(`[${updated}] 已更新並推送：${players.length} 位玩家${chestwebChanged ? "＋chestweb 資料" : ""}。`);
