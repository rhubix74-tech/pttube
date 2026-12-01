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
const WEB = { clientName: 'WEB', clientVersion: '2.20261002.01.00', hl: 'en', gl: 'US', platform: 'DESKTOP', osName: 'Windows', osVersion: '10.0' };
const IT = 'https://www.youtube.com/youtubei/v1';

async function innertube(endpoint, body, client, ua) {
  const userAgent = ua || 'Mozilla/5.0';
  const clientContext = client.clientName === 'WEB' ? { ...client, userAgent } : client;
  const headers = {
    'content-type': 'application/json',
    'user-agent': userAgent,
    'accept-language': 'en-US,en'
  };
  if (client.clientName === 'WEB') {
    headers['x-youtube-client-name'] = '1';
    headers['x-youtube-client-version'] = client.clientVersion;
    headers.origin = 'https://www.youtube.com';
    headers.referer = 'https://www.youtube.com/';
  }
  const r = await fetch(`${IT}/${endpoint}?prettyPrint=false`, {
    method: 'POST',
    headers,
    body: JSON.stringify({ context: client.clientName === 'TVHTML5_SIMPLY_EMBEDDED_PLAYER' ? { client, thirdParty: { embedUrl: 'https://www.youtube.com/' } } : { client: clientContext }, ...body }),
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
  [{ clientName: 'ANDROID_VR', clientVersion: '1.60.19', deviceMake: 'Oculus', deviceModel: 'Quest 3', androidSdkVersion: 32, osName: 'Android', osVersion: '12L', hl: 'en', gl: 'US' },
   'com.google.android.apps.youtube.vr.oculus/1.60.19 (Linux; U; Android 12L; eureka-user Build/SQ3A.220605.009.A1) gzip'],
  [ANDROID, ANDROID_UA],
  [{ clientName: 'IOS', clientVersion: '20.10.4', deviceMake: 'Apple', deviceModel: 'iPhone16,2', osName: 'iPhone', osVersion: '18.3.2.22D82', hl: 'en', gl: 'US' },
   'com.google.ios.youtube/20.10.4 (iPhone16,2; U; CPU iOS 18_3_2 like Mac OS X;)'],
  [{ clientName: 'TVHTML5_SIMPLY_EMBEDDED_PLAYER', clientVersion: '2.0', hl: 'en', gl: 'US' },
   'Mozilla/5.0 (ChromiumStylePlatform) Cobalt/Version'],
];

async function streams(id, poToken = '', webUA = '') {
  if (!/^[\w-]{11}$/.test(id || '')) throw new Error('bad id');
  const errs = [];

  // Preferred route: real browser BotGuard attestation -> video-bound Web PO token -> WEB player.
  if (poToken) {
    try {
      const ua = (typeof webUA === 'string' && webUA.length >= 20 && webUA.length <= 512 &&
        /^Mozilla\/5\.0 /.test(webUA)) ? webUA : 'Mozilla/5.0';
      const d = await innertube('player', {
        videoId: id,
        contentCheckOk: true,
        racyCheckOk: true,
        serviceIntegrityDimensions: { poToken }
      }, WEB, ua);
      const ps = d.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw new Error(ps.reason || ps.status);
      const sd = d.streamingData || {};
      const vd = d.videoDetails || {};
      const addPot = (raw) => {
        try {
          const u = new URL(raw);
          u.searchParams.set('pot', poToken);
          return u.toString();
        } catch { return raw; }
      };
      const muxed = (sd.formats || []).filter(f => f.url && (f.mimeType || '').startsWith('video/'))
        .map(f => ({ url: addPot(f.url), h: f.height || 0, mimeType: f.mimeType || '', hasVideo: true }));
      const adaptive = sd.adaptiveFormats || [];
      const adaptiveVideo = adaptive.filter(f => f.url && (f.mimeType || '').startsWith('video/'))
        .map(f => ({ url: addPot(f.url), h: f.height || 0, mimeType: f.mimeType || '', hasVideo: true }));
      const video = muxed.length ? muxed : adaptiveVideo;
      const aud = adaptive.filter(f => f.url && (f.mimeType || '').startsWith('audio/'))
        .sort((x, y) => (y.mimeType.includes('mp4') - x.mimeType.includes('mp4')) || (y.bitrate || 0) - (x.bitrate || 0));
      if (!video.length && !aud.length) throw new Error('WEB PO-token client returned no direct formats');
      return {
        title: vd.title, author: vd.author, dur: +vd.lengthSeconds || 0,
        video, audio: aud[0] ? addPot(aud[0].url) : '',
        userAgent: ua, extractionClient: 'WEB_PO'
      };
    } catch (e) {
      errs.push('WEB_PO: ' + ((e && e.message) || e));
    }
  }

  // Legacy clients remain as a diagnostic fallback, not the primary extraction route.
  for (const [client, ua] of CLIENTS) {
    try {
      const d = await innertube('player', { videoId: id, contentCheckOk: true, racyCheckOk: true }, client, ua);
      const ps = d.playabilityStatus || {};
      if (ps.status && ps.status !== 'OK') throw new Error(ps.reason || ps.status);
      const sd = d.streamingData || {};
      const vd = d.videoDetails || {};
      const muxed = (sd.formats || []).filter((f) => f.url && (f.mimeType || '').startsWith('video/'))
        .map((f) => ({ url: f.url, h: f.height || 0, mimeType: f.mimeType || '', hasVideo: true }));
      const aud = (sd.adaptiveFormats || []).filter((f) => f.url && (f.mimeType || '').startsWith('audio'))
        .sort((x, y) => (y.mimeType.includes('mp4') - x.mimeType.includes('mp4')) || y.bitrate - x.bitrate);
      if (!muxed.length && !aud.length) throw new Error('no direct streams');
      return {
        title: vd.title, author: vd.author, dur: +vd.lengthSeconds || 0,
        video: muxed, audio: aud[0] && aud[0].url,
        userAgent: ua
      };
    } catch (e) { errs.push(client.clientName + ': ' + ((e && e.message) || e)); }
  }
  throw new Error(errs.join(' | '));
}


// Browser-side BotGuard bridge. The browser executes the attestation VM;
// this Worker relays only narrowly allow-listed challenge/GenerateIT calls.
const BG_ALLOWED = (raw) => {
  try {
    const u = new URL(raw);
    if (u.hostname === 'jnn-pa.googleapis.com') {
      return u.pathname === '/$rpc/google.internal.waa.v1.Waa/Create' ||
             u.pathname === '/$rpc/google.internal.waa.v1.Waa/GenerateIT';
    }
    if (u.hostname === 'www.youtube.com') {
      return u.pathname.startsWith('/youtubei/v1/att/') ||
             u.pathname.startsWith('/s/player/');
    }
    return false;
  } catch { return false; }
};

async function bgProxy(req) {
  let p;
  try { p = await req.json(); } catch { return json(400, { error: 'invalid proxy request' }); }
  if (!p || typeof p.url !== 'string' || !BG_ALLOWED(p.url)) {
    return json(400, { error: 'BotGuard proxy destination is not allowed' });
  }
  const method = p.method === 'GET' ? 'GET' : 'POST';
  const headers = new Headers();
  if (p.headers && typeof p.headers === 'object') {
    for (const [k, v] of Object.entries(p.headers)) {
      if (/^(content-type|accept|x-goog-api-key|x-user-agent|user-agent)$/i.test(k) &&
          typeof v === 'string' && v.length < 1000) headers.set(k, v);
    }
  }
  const target = new URL(p.url);
  if (target.hostname === 'jnn-pa.googleapis.com') {
    if (!headers.has('origin')) headers.set('origin', 'https://www.youtube.com');
    if (!headers.has('referer')) headers.set('referer', 'https://www.youtube.com/');
  }
  const init = { method, headers, redirect: 'follow' };
  if (method !== 'GET' && typeof p.body === 'string') init.body = p.body;
  try {
    const upstream = await fetch(p.url, init);
    const body = await upstream.text();
    return json(200, {
      status: upstream.status,
      headers: { 'content-type': upstream.headers.get('content-type') || 'text/plain; charset=utf-8' },
      body
    });
  } catch (e) {
    return json(502, { error: 'BotGuard upstream request failed: ' + String(e && e.message || e) });
  }
}

const allowedHost = (u) => { try { const h = new URL(u).hostname; return h.endsWith('.googlevideo.com'); } catch { return false; } };
const safeName = (s) => (s || 'video').replace(/[\\/:*?"<>|]+/g, '').slice(0, 120).trim() || 'video';

async function media(req, url, userAgent = ANDROID_UA, extra = {}) {
  // Only User-Agents from the extraction client allow-list may reach Google Video.
  const knownClientUA = CLIENTS.some(([, knownUA]) => knownUA === userAgent);
  const browserWebUA = typeof userAgent === 'string' && userAgent.length >= 20 &&
    userAgent.length <= 512 && /^Mozilla\/5\.0 /.test(userAgent);
  if (!knownClientUA && !browserWebUA) {
    return json(400, { error: 'unknown extraction client' });
  }
  const h = { 'user-agent': userAgent };
  const range = req.headers.get('range');
  const ifRange = req.headers.get('if-range');
  if (range) h.range = range;
  if (ifRange) h['if-range'] = ifRange;

  const up = await fetch(url, { method: req.method === 'HEAD' ? 'HEAD' : 'GET', headers: h });
  const out = new Headers(extra);
  for (const k of [
    'content-type', 'content-length', 'content-range', 'accept-ranges',
    'etag', 'last-modified', 'cache-control'
  ]) {
    if (up.headers.get(k)) out.set(k, up.headers.get(k));
  }
  out.set('x-pt-upstream-status', String(up.status));
  out.set('x-pt-upstream-content-type', up.headers.get('content-type') || 'unknown');
  const body = req.method === 'HEAD' || up.status === 204 || up.status === 304 ? null : up.body;
  return new Response(body, { status: up.status, headers: out });
}

const json = (code, obj) => new Response(JSON.stringify(obj), { status: code, headers: { 'content-type': 'application/json', 'cache-control': 'no-store' } });

const CORS = {
  'access-control-allow-origin': '*',
  'access-control-allow-methods': 'GET,HEAD,POST,OPTIONS',
  'access-control-allow-headers': 'content-type,range,if-range',
  'access-control-expose-headers': 'content-length,content-range,accept-ranges,etag,last-modified,x-pt-upstream-status,x-pt-upstream-content-type'
};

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
      if (u.pathname === '/api/ping') return json(200, { ok: true });
      if (u.pathname === '/api/bg-proxy') return await bgProxy(req);
      if (u.pathname === '/api/search') return json(200, await search(u.searchParams.get('q') || ''));
      if (u.pathname === '/api/streams') {
        let streamArgs = {
          id: u.searchParams.get('id'),
          pot: u.searchParams.get('pot') || '',
          ua: u.searchParams.get('ua') || ''
        };
        if (req.method === 'POST') {
          try { streamArgs = { ...streamArgs, ...(await req.json()) }; }
          catch { return json(400, { error: 'invalid stream request body' }); }
        }
        const s = await streams(streamArgs.id, streamArgs.pot || '', streamArgs.ua || '');
        const k = env.TOKEN ? '&k=' + encodeURIComponent(env.TOKEN) : '';
        const ua = s.userAgent;
        const knownUA = CLIENTS.some(([, known]) => known === ua);
        const browserUA = typeof ua === 'string' && ua.length >= 20 && ua.length <= 512 && /^Mozilla\/5\.0 /.test(ua);
        if (!knownUA && !browserUA) throw new Error('unknown extraction client');
        const wrap = (x) => '/api/proxy?u=' + encodeURIComponent(x) +
          '&ua=' + encodeURIComponent(ua) + k;
        s.video = s.video.map((v) => ({ ...v, url: wrap(v.url) }));
        if (s.audio) s.audio = wrap(s.audio);
        return json(200, s);
      }
      if (u.pathname === '/api/proxy') {
        const t = u.searchParams.get('u');
        if (!allowedHost(t)) return json(400, { error: 'host not allowed' });
        const ua = u.searchParams.get('ua') || ANDROID_UA;
        const knownUA = CLIENTS.some(([, known]) => known === ua);
        const browserUA = typeof ua === 'string' && ua.length >= 20 && ua.length <= 512 && /^Mozilla\/5\.0 /.test(ua);
        if (!knownUA && !browserUA) return json(400, { error: 'unknown extraction client' });
        return await media(req, t, ua);
      }
      if (u.pathname === '/api/download') {
        const type = u.searchParams.get('type') === 'mp3' ? 'mp3' : 'mp4';
        const s = await streams(u.searchParams.get('id'), u.searchParams.get('pot') || '', u.searchParams.get('ua') || '');
        const name = encodeURIComponent(safeName(s.title));
        if (type === 'mp4') {
          const best = [...s.video].sort((a, b) => b.h - a.h)[0];
          if (!best) throw new Error('No video stream available');
          return await media(req, best.url, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.mp4` });
        }
        if (!s.audio) throw new Error('No audio stream available');
        return await media(req, s.audio, s.userAgent, { 'content-disposition': `attachment; filename*=UTF-8''${name}.m4a` });
      }
      return json(404, { error: 'not found' });
    } catch (e) {
      return json(502, { error: String((e && e.message) || e) });
    }
  },
};
async function handle(req, env) { return handleObj.fetch(req, env); }
