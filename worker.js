// PTTube built-in fetcher as a Cloudflare Worker (no dependencies).
// Static page is served from ./public (see wrangler.jsonc); this handles /api/*.
//   /api/ping
//   /api/search?q=...                 -> [{id,title,author,dur,thumb}]
//   /api/streams?id=...               -> {title,author,dur,video:[{url,h}],audio}
//   /api/proxy?u=...                  -> streams a media URL (Range supported)
//   /api/download?id=...&type=mp3|mp4 -> file download (audio is saved as .m4a; Workers can't run ffmpeg)
// Set a private access token:  npx wrangler secret put TOKEN
// The page sends it as ?k=<token>. If TOKEN is unset, the API is open to anyone with the URL.

const ANDROID = { clientName: 'ANDROID', clientVersion: '20.10.38', androidSdkVersion: 30, hl: 'en', gl: 'US' };
const ANDROID_UA = 'com.google.android.youtube/20.10.38 (Linux; U; Android 11) gzip';
const WEB = { clientName: 'WEB', clientVersion: '2.20250310.01.00', hl: 'en', gl: 'US' };
const IT = 'https://www.youtube.com/youtubei/v1';
const VERSION = '2026-12-01a'; // shown by /api/ping so you can confirm which worker.js is deployed

async function innertube(endpoint, body, client, ua) {
  const r = await fetch(`${IT}/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'user-agent': ua || 'Mozilla/5.0', 'accept-language': 'en-US,en' },
    body: JSON.stringify({ context: client.clientName === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER' ? { client, thirdParty: { embedUrl: 'https://www.youtube.com/' } } : { client }, ...body }),
  });
  if (!r.ok) throw new Error('YouTube answered ' + r.status);
  return r.json();
}

const text = (o) => (o && (o.simpleText || (o.runs || []).map((x) => x.text).join(''))) || '';
const secs = (s) => (s || '').split(':').reverse().reduce((a, v, i) => a + (+v || 0) * 60 ** i, 0);

async function search(q) {
  const d = await innertube('search', { query: q, params: 'EgIQAQ%3D%3D' }, WEB);
  const out = [];
  const walk = (n) => {
    if (!n || typeof n !== 'object') return;
    if (n.videoRenderer && n.videoRenderer.videoId) {
      const v = n.videoRenderer;
      out.push({
        id: v.videoId, title: text(v.title), author: text(v.ownerText || v.longBylineText),
        dur: secs(text(v.lengthText)), thumb: `https://i.ytimg.com/vi/${v.videoId}/mqdefault.jpg`,
      });
      return;
    }
    for (const k in n) walk(n[k]);
  };
  walk(d);
  return out;
}

const CLIENTS = [
  [{ clientName: 'ANDROID_VR', clientVersion: '1.65.10', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en', gl: 'US' },
   'com.google.android.apps.youtube.vr.oculus/1.65.10 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'],
  [{ clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en', gl: 'US' },
   'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'],
  [ANDROID, ANDROID_UA],
  [{ clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'US' },
   'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'],
  [{ clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', hl: 'en', gl: 'US' },
   null],
];

async function streams(id) {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  const errs = [];
  for (const [client, ua] of CLIENTS) {
    try {
      const d = await innertube('player', { videoId: id, contentCheckOk: true, racyCheckOk: true }, client, ua);
      const ps = d.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw new Error(ps.reason || ps.status);
      const sd = d.streamingData || {};
      const vd = d.videoDetails || {};
      const muxed = (sd.formats || []).filter((f) => f.url).map((f) => ({ url: f.url, h: f.height || 0 }));
      const aud = (sd.adaptiveFormats || []).filter((f) => f.url && (f.mimeType || '').startsWith('audio'))
        .sort((x, y) => (y.mimeType.includes('mp4') - x.mimeType.includes('mp4')) || y.bitrate - x.bitrate);
      if (!muxed.length && !aud.length) throw new Error('no direct streams');
      return { title: vd.title, author: vd.author, dur: +vd.lengthSeconds || 0, video: muxed, audio: aud[0] && aud[0].url };
    } catch (e) { errs.push(client.clientName + ' ' + client.clientVersion + ': ' + ((e && e.message) || e)); }
  }
  throw new Error(errs.join(' | '));
}

const allowedHost = (u) => { try { const h = new URL(u).hostname; return h.endsWith('.googlevideo.com'); } catch { return false; } };
const safeName = (s) => (s || 'video').replace(/[\\/:*?"<>|]+/g, '').slice(0, 120).trim() || 'video';

async function media(req, url, extra = {}) {
  // googlevideo URLs carry the issuing client in their c= parameter; send that client's user agent
  const c = new URL(url).searchParams.get('c');
  const hit = CLIENTS.find(([cl]) => cl.clientName === c);
  const h = { 'user-agent': (hit && hit[1]) || ANDROID_UA };
  const range = req.headers.get('range');
  if (range) h.range = range;
  const up = await fetch(url, { headers: h });
  const out = new Headers(extra);
  for (const k of ['content-type', 'content-length', 'content-range', 'accept-ranges']) if (up.headers.get(k)) out.set(k, up.headers.get(k));
  return new Response(up.body, { status: up.status, headers: out });
}

const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const CORS = { 'access-control-allow-origin': '*', 'access-control-allow-headers': 'range', 'access-control-expose-headers': 'content-length,content-range,accept-ranges' };

export default {
  async fetch(req, env) {
    if (req.method === 'OPTIONS') return new Response(null, { status: 204, headers: CORS });
    const r = await handle(req, env);
    if (new URL(req.url).pathname.startsWith('/api/')) { const h = new Headers(r.headers); for (const k in CORS) h.set(k, CORS[k]); return new Response(r.body, { status: r.status, headers: h }); }
    return r;
  },
};

const handleObj = {
  async fetch(req, env) {
    const u = new URL(req.url);
    if (!u.pathname.startsWith('/api/')) return env.ASSETS ? env.ASSETS.fetch(req) : new Response('Not found', { status: 404 });
    if (env.TOKEN && u.searchParams.get('k') !== env.TOKEN) return json(401, { error: 'bad or missing access token' });
    try {
      if (u.pathname === '/api/ping') return json(200, { ok: true, v: VERSION });
      if (u.pathname === '/api/search') return json(200, await search(u.searchParams.get('q') || ''));
      if (u.pathname === '/api/streams') {
        const s = await streams(u.searchParams.get('id'));
        const k = env.TOKEN ? '&k=' + encodeURIComponent(env.TOKEN) : '';
        const wrap = (x) => '/api/proxy?u=' + encodeURIComponent(x) + k;
        s.video = s.video.map((v) => ({ ...v, url: wrap(v.url) }));
        if (s.audio) s.audio = wrap(s.audio);
        return json(200, s);
      }
      if (u.pathname === '/api/proxy') {
        const t = u.searchParams.get('u');
        if (!allowedHost(t)) return json(400, { error: 'host not allowed' });
        return await media(req, t);
      }
      if (u.pathname === '/api/download') {
        const type = u.searchParams.get('type') === 'mp3' ? 'mp3' : 'mp4';
        const s = await streams(u.searchParams.get('id'));
        const name = encodeURIComponent(safeName(s.title));
        if (type === 'mp4') {
          const best = [...s.video].sort((a, b) => b.h - a.h)[0];
          if (!best) throw new Error('No video stream available');
          return await media(req, best.url, { 'content-disposition': `attachment; filename*=UTF-8''${name}.mp4` });
        }
        if (!s.audio) throw new Error('No audio stream available');
        return await media(req, s.audio, { 'content-disposition': `attachment; filename*=UTF-8''${name}.m4a` });
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      return json(502, { error: String((e && e.message) || e) });
    }
  },
};
async function handle(req, env) { return handleObj.fetch(req, env); }
