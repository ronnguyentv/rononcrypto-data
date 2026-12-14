// Đăng bài lên trang Facebook Rononcrypto qua Graph API (chạy trong GitHub Actions, không cần máy của Rôn).
// Hàng chờ nằm ở nhánh fb-media: queue/<thư mục>/post.json + file ảnh/video.
// post.json: { "type": "reel" | "photos" | "text", "caption": "...", "comment": "...", "publish_at": "2026-12-09T13:30:00Z",
//              "approved": true, "media": ["clip.mp4"] hoặc ["a.jpg","b.jpg"], "thumb": "thumb.jpg" (reel, tuỳ chọn) }
// Chỉ đăng thư mục có "approved": true (Claude đặt sau khi Rôn trả lời "đăng").
//   node scripts/post-fb.mjs publish queue/2026-12-09-fed   → tải lên và hẹn giờ (hoặc đăng ngay nếu giờ đã gần/qua)
//   node scripts/post-fb.mjs publish-day 2026-12-10          → đăng/hẹn giờ mọi bài đã duyệt trong queue/2026-12-10-*
//   node scripts/post-fb.mjs comments                        → bình luận link đầu cho các bài đã lên mà chưa có bình luận
import { readFile, writeFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';

const G = 'https://graph.facebook.com/v21.0';
let TOKEN = process.env.FB_PAGE_TOKEN;
const ROOT = process.env.QUEUE_ROOT || 'media';
if (!TOKEN) { console.error('Thiếu secret FB_PAGE_TOKEN'); process.exit(process.argv[2] === 'comments' ? 0 : 1); }

async function api(path, params = {}, method = 'POST') {
  const body = new FormData();
  for (const [k, v] of Object.entries(params)) body.append(k, v);
  body.append('access_token', TOKEN);
  const r = await fetch(`${G}/${path}`, method === 'GET' ? undefined : { method, body });
  const j = await r.json();
  if (j.error) throw new Error(`${path}: ${j.error.message} (code ${j.error.code})`);
  return j;
}
const get = async (path) => { const r = await fetch(`${G}/${path}${path.includes('?') ? '&' : '?'}access_token=${TOKEN}`); const j = await r.json(); if (j.error) throw new Error(`${path}: ${j.error.message}`); return j; };
const file = async (dir, name, type) => new Blob([await readFile(join(dir, name))], { type });

const [mode, rel] = process.argv.slice(2);
// Mã của người dùng hệ thống là mã người dùng: đổi sang mã của trang Rononcrypto qua me/accounts.
const PAGE_ID = process.env.FB_PAGE_ID || '614931561701762';
let page;
try {
  const acc = await get('me/accounts?fields=id,name,access_token&limit=100');
  page = acc.data.find((x) => x.id === PAGE_ID) || acc.data.find((x) => /rononcrypto/i.test(x.name));
} catch (e) { console.warn('me/accounts:', e.message); }
if (page?.access_token) TOKEN = page.access_token;
else page = await get('me?fields=id,name');  // mã đã là mã trang
console.log('Trang:', page.name, page.id);

async function publishDir(dir) {
  const p = JSON.parse(await readFile(join(dir, 'post.json'), 'utf8'));
  if (!p.approved) { console.log('Bài chưa được duyệt, bỏ qua:', dir); return; }
  if (p.result?.id) { console.log('Bài đã đăng trước đó:', p.result.id); return; }
  const at = Math.floor(Date.parse(p.publish_at) / 1000);
  const now = Math.floor(Date.now() / 1000);
  const schedule = at - now > 15 * 60;  // Facebook yêu cầu hẹn giờ cách ít nhất 10 phút
  let result;
  if (p.type === 'photos') {
    const ids = [];
    for (const m of p.media) {
      const ph = await api(`${page.id}/photos`, { source: await file(dir, m, 'image/jpeg'), published: 'false', temporary: schedule ? 'true' : 'false' });
      ids.push(ph.id);
    }
    const params = { message: p.caption };
    ids.forEach((id, i) => { params[`attached_media[${i}]`] = JSON.stringify({ media_fbid: id }); });
    if (schedule) { params.published = 'false'; params.scheduled_publish_time = String(at); }
    const post = await api(`${page.id}/feed`, params);
    result = { id: post.id, kind: 'post' };
  } else if (p.type === 'reel') {
    const buf = await readFile(join(dir, p.media[0]));
    const start = await api(`${page.id}/video_reels`, { upload_phase: 'start' });
    const up = await fetch(start.upload_url, { method: 'POST', headers: { Authorization: `OAuth ${TOKEN}`, offset: '0', file_size: String(buf.length) }, body: buf });
    const uj = await up.json();
    if (!uj.success) throw new Error('Tải video lỗi: ' + JSON.stringify(uj));
    const fin = { upload_phase: 'finish', video_id: start.video_id, description: p.caption, video_state: schedule ? 'SCHEDULED' : 'PUBLISHED' };
    if (schedule) fin.scheduled_publish_time = String(at);
    await api(`${page.id}/video_reels`, fin);
    if (p.thumb) {
      try { await api(`${start.video_id}/thumbnails`, { source: await file(dir, p.thumb, 'image/jpeg'), is_preferred: 'true' }); }
      catch (e) { console.warn('Không đặt được ảnh bìa:', e.message); }
    }
    result = { id: start.video_id, kind: 'video' };
  } else if (p.type === 'text') {
    const params = { message: p.caption };
    if (schedule) { params.published = 'false'; params.scheduled_publish_time = String(at); }
    const post = await api(`${page.id}/feed`, params);
    result = { id: post.id, kind: 'post' };
  } else throw new Error('type không hợp lệ: ' + p.type);
  p.result = { ...result, scheduled: schedule, publish_at: schedule ? p.publish_at : new Date().toISOString(), at: new Date().toISOString() };
  await writeFile(join(dir, 'post.json'), JSON.stringify(p, null, 2) + '\n');
  console.log(schedule ? 'Đã hẹn giờ' : 'Đã đăng', dir, p.result);
}

if (mode === 'inspect') {
  // Kiểm trạng thái và số liệu các bài bot đã đăng (đọc id trong hàng chờ)
  const ids = (rel || '').split(',').filter(Boolean);
  for (const id of ids) {
    const out = { id };
    for (const f of ['status,published,permalink_url,length,created_time,scheduled_publish_time,is_crossposting_eligible', 'video_insights', 'insights.metric(post_impressions,post_impressions_unique,post_impressions_organic)', 'is_published,permalink_url,created_time,status_type']) {
      try { out[f.split(/[,.(]/)[0]] = await get(`${id}?fields=${f}`); } catch (e) { out[f.split(/[,.(]/)[0]] = 'ERR ' + e.message.slice(0, 160); }
    }
    console.log(JSON.stringify(out));
  }
}
if (mode === 'publish') await publishDir(join(ROOT, rel));
if (mode === 'publish-day') {
  const q = join(ROOT, 'queue');
  for (const d of (await readdir(q)).filter((x) => x.startsWith(rel)).sort()) {
    try { await publishDir(join(q, d)); } catch (e) { console.error('Lỗi', d, e.message); process.exitCode = 1; }
  }
}

if (mode === 'comments') {
  const q = join(ROOT, 'queue');
  let dirs = [];
  try { dirs = await readdir(q); } catch {}
  for (const d of dirs.sort()) {
    const f = join(q, d, 'post.json');
    let p; try { p = JSON.parse(await readFile(f, 'utf8')); } catch { continue; }
    if (!p.result?.id || p.result.comment_id || !p.comment) continue;
    if (Date.parse(p.result.publish_at) > Date.now() - 2 * 60 * 1000) continue;  // chưa tới giờ lên bài
    try {
      const c = await api(`${p.result.id}/comments`, { message: p.comment });
      p.result.comment_id = c.id;
      await writeFile(f, JSON.stringify(p, null, 2) + '\n');
      console.log('Đã bình luận', d, c.id);
    } catch (e) { console.warn('Chưa bình luận được', d, e.message); }
  }
}
