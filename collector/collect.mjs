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
const cfgPath = join(HERE, "config.json");
if (!existsSync(cfgPath)) {
  console.error("缺少 config.json —— 請複製 config.example.json 並填入 SFTP 資訊。");
  process.exit(1);
}
const cfg = JSON.parse(readFileSync(cfgPath, "utf8"));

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
let usercache = [];
const statsFiles = [];   // { name, json }
const advFiles = [];     // { uuid, json }

try {
  await sftp.connect({ host: cfg.host, port: cfg.port || 22, username: cfg.user, password: cfg.password });
  const base = cfg.remoteBase.replace(/\/$/, "");

  try {
    const buf = await sftp.get(`${base}/usercache.json`);
    usercache = JSON.parse(buf.toString("utf8"));
  } catch { console.warn("警告：讀不到 usercache.json，玩家名稱將以 UUID 顯示"); }

  const advList = await sftp.list(`${base}/advancements`);
  for (const f of advList.filter(f => f.name.endsWith(".json"))) {
    const json = JSON.parse((await sftp.get(`${base}/advancements/${f.name}`)).toString("utf8"));
    advFiles.push({ uuid: f.name.replace(/\.json$/, ""), json });
  }

  const statList = await sftp.list(`${base}/stats`);
  for (const f of statList.filter(f => f.name.endsWith(".json"))) {
    const json = JSON.parse((await sftp.get(`${base}/stats/${f.name}`)).toString("utf8"));
    statsFiles.push({ uuid: f.name.replace(/\.json$/, ""), json });
  }
} finally {
  await sftp.end();
}

const uuidToName = Object.fromEntries(usercache.map(u => [u.uuid, u.name]));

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

if (prev === next) { console.log(`[${updated}] 資料無變化，不推送。`); process.exit(0); }
writeFileSync(outPath, next, "utf8");

execFileSync("git", ["add", "data/progress.json"], { cwd: REPO });
execFileSync("git", ["-c", "user.name=komekado", "-c", "user.email=komekado@users.noreply.github.com",
  "commit", "-m", `progress update ${now.toISOString()}`], { cwd: REPO });
execFileSync("git", ["push"], { cwd: REPO });
console.log(`[${updated}] 已更新並推送：${players.length} 位玩家。`);
