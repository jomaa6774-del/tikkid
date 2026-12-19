import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { load, data, nextId, touch, UPLOAD_DIR } from './store.js';
import * as auth from './auth.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.join(__dirname, '..', 'public');
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const MAX_MEDIA_BYTES = Number(process.env.MAX_MEDIA_MB || 60) * 1024 * 1024;
const MAX_JSON_BYTES = 100 * 1024;

load();

const COLORS = ['#ff4fa3', '#ffd166', '#35e0d0', '#8b7bff', '#ff8a4c', '#4cc9f0', '#b5e85c', '#f76e9c'];

class HttpError extends Error {
  constructor(status, message) {
    super(message);
    this.status = status;
  }
}
const bad = (message, status = 400) => new HttpError(status, message);

/* ------------------------------------------------------------------ helpers */

function findUserByName(name) {
  const n = String(name || '').toLowerCase();
  return data().users.find((u) => u.username === n) || null;
}

function findVideo(id) {
  return data().videos.find((v) => v.id === id) || null;
}

function likeCount(videoId) {
  return data().likes.filter((l) => l.videoId === videoId).length;
}

function publicUser(u, viewer) {
  const d = data();
  const vids = d.videos.filter((v) => v.userId === u.id);
  return {
    id: u.id,
    username: u.username,
    displayName: u.displayName,
    color: u.color,
    bio: u.bio || '',
    createdAt: u.createdAt,
    stats: {
      videos: vids.length,
      followers: d.follows.filter((f) => f.followeeId === u.id).length,
      following: d.follows.filter((f) => f.followerId === u.id).length,
      likes: vids.reduce((n, v) => n + likeCount(v.id), 0),
    },
    isMe: !!viewer && viewer.id === u.id,
    isFollowing: !!viewer && d.follows.some((f) => f.followerId === viewer.id && f.followeeId === u.id),
  };
}

function videoView(v, viewer) {
  const d = data();
  const author = d.users.find((u) => u.id === v.userId) || null;
  const challenge = v.challengeId ? d.challenges.find((c) => c.id === v.challengeId) || null : null;
  const likes = d.likes.filter((l) => l.videoId === v.id);
  return {
    id: v.id,
    caption: v.caption || '',
    createdAt: v.createdAt,
    url: `/media/${v.file}`,
    mime: v.mime,
    author: author
      ? { id: author.id, username: author.username, displayName: author.displayName, color: author.color }
      : null,
    challenge: challenge ? { id: challenge.id, title: challenge.title, emoji: challenge.emoji } : null,
    likeCount: likes.length,
    liked: !!viewer && likes.some((l) => l.userId === viewer.id),
    commentCount: d.comments.filter((c) => c.videoId === v.id).length,
    mine: !!viewer && v.userId === viewer.id,
    following: !!viewer && d.follows.some((f) => f.followerId === viewer.id && f.followeeId === v.userId),
  };
}

function extForMime(mime) {
  if (mime.includes('mp4')) return 'mp4';
  if (mime.includes('webm')) return 'webm';
  if (mime.includes('quicktime')) return 'mov';
  if (mime.includes('matroska')) return 'webm';
  return 'mp4';
}

function mimeForFile(name) {
  const ext = path.extname(name).toLowerCase();
  switch (ext) {
    case '.mp4':
    case '.m4v':
      return 'video/mp4';
    case '.webm':
      return 'video/webm';
    case '.mov':
      return 'video/quicktime';
    case '.html':
      return 'text/html; charset=utf-8';
    case '.js':
    case '.mjs':
      return 'text/javascript; charset=utf-8';
    case '.css':
      return 'text/css; charset=utf-8';
    case '.json':
      return 'application/json; charset=utf-8';
    case '.svg':
      return 'image/svg+xml';
    case '.png':
      return 'image/png';
    case '.jpg':
    case '.jpeg':
      return 'image/jpeg';
    case '.ico':
      return 'image/x-icon';
    case '.webmanifest':
      return 'application/manifest+json';
    default:
      return 'application/octet-stream';
  }
}

function sendJson(res, status, payload) {
  const body = Buffer.from(JSON.stringify(payload));
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

async function readJsonBody(req, limit = MAX_JSON_BYTES) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw bad('Request body is too large', 413);
    chunks.push(chunk);
  }
  if (!size) return {};
  try {
    const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    throw bad('Invalid JSON body');
  }
}

async function streamToFile(req, dest, maxBytes) {
  const declared = Number(req.headers['content-length'] || 0);
  if (declared > maxBytes) {
    throw bad(`Video is too big — max ${Math.round(maxBytes / 1048576)} MB`, 413);
  }
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    let size = 0;
    let settled = false;
    const fail = (err) => {
      if (settled) return;
      settled = true;
      out.destroy();
      fs.rm(dest, { force: true }, () => {});
      reject(err);
    };
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        fail(bad(`Video is too big — max ${Math.round(maxBytes / 1048576)} MB`, 413));
        req.destroy();
      }
    });
    req.on('aborted', () => fail(bad('Upload was cancelled')));
    req.on('error', fail);
    out.on('error', fail);
    out.on('finish', () => {
      if (settled) return;
      settled = true;
      resolve(size);
    });
    req.pipe(out);
  });
}

/* ------------------------------------------------------------------- routes */

const routes = [];

function add(method, pattern, fn) {
  const keys = [];
  const rx = new RegExp(
    '^' +
      pattern.replace(/:[a-zA-Z]+/g, (token) => {
        keys.push(token.slice(1));
        return '([^/]+)';
      }) +
      '$'
  );
  routes.push({ method, rx, keys, fn });
}

function matchRoute(method, pathname) {
  for (const r of routes) {
    if (r.method !== method) continue;
    const m = r.rx.exec(pathname);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => {
      params[k] = decodeURIComponent(m[i + 1]);
    });
    return { fn: r.fn, params };
  }
  return null;
}

function requireUser(ctx) {
  if (!ctx.user) throw bad('Please sign in first', 401);
  return ctx.user;
}

/* -- accounts -- */

add('POST', '/api/auth/signup', (ctx) => {
  const username = String(ctx.body.username || '').trim().toLowerCase();
  const password = String(ctx.body.password || '');
  const displayName = String(ctx.body.displayName || '').trim().slice(0, 40);

  if (!/^[a-z0-9_]{3,20}$/.test(username)) {
    throw bad('Username needs 3–20 letters, numbers or _ (no spaces)');
  }
  if (findUserByName(username)) throw bad('That username is taken — try another one');
  if (password.length < 6) throw bad('Password needs at least 6 characters');
  if (password.length > 200) throw bad('Password is too long');

  const user = {
    id: nextId(),
    username,
    displayName: displayName || username,
    color: COLORS[data().users.length % COLORS.length],
    bio: '',
    passwordHash: auth.hashPassword(password),
    createdAt: Date.now(),
  };
  data().users.push(user);
  const token = auth.createSession(user.id);
  touch();
  ctx.cookie = auth.sessionCookie(token, ctx.req);
  return { user: publicUser(user, user) };
});

add('POST', '/api/auth/login', (ctx) => {
  const username = String(ctx.body.username || '').trim().toLowerCase();
  const password = String(ctx.body.password || '');
  const user = findUserByName(username);
  if (!user || !auth.verifyPassword(password, user.passwordHash)) {
    throw bad('Wrong username or password', 401);
  }
  const token = auth.createSession(user.id);
  ctx.cookie = auth.sessionCookie(token, ctx.req);
  return { user: publicUser(user, user) };
});

add('POST', '/api/auth/logout', (ctx) => {
  auth.destroySession(ctx.req);
  ctx.cookie = auth.clearSessionCookie(ctx.req);
  return { ok: true };
});

add('GET', '/api/me', (ctx) => {
  if (!ctx.user) return { user: null };
  return { user: publicUser(ctx.user, ctx.user) };
});

/* -- feed -- */

add('GET', '/api/feed', (ctx) => {
  const me = ctx.user;
  const tab = ctx.query.get('tab') || 'for-you';
  const challengeId = ctx.query.get('challenge') || '';
  const authorName = ctx.query.get('author') || '';
  const limit = Math.min(Math.max(Number(ctx.query.get('limit') || 40), 1), 80);
  const d = data();

  let list = d.videos.slice();
  if (tab === 'following') {
    if (!me) {
      list = [];
    } else {
      const ids = new Set(d.follows.filter((f) => f.followerId === me.id).map((f) => f.followeeId));
      list = list.filter((v) => ids.has(v.userId));
    }
  }
  if (challengeId) list = list.filter((v) => v.challengeId === challengeId);
  if (authorName) {
    const author = findUserByName(authorName);
    list = author ? list.filter((v) => v.userId === author.id) : [];
  }
  list.sort((a, b) => b.createdAt - a.createdAt);

  return {
    tab,
    total: list.length,
    videos: list.slice(0, limit).map((v) => videoView(v, me)),
  };
});

/* -- videos -- */

add('POST', '/api/videos', async (ctx) => {
  const me = requireUser(ctx);
  const mime = String(ctx.req.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
  if (!mime.startsWith('video/')) throw bad('Please send a video file');
  if (Number(ctx.req.headers['content-length'] || 0) > MAX_MEDIA_BYTES) {
    throw bad(`Video is too big — max ${Math.round(MAX_MEDIA_BYTES / 1048576)} MB`, 413);
  }
  const caption = String(ctx.query.get('caption') || '').trim().slice(0, 200);
  const challengeId = String(ctx.query.get('challenge') || '');
  const d = data();
  if (challengeId && !d.challenges.some((c) => c.id === challengeId)) {
    throw bad('That challenge does not exist');
  }

  const id = nextId();
  const file = `${id}.${extForMime(mime)}`;
  const bytes = await streamToFile(ctx.req, path.join(UPLOAD_DIR, file), MAX_MEDIA_BYTES);
  if (!bytes) {
    throw bad('The video was empty — try again');
  }
  const video = {
    id,
    userId: me.id,
    caption,
    challengeId: challengeId || null,
    mime,
    file,
    size: bytes,
    createdAt: Date.now(),
  };
  d.videos.push(video);
  touch();
  return { video: videoView(video, me) };
});

add('GET', '/api/videos/:id', (ctx) => {
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  return { video: videoView(video, ctx.user) };
});

add('DELETE', '/api/videos/:id', async (ctx) => {
  const me = requireUser(ctx);
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  if (video.userId !== me.id) throw bad('You can only delete your own videos', 403);
  const d = data();
  d.videos = d.videos.filter((v) => v.id !== video.id);
  d.likes = d.likes.filter((l) => l.videoId !== video.id);
  d.comments = d.comments.filter((c) => c.videoId !== video.id);
  touch();
  await fsp.rm(path.join(UPLOAD_DIR, video.file), { force: true }).catch(() => {});
  return { ok: true };
});

add('POST', '/api/videos/:id/like', (ctx) => {
  const me = requireUser(ctx);
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  const d = data();
  if (!d.likes.some((l) => l.videoId === video.id && l.userId === me.id)) {
    d.likes.push({ videoId: video.id, userId: me.id, createdAt: Date.now() });
    touch();
  }
  return { liked: true, likeCount: likeCount(video.id) };
});

add('DELETE', '/api/videos/:id/like', (ctx) => {
  const me = requireUser(ctx);
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  const d = data();
  d.likes = d.likes.filter((l) => !(l.videoId === video.id && l.userId === me.id));
  touch();
  return { liked: false, likeCount: likeCount(video.id) };
});

add('GET', '/api/videos/:id/comments', (ctx) => {
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  const d = data();
  const comments = d.comments
    .filter((c) => c.videoId === video.id)
    .sort((a, b) => a.createdAt - b.createdAt)
    .map((c) => {
      const u = d.users.find((x) => x.id === c.userId);
      return {
        id: c.id,
        text: c.text,
        createdAt: c.createdAt,
        author: u ? { username: u.username, displayName: u.displayName, color: u.color } : null,
        mine: !!ctx.user && c.userId === ctx.user.id,
      };
    });
  return { comments };
});

add('POST', '/api/videos/:id/comments', (ctx) => {
  const me = requireUser(ctx);
  const video = findVideo(ctx.params.id);
  if (!video) throw bad('Video not found', 404);
  const text = String(ctx.body.text || '').trim().slice(0, 300);
  if (!text) throw bad('Write something nice first');
  const comment = { id: nextId(), videoId: video.id, userId: me.id, text, createdAt: Date.now() };
  data().comments.push(comment);
  touch();
  return {
    comment: {
      id: comment.id,
      text,
      createdAt: comment.createdAt,
      author: { username: me.username, displayName: me.displayName, color: me.color },
      mine: true,
    },
  };
});

/* -- users -- */

add('GET', '/api/users/:username', (ctx) => {
  const user = findUserByName(ctx.params.username);
  if (!user) throw bad('We could not find that creator', 404);
  const d = data();
  const videos = d.videos
    .filter((v) => v.userId === user.id)
    .sort((a, b) => b.createdAt - a.createdAt)
    .map((v) => videoView(v, ctx.user));
  return { user: publicUser(user, ctx.user), videos };
});

add('POST', '/api/users/:username/follow', (ctx) => {
  const me = requireUser(ctx);
  const target = findUserByName(ctx.params.username);
  if (!target) throw bad('We could not find that creator', 404);
  if (target.id === me.id) throw bad('You cannot follow yourself');
  const d = data();
  if (!d.follows.some((f) => f.followerId === me.id && f.followeeId === target.id)) {
    d.follows.push({ followerId: me.id, followeeId: target.id, createdAt: Date.now() });
    touch();
  }
  return { following: true, followers: d.follows.filter((f) => f.followeeId === target.id).length };
});

add('DELETE', '/api/users/:username/follow', (ctx) => {
  const me = requireUser(ctx);
  const target = findUserByName(ctx.params.username);
  if (!target) throw bad('We could not find that creator', 404);
  const d = data();
  d.follows = d.follows.filter((f) => !(f.followerId === me.id && f.followeeId === target.id));
  touch();
  return { following: false, followers: d.follows.filter((f) => f.followeeId === target.id).length };
});

add('GET', '/api/creators', (ctx) => {
  const me = ctx.user;
  const d = data();
  const creators = d.users
    .filter((u) => !me || u.id !== me.id)
    .map((u) => publicUser(u, me))
    .sort(
      (a, b) =>
        b.stats.followers - a.stats.followers ||
        b.stats.videos - a.stats.videos ||
        a.createdAt - b.createdAt
    )
    .slice(0, 12);
  return { creators };
});

/* -- challenges -- */

function challengeView(c, viewer) {
  const d = data();
  const entries = d.videos.filter((v) => v.challengeId === c.id);
  const sorted = entries.slice().sort((a, b) => likeCount(b.id) - likeCount(a.id) || b.createdAt - a.createdAt);
  const creators = new Set(entries.map((v) => v.userId)).size;
  return {
    id: c.id,
    emoji: c.emoji || '🌟',
    title: c.title,
    description: c.description || '',
    createdAt: c.createdAt,
    entryCount: entries.length,
    creatorCount: creators,
    joined: !!viewer && entries.some((v) => v.userId === viewer.id),
    topVideo: sorted.length ? videoView(sorted[0], viewer) : null,
  };
}

add('GET', '/api/challenges', (ctx) => {
  const list = data()
    .challenges.map((c) => challengeView(c, ctx.user))
    .sort((a, b) => b.entryCount - a.entryCount || a.createdAt - b.createdAt);
  return { challenges: list };
});

add('POST', '/api/challenges', (ctx) => {
  const me = requireUser(ctx);
  const title = String(ctx.body.title || '').trim().slice(0, 60);
  const emoji = String(ctx.body.emoji || '🌟').trim().slice(0, 8) || '🌟';
  const description = String(ctx.body.description || '').trim().slice(0, 160);
  if (title.length < 3) throw bad('Give your challenge a name (at least 3 letters)');
  const challenge = { id: nextId(), emoji, title, description, createdBy: me.id, createdAt: Date.now() };
  data().challenges.push(challenge);
  touch();
  return { challenge: challengeView(challenge, me) };
});

add('GET', '/api/challenges/:id', (ctx) => {
  const d = data();
  const challenge = d.challenges.find((c) => c.id === ctx.params.id);
  if (!challenge) throw bad('Challenge not found', 404);
  const videos = d.videos
    .filter((v) => v.challengeId === challenge.id)
    .sort((a, b) => likeCount(b.id) - likeCount(a.id) || b.createdAt - a.createdAt)
    .map((v) => videoView(v, ctx.user));
  return { challenge: challengeView(challenge, ctx.user), videos };
});

/* ------------------------------------------------------------- http server */

async function handleApi(req, res, url) {
  const method = req.method.toUpperCase();
  const matched = matchRoute(method, url.pathname);
  if (!matched) throw bad('Not found', 404);

  const ctx = {
    req,
    res,
    url,
    query: url.searchParams,
    params: matched.params,
    user: auth.sessionUser(req),
    body: {},
    cookie: null,
  };
  if (method === 'POST' || method === 'PUT' || method === 'PATCH') {
    const ct = String(req.headers['content-type'] || '').toLowerCase();
    if (ct.includes('application/json')) ctx.body = await readJsonBody(req);
  }
  const result = await matched.fn(ctx);
  if (ctx.cookie) res.setHeader('Set-Cookie', ctx.cookie);
  if (res.writableEnded) return;
  sendJson(res, 200, result);
}

async function serveMedia(req, res, pathname) {
  const name = path.basename(pathname);
  if (!/^[A-Za-z0-9._-]+$/.test(name)) throw bad('Not found', 404);
  const file = path.join(UPLOAD_DIR, name);
  const stat = await fsp.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) throw bad('Not found', 404);

  const mime = mimeForFile(name);
  const total = stat.size;
  const headers = {
    'Content-Type': mime,
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'public, max-age=3600',
  };
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(range).trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    let start = m[1] === '' ? total - Number(m[2]) : Number(m[1]);
    let end = m[1] !== '' && m[2] !== '' ? Number(m[2]) : total - 1;
    if (m[1] === '') end = total - 1;
    if (Number.isNaN(start) || Number.isNaN(end) || start > end || start < 0 || start >= total) {
      res.writeHead(416, { 'Content-Range': `bytes */${total}` });
      res.end();
      return;
    }
    end = Math.min(end, total - 1);
    res.writeHead(206, {
      ...headers,
      'Content-Range': `bytes ${start}-${end}/${total}`,
      'Content-Length': end - start + 1,
    });
    if (req.method === 'HEAD') return res.end();
    fs.createReadStream(file, { start, end }).pipe(res);
    return;
  }
  res.writeHead(200, { ...headers, 'Content-Length': total });
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

async function serveStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') throw bad('Not found', 404);
  let rel = pathname === '/' ? 'index.html' : pathname.replace(/^\/+/, '');
  let file = path.join(PUBLIC_DIR, rel);
  if (!file.startsWith(PUBLIC_DIR)) throw bad('Not found', 404);
  let stat = await fsp.stat(file).catch(() => null);
  if (!stat || !stat.isFile()) {
    if (path.extname(rel)) throw bad('Not found', 404);
    file = path.join(PUBLIC_DIR, 'index.html');
    stat = await fsp.stat(file).catch(() => null);
    if (!stat) throw bad('Not found', 404);
  }
  const ext = path.extname(file).toLowerCase();
  const headers = {
    'Content-Type': mimeForFile(file),
    'Content-Length': stat.size,
    'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=60',
  };
  res.writeHead(200, headers);
  if (req.method === 'HEAD') return res.end();
  fs.createReadStream(file).pipe(res);
}

const server = http.createServer((req, res) => {
  const url = new URL(req.url || '/', 'http://localhost');
  let pathname;
  try {
    pathname = decodeURIComponent(url.pathname);
  } catch {
    pathname = url.pathname;
  }

  let task;
  if (pathname.startsWith('/api/')) {
    task = handleApi(req, res, url);
  } else if (pathname.startsWith('/media/')) {
    task = serveMedia(req, res, pathname);
  } else {
    task = serveStatic(req, res, pathname);
  }

  Promise.resolve(task).catch((err) => {
    const status = err instanceof HttpError ? err.status : 500;
    const message = err instanceof HttpError ? err.message : 'Something went wrong';
    if (!(err instanceof HttpError)) console.error('[error]', err);
    if (res.headersSent) {
      res.destroy();
      return;
    }
    if (pathname.startsWith('/api/')) {
      sendJson(res, status, { error: message });
    } else {
      res.writeHead(status, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(message);
    }
  });
});

server.listen(PORT, HOST, () => {
  console.log(`tikkid listening on http://${HOST}:${PORT}`);
});
