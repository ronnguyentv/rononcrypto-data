// Bản đồ thanh lý Hyperliquid cho rononcrypto.com: quét vị thế BTC/ETH của các ví có tài sản > 100.000 USD
// (leaderboard công khai), gom theo mức giá thanh lý. Kết quả ghi vào kho site (thư mục WEB_DIR):
// src/data/liq.json, src/data/liq-wallets.json, public/data/liq-heat.json, public/data/whales.json (trang cá voi gom hàng).
//   node scripts/snapshot-liq.mjs         → mỗi giờ: mọi ví đang có vị thế BTC/ETH + 1/4 số ví còn lại (xoay vòng 4 phần,
//                                           nên ví mới mở vị thế được bắt trong tối đa 4 giờ)
//   node scripts/snapshot-liq.mjs --full  → quét toàn bộ ví trong một lần (~21 phút), dùng khi cần dựng lại danh sách
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { resolve } from 'node:path';

const API = 'https://api.hyperliquid.xyz/info';
const MIN_ACCOUNT = 100_000;
const PARTS = 4;
const COINS = { BTC: { bucket: 250, heat: 250 }, ETH: { bucket: 10, heat: 10 } };
const HEAT_RANGE = 0.2;         // heatmap giữ các mức thanh lý trong ±20% quanh giá
const HISTORY_DAYS = 30;
const CONC = 6, MIN_GAP = 110;  // ~9 yêu cầu/giây, dưới giới hạn 1200 weight/phút của Hyperliquid
const WEB = resolve(process.env.WEB_DIR || 'web');
const OUT = (f) => `${WEB}/src/data/${f}`;
const PUB = (f) => `${WEB}/public/data/${f}`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let last = 0;
async function info(body, tries = 5) {
  for (let i = 0; i < tries; i++) {
    const wait = last + MIN_GAP - Date.now();
    last = Math.max(Date.now(), last + MIN_GAP);
    if (wait > 0) await sleep(wait);
    try {
      const r = await fetch(API, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
      if (r.status === 429) { await sleep(5000 * (i + 1)); continue; }
      if (r.ok) return await r.json();
    } catch {}
    await sleep(1500);
  }
  return null;
}

// 1. Danh sách ví. Mỗi ví thuộc cố định một trong 4 phần (theo 4 ký tự cuối của địa chỉ).
// Lượt thường quét: ví đang có vị thế (từ lượt trước) + phần đến lượt. Lượt --full hoặc chưa có danh sách: quét hết.
let active = null;
try { active = JSON.parse(await readFile(OUT('liq-wallets.json'), 'utf8')); } catch {}
const FULL = process.argv.includes('--full') || !active?.wallets?.length;
const lb = await (await fetch('https://stats-data.hyperliquid.xyz/Mainnet/leaderboard')).json();
const all = lb.leaderboardRows.filter((x) => Number(x.accountValue) > MIN_ACCOUNT).map((x) => x.ethAddress);
if (all.length < 1000) { console.error('Leaderboard trả về quá ít ví, dừng.'); process.exit(1); }
const leaderCount = all.length;
const partOf = (a) => parseInt(a.slice(-4), 16) % PARTS;
const part = FULL ? null : ((active.part ?? -1) + 1) % PARTS;
const known = FULL ? [] : active.wallets;
const addrs = FULL ? all : [...new Set([...known, ...all.filter((a) => partOf(a) === part)])];
console.log(FULL ? 'full' : `part ${part + 1}/${PARTS}`, 'leaderboard', leaderCount, 'holders', known.length, 'scan', addrs.length);

// 2. Giá mark
const [meta, ctx] = await info({ type: 'metaAndAssetCtxs' });
const mark = {}, oiTotal = {};
meta.universe.forEach((u, i) => { if (COINS[u.name]) { mark[u.name] = Number(ctx[i].markPx); oiTotal[u.name] = Number(ctx[i].openInterest); } });

// 3. Vị thế từng ví
const pos = { BTC: [], ETH: [] };
const holders = new Set(), knownSet = new Set(known);
const seen = {};  // ví đã đọc được lượt này: [accountValue, szi BTC, szi ETH] cho trang cá voi gom hàng
let done = 0, failed = 0;
const queue = [...addrs];
await Promise.all(Array.from({ length: CONC }, async () => {
  while (queue.length) {
    const user = queue.shift();
    const d = await info({ type: 'clearinghouseState', user });
    if (!d) { failed++; if (knownSet.has(user)) holders.add(user); continue; }
    const w = [Number(d.marginSummary?.accountValue || 0), 0, 0];
    for (const { position: p } of d.assetPositions || []) {
      if (p.coin === 'BTC') w[1] = Number(p.szi); else if (p.coin === 'ETH') w[2] = Number(p.szi);
    }
    seen[user] = w;
    for (const { position: p } of d.assetPositions || []) {
      if (!COINS[p.coin]) continue;
      holders.add(user);
      pos[p.coin].push({ szi: Number(p.szi), liq: p.liquidationPx ? Number(p.liquidationPx) : null, margin: Number(p.marginUsed) });
    }
    if (++done % 500 === 0) console.log('scanned', done);
  }
}));
console.log('scanned', done, 'failed', failed);

// 4. Gom theo mức giá
const at = new Date().toISOString();
const snap = { at, addresses: leaderCount, scanned: leaderCount, minAccount: MIN_ACCOUNT, coins: {} };
const heatRow = { at, coins: {} };
for (const [c, cfg] of Object.entries(COINS)) {
  const m = mark[c], list = pos[c];
  const longs = list.filter((p) => p.szi > 0), shorts = list.filter((p) => p.szi < 0);
  const sum = (a) => a.reduce((s, p) => s + Math.abs(p.szi), 0);
  const group = (list) => {
    const g = new Map();
    for (const p of list) {
      if (p.liq == null || !(p.liq > 0)) continue;
      const k = Math.round(p.liq / cfg.bucket) * cfg.bucket;
      const e = g.get(k) || { px: k, size: 0, margin: 0, n: 0 };
      e.size += Math.abs(p.szi); e.margin += p.margin; e.n++;
      g.set(k, e);
    }
    return [...g.values()].map((e) => ({ px: e.px, size: +e.size.toFixed(2), margin: Math.round(e.margin), n: e.n }));
  };
  // Long thanh lý dưới giá, Short thanh lý trên giá (bỏ vị thế đã vượt mức, dữ liệu trễ)
  const L = group(longs).filter((e) => e.px < m).sort((a, b) => b.px - a.px);
  const S = group(shorts).filter((e) => e.px > m).sort((a, b) => a.px - b.px);
  snap.coins[c] = {
    mark: m, bucket: cfg.bucket, oiTotal: Math.round(oiTotal[c]),
    longSize: +sum(longs).toFixed(2), shortSize: +sum(shorts).toFixed(2),
    longCount: longs.length, shortCount: shorts.length,
    noLiq: list.filter((p) => p.liq == null).length,
    longs: L, shorts: S,
  };
  const lo = m * (1 - HEAT_RANGE), hi = m * (1 + HEAT_RANGE), cells = {};
  for (const e of [...L, ...S]) {
    if (e.px < lo || e.px > hi) continue;
    const k = Math.round(e.px / cfg.heat) * cfg.heat;
    cells[k] = +((cells[k] || 0) + e.size).toFixed(2);
  }
  heatRow.coins[c] = { mark: m, long: +sum(longs).toFixed(2), short: +sum(shorts).toFixed(2), cells };
  console.log(c, 'mark', m, 'long', snap.coins[c].longSize, 'short', snap.coins[c].shortSize, 'buckets', L.length, S.length);
}

if (done < addrs.length * 0.8) { console.error('Quét thiếu quá nhiều ví, không ghi đè dữ liệu.'); process.exit(1); }

await mkdir(`${WEB}/src/data`, { recursive: true });
await mkdir(`${WEB}/public/data`, { recursive: true });
await writeFile(OUT('liq.json'), JSON.stringify(snap) + '\n');
await writeFile(OUT('liq-wallets.json'), JSON.stringify({ at, leaderCount, part: FULL ? PARTS - 1 : part, wallets: [...holders] }) + '\n');

// Heatmap: mỗi lần quét một dòng, giữ 30 ngày; kèm nến 1h Hyperliquid cùng khoảng thời gian
let heat = { coins: {} };
try { heat = JSON.parse(await readFile(PUB('liq-heat.json'), 'utf8')); } catch {}
const cutoff = Date.now() - HISTORY_DAYS * 86400000;
for (const c of Object.keys(COINS)) {
  const h = heat.coins[c] || { bucket: COINS[c].heat, rows: [] };
  h.bucket = COINS[c].heat;
  h.rows = [...h.rows.filter((r) => r.t > cutoff), { t: Date.parse(at), mark: heatRow.coins[c].mark, cells: heatRow.coins[c].cells }];
  const cs = await info({ type: 'candleSnapshot', req: { coin: c, interval: '1h', startTime: cutoff, endTime: Date.now() } });
  if (cs?.length) h.candles = cs.map((k) => [k.t, +k.o, +k.h, +k.l, +k.c]);
  heat.coins[c] = h;
}
heat.at = at;
await writeFile(PUB('liq-heat.json'), JSON.stringify(heat));
console.log('saved; heat rows', heat.coins.ETH.rows.length, 'holders', holders.size);

// 6. Cá voi gom hàng: thay đổi vị thế ròng BTC/ETH theo nhóm cỡ tài khoản (xem scripts/whales.mjs)
try {
  const { updateWhales } = await import('./whales.mjs');
  await updateWhales({ seen, mark, at, pubFile: PUB('whales.json'), stateFile: resolve(process.env.STATE_DIR || 'state', 'whales-state.json') });
} catch (e) { console.error('whales lỗi (bản đồ thanh lý vẫn lưu):', e.message); }
