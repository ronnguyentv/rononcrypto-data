// Trang "Cá voi gom hàng" của rononcrypto.com: các nhóm ví Hyperliquid (chia theo cỡ tài khoản) đang tăng hay giảm
// vị thế ròng BTC/ETH. Vị thế ròng = Long − Short (số coin). "Gom" = vị thế ròng tăng, "xả" = vị thế ròng giảm.
// Trạng thái từng ví lưu ở nhánh state của kho này (state/whales-state.json):
//   cur:   { ví: [accountValue USD, szi BTC, szi ETH, giờ đọc gần nhất] }  — ví không đọc được lượt này giữ số cũ
//   snaps: [{ t, pos: { ví: [szi BTC, szi ETH] } }]                         — mỗi giờ một bản, giữ 26 giờ + mỗi ngày 00:00 UTC giữ 8 ngày
// Điểm của một nhóm trong khung W: tổng (vị thế ròng bây giờ − vị thế ròng W trước) × giá mark,
// chia cho tổng khối lượng (|Long| + |Short|, trung bình hai thời điểm) của nhóm. Kẹp trong [−1, 1].
// Nhóm xếp theo cỡ tài khoản HIỆN TẠI của từng ví, nên một ví đổi nhóm không làm lệch số của nhóm cũ.
import { readFile, writeFile, mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';

export const COHORTS = [
  { key: 'giant', min: 10_000_000 },
  { key: 'whale', min: 5_000_000 },
  { key: 'shark', min: 1_000_000 },
  { key: 'fish', min: 500_000 },
  { key: 'crab', min: 250_000 },
  { key: 'shrimp', min: 100_000 },
];
const cohortOf = (av) => COHORTS.findIndex((c) => av >= c.min);
const H = 3600_000;
const WINDOWS = { h24: 24 * H, d7: 7 * 24 * H };
const TOL = { h24: 3 * H, d7: 18 * H };
const SERIES_DAYS = 30;

export async function updateWhales({ seen, mark, at, pubFile, stateFile }) {
  const t = Date.parse(at);
  let st = { cur: {}, snaps: [] };
  try { st = JSON.parse(await readFile(stateFile, 'utf8')); } catch {}

  // 1. Cập nhật vị thế từng ví
  for (const [a, [av, b, e]] of Object.entries(seen)) {
    if (b || e || st.cur[a]) st.cur[a] = [Math.round(av), b, e, t];
  }
  // bỏ ví không còn vị thế quá 8 ngày (không còn trong bản chụp nào)
  const keepSince = t - 8 * 24 * H;
  for (const [a, v] of Object.entries(st.cur)) if (!v[1] && !v[2] && v[3] < keepSince) delete st.cur[a];

  // 2. Lưu bản chụp giờ này
  const pos = {};
  for (const [a, v] of Object.entries(st.cur)) if (v[1] || v[2]) pos[a] = [v[1], v[2]];
  st.snaps.push({ t, pos });
  st.snaps = st.snaps.filter((s) => t - s.t <= 26 * H || (new Date(s.t).getUTCHours() === 0 && t - s.t <= 8 * 24 * H + 2 * H));
  // trong cùng một giờ 00 UTC chỉ giữ một bản
  const seenDay = new Set();
  st.snaps = st.snaps.filter((s) => { if (t - s.t <= 26 * H) return true; const k = Math.floor(s.t / H); if (seenDay.has(k)) return false; seenDay.add(k); return true; });

  // 3. Tính điểm theo nhóm
  const out = { at, minAccount: COHORTS.at(-1).min, cohorts: COHORTS, coins: {} };
  let pub = { coins: {} };
  try { pub = JSON.parse(await readFile(pubFile, 'utf8')); } catch {}
  ['BTC', 'ETH'].forEach((coin, ci) => {
    const m = mark[coin];
    const now = COHORTS.map(() => ({ long: 0, short: 0, n: 0 }));
    for (const v of Object.values(st.cur)) {
      const k = cohortOf(v[0]), s = v[1 + ci];
      if (k < 0 || !s) continue;
      if (s > 0) now[k].long += s * m; else now[k].short += -s * m;
      now[k].n++;
    }
    const win = {};
    for (const [w, ms] of Object.entries(WINDOWS)) {
      const target = t - ms;
      const old = st.snaps.reduce((best, s) => (Math.abs(s.t - target) < Math.abs((best?.t ?? Infinity) - target) ? s : best), null);
      if (!old || Math.abs(old.t - target) > TOL[w]) { win[w] = null; continue; }
      const agg = COHORTS.map(() => ({ d: 0, g: 0, n: 0 }));
      const addrs = new Set([...Object.keys(st.cur), ...Object.keys(old.pos)]);
      for (const a of addrs) {
        const c = st.cur[a];
        const k = cohortOf(c ? c[0] : 0);
        if (k < 0) continue;
        const s1 = c ? c[1 + ci] : 0, s0 = old.pos[a]?.[ci] ?? 0;
        if (!s1 && !s0) continue;
        agg[k].d += (s1 - s0) * m;
        agg[k].g += (Math.abs(s1) + Math.abs(s0)) / 2 * m;
        if (s1 !== s0) agg[k].n++;
      }
      win[w] = { from: new Date(old.t).toISOString(), rows: agg.map((x) => ({ score: x.g ? Math.max(-1, Math.min(1, x.d / x.g)) : 0, dUsd: Math.round(x.d), gross: Math.round(x.g), changed: x.n })) };
    }
    const prev = pub.coins?.[coin]?.series || [];
    const series = [...prev.filter((r) => t - r.t <= SERIES_DAYS * 24 * H && r.t !== t), { t, mark: m, net: now.map((x) => Math.round(x.long - x.short)) }];
    out.coins[coin] = { mark: m, now: now.map((x) => ({ long: Math.round(x.long), short: Math.round(x.short), wallets: x.n })), windows: win, series };
  });

  await mkdir(dirname(stateFile), { recursive: true });
  await writeFile(stateFile, JSON.stringify(st));
  await writeFile(pubFile, JSON.stringify(out));
  console.log('whales: wallets', Object.keys(st.cur).length, 'snaps', st.snaps.length, 'h24', !!out.coins.BTC.windows.h24, 'd7', !!out.coins.BTC.windows.d7);
}
