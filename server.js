const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const os = require('os');
const { EscapeStore, TEAM_COLORS } = require('./lib/store');

const PUBLIC_DIR = path.join(__dirname, 'public');
const SOUND_EFFECTS_DIR = path.join(__dirname, 'sound effect');
const COOKIE_NAME = 'escape_session';

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.mp3': 'audio/mpeg',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon'
};

function parseCookies(cookieHeader) {
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx === -1) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    if (key) {
      cookies[key] = decodeURIComponent(val);
    }
  }
  return cookies;
}

function signSession(payload, secret) {
  const data = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url');
  const sig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token, secret) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expectedSig = crypto.createHmac('sha256', secret).update(data).digest('base64url');
  const sigBuf = Buffer.from(sig);
  const expBuf = Buffer.from(expectedSig);
  if (sigBuf.length !== expBuf.length || !crypto.timingSafeEqual(sigBuf, expBuf)) {
    return null;
  }
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload || !payload.role || (payload.exp && Date.now() > payload.exp)) {
      return null;
    }
    return payload;
  } catch {
    return null;
  }
}

function readJsonBody(req, maxBytes = 1024 * 256) {
  if (req.body && typeof req.body === 'object' && !Buffer.isBuffer(req.body)) {
    return Promise.resolve(req.body);
  }
  if (typeof req.body === 'string') {
    try {
      return Promise.resolve(req.body ? JSON.parse(req.body) : {});
    } catch {
      return Promise.reject(new Error('Invalid JSON body'));
    }
  }
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > maxBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (chunks.length === 0) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON body'));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, statusCode, body, extraHeaders = {}) {
  const payload = JSON.stringify(body);
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=utf-8',
    'Cache-Control': 'no-store',
    ...extraHeaders
  });
  res.end(payload);
}

function loadBundledSeed() {
  try {
    return require('./data/store.json');
  } catch {
    return null;
  }
}

function createAppServer(options = {}) {
  const isServerless = Boolean(options.serverless ?? process.env.VERCEL);
  const bundledStorePath = path.join(__dirname, 'data', 'store.json');
  const defaultDataPath = isServerless
    ? path.join(os.tmpdir(), 'escape-room-store.json')
    : bundledStorePath;
  const dataFilePath = options.dataFilePath || defaultDataPath;
  const seedFilePath = options.seedFilePath || (isServerless ? bundledStorePath : null);
  const seedData = isServerless && !options.dataFilePath ? loadBundledSeed() : null;
  const store = new EscapeStore(dataFilePath, {
    seedFilePath,
    seedData,
    allowReadOnlyFallback: isServerless
  });
  const sseClients = new Set();
  const realtimeMode = isServerless ? 'poll' : 'sse';

  function getAuthSession(req) {
    const cookies = parseCookies(req.headers.cookie);
    const token = cookies[COOKIE_NAME];
    const session = verifySession(token, store.getSessionSecret());
    if (!session) return null;

    if (session.role === 'admin') {
      return { role: 'admin', username: store.getAdminUsername() };
    }
    if (session.role === 'team' && session.teamId) {
      const team = store.getTeamForClient(session.teamId);
      if (!team) return null;
      return { role: 'team', teamId: team.id, team };
    }
    return null;
  }

  function broadcastUpdate(targetTeamId = null) {
    const adminPayload = `event: teams_updated\ndata: ${JSON.stringify({
      teams: store.getAllTeamsForAdmin()
    })}\n\n`;

    for (const client of sseClients) {
      try {
        if (client.role === 'admin') {
          client.res.write(adminPayload);
        } else if (client.role === 'team') {
          if (targetTeamId && client.teamId !== targetTeamId) continue;
          const team = store.getTeamForClient(client.teamId);
          if (!team) {
            client.res.write(`event: session_invalidated\ndata: ${JSON.stringify({ reason: 'Team removed by admin' })}\n\n`);
          } else {
            client.res.write(`event: team_updated\ndata: ${JSON.stringify({ team })}\n\n`);
          }
        }
      } catch {
        sseClients.delete(client);
      }
    }
  }

  function serveFromDir(baseDir, reqPath, res) {
    const safePath = path.normalize(reqPath).replace(/^(\.\.[/\\])+/, '');
    const fullPath = path.resolve(baseDir, `.${path.sep}${safePath}`);
    const resolvedBase = path.resolve(baseDir);
    if (fullPath !== resolvedBase && !fullPath.startsWith(resolvedBase + path.sep)) {
      res.writeHead(403);
      res.end('Forbidden');
      return;
    }

    fs.readFile(fullPath, (err, content) => {
      if (err) {
        if (err.code === 'ENOENT') {
          res.writeHead(404);
          res.end('Not Found');
          return;
        }
        res.writeHead(500);
        res.end('Internal Server Error');
        return;
      }
      const ext = path.extname(fullPath).toLowerCase();
      res.writeHead(200, {
        'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
        'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=60'
      });
      res.end(content);
    });
  }

  function serveStatic(reqPath, res) {
    const target = reqPath === '/' ? '/index.html' : reqPath;
    serveFromDir(PUBLIC_DIR, target, res);
  }

  const requestHandler = async (req, res) => {
    const rawHost = req.headers['x-forwarded-host'] || req.headers.host || 'localhost';
    const rawProto = req.headers['x-forwarded-proto'] || 'http';
    const url = new URL(req.url, `${rawProto}://${rawHost}`);
    const rewritePath = url.searchParams.get('__path');
    const pathname = rewritePath && rewritePath.startsWith('/api/') ? rewritePath : url.pathname;
    const method = req.method;

    try {
      // Health check
      if (method === 'GET' && pathname === '/api/health') {
        return sendJson(res, 200, { ok: true, realtimeMode });
      }

      // Current session state
      if (method === 'GET' && pathname === '/api/me') {
        const auth = getAuthSession(req);
        if (!auth) {
          return sendJson(res, 200, { authenticated: false, role: null, realtimeMode });
        }
        if (auth.role === 'admin') {
          return sendJson(res, 200, {
            authenticated: true,
            role: 'admin',
            username: auth.username,
            teams: store.getAllTeamsForAdmin(),
            palette: TEAM_COLORS,
            realtimeMode
          });
        }
        return sendJson(res, 200, {
          authenticated: true,
          role: 'team',
          team: auth.team,
          realtimeMode
        });
      }

      // Login
      if (method === 'POST' && pathname === '/api/login') {
        const body = await readJsonBody(req);
        const authResult = store.authenticate(body.username, body.password);
        if (!authResult) {
          return sendJson(res, 401, { ok: false, error: 'INVALID CREDENTIALS' });
        }

        const tokenPayload = {
          role: authResult.role,
          teamId: authResult.teamId || null,
          exp: Date.now() + 1000 * 60 * 60 * 24 * 7
        };
        const token = signSession(tokenPayload, store.getSessionSecret());
        const cookie = `${COOKIE_NAME}=${encodeURIComponent(token)}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${60 * 60 * 24 * 7}`;

        if (authResult.role === 'admin') {
          return sendJson(
            res,
            200,
            {
              ok: true,
              role: 'admin',
              username: authResult.username,
              teams: store.getAllTeamsForAdmin(),
              palette: TEAM_COLORS,
              realtimeMode
            },
            { 'Set-Cookie': cookie }
          );
        }

        return sendJson(
          res,
          200,
          {
            ok: true,
            role: 'team',
            team: store.getTeamForClient(authResult.teamId),
            realtimeMode
          },
          { 'Set-Cookie': cookie }
        );
      }

      // Logout
      if (method === 'POST' && pathname === '/api/logout') {
        const expiredCookie = `${COOKIE_NAME}=; HttpOnly; SameSite=Lax; Path=/; Max-Age=0`;
        return sendJson(res, 200, { ok: true }, { 'Set-Cookie': expiredCookie });
      }

      // SSE Events
      if (method === 'GET' && pathname === '/api/events') {
        const auth = getAuthSession(req);
        if (!auth) {
          return sendJson(res, 401, { ok: false, error: 'Unauthorized' });
        }
        if (isServerless) {
          return sendJson(res, 200, { ok: true, mode: 'poll' });
        }

        res.writeHead(200, {
          'Content-Type': 'text/event-stream',
          'Cache-Control': 'no-cache, no-transform',
          Connection: 'keep-alive'
        });
        res.write(`event: connected\ndata: ${JSON.stringify({ role: auth.role })}\n\n`);

        const client = {
          res,
          role: auth.role,
          teamId: auth.role === 'team' ? auth.teamId : null
        };
        sseClients.add(client);

        const heartbeat = setInterval(() => {
          try {
            res.write(': ping\n\n');
          } catch {
            clearInterval(heartbeat);
            sseClients.delete(client);
          }
        }, 20000);

        req.on('close', () => {
          clearInterval(heartbeat);
          sseClients.delete(client);
        });
        return;
      }

      // Team attempt submission
      if (method === 'POST' && pathname === '/api/team/attempt') {
        const auth = getAuthSession(req);
        if (!auth || auth.role !== 'team') {
          return sendJson(res, 403, { ok: false, error: 'Team authentication required.' });
        }
        const body = await readJsonBody(req);
        const result = store.submitCodeAttempt(auth.teamId, body.code);
        if (!result.ok) {
          return sendJson(res, result.statusCode || 400, result);
        }
        broadcastUpdate(auth.teamId);
        return sendJson(res, 200, result);
      }

      // Admin routes
      if (pathname.startsWith('/api/admin/')) {
        const auth = getAuthSession(req);
        if (!auth || auth.role !== 'admin') {
          return sendJson(res, 403, { ok: false, error: 'Admin access required.' });
        }

        if (method === 'PUT' && pathname === '/api/admin/count') {
          const body = await readJsonBody(req);
          const result = store.setTeamCount(body.count);
          if (!result.ok) {
            return sendJson(res, 400, result);
          }
          broadcastUpdate();
          return sendJson(res, 200, result);
        }

        if (method === 'PUT' && pathname === '/api/admin/teams') {
          const body = await readJsonBody(req);
          const result = store.saveTeams(body.teams);
          if (!result.ok) {
            return sendJson(res, 400, result);
          }
          broadcastUpdate();
          return sendJson(res, 200, result);
        }

        if (method === 'POST' && pathname === '/api/admin/reset-all') {
          const teams = store.resetAllTeams();
          broadcastUpdate();
          return sendJson(res, 200, { ok: true, teams });
        }

        const resetMatch = pathname.match(/^\/api\/admin\/teams\/([^/]+)\/reset$/);
        if (method === 'POST' && resetMatch) {
          const teamId = decodeURIComponent(resetMatch[1]);
          const team = store.resetTeam(teamId);
          if (!team) {
            return sendJson(res, 404, { ok: false, error: 'Team not found.' });
          }
          broadcastUpdate(teamId);
          return sendJson(res, 200, {
            ok: true,
            team,
            teams: store.getAllTeamsForAdmin()
          });
        }

        if (method === 'PUT' && pathname === '/api/admin/credentials') {
          const body = await readJsonBody(req);
          const result = store.updateAdminCredentials(
            body.currentPassword,
            body.newUsername,
            body.newPassword
          );
          if (!result.ok) {
            return sendJson(res, 400, result);
          }
          return sendJson(res, 200, result);
        }

        return sendJson(res, 404, { ok: false, error: 'Admin endpoint not found.' });
      }

      // Static sound effect assets
      if (method === 'GET' && !pathname.startsWith('/api/')) {
        let decodedPath = pathname;
        try {
          decodedPath = decodeURIComponent(pathname);
        } catch {
          res.writeHead(400);
          res.end('Bad Request');
          return;
        }
        if (decodedPath.startsWith('/sound effect/')) {
          return serveFromDir(SOUND_EFFECTS_DIR, decodedPath.slice('/sound effect'.length), res);
        }
        return serveStatic(decodedPath, res);
      }

      return sendJson(res, 404, { ok: false, error: 'Not found' });
    } catch (err) {
      if (err && err.message === 'Invalid JSON body') {
        return sendJson(res, 400, { ok: false, error: 'Invalid JSON body' });
      }
      if (err && err.message === 'Payload too large') {
        return sendJson(res, 413, { ok: false, error: 'Payload too large' });
      }
      return sendJson(res, 500, { ok: false, error: 'Internal server error' });
    }
  };

  const server = http.createServer(requestHandler);

  server.on('close', () => {
    for (const client of sseClients) {
      try {
        client.res.end();
      } catch {
        // ignore
      }
    }
    sseClients.clear();
  });

  return { server, store, requestHandler };
}

function getLocalNetworkUrls(port) {
  const urls = [`http://localhost:${port}`];
  const interfaces = os.networkInterfaces();
  for (const name of Object.keys(interfaces)) {
    for (const net of interfaces[name] || []) {
      if (net.family === 'IPv4' && !net.internal) {
        urls.push(`http://${net.address}:${port}`);
      }
    }
  }
  return urls;
}

if (require.main === module) {
  const PORT = Number.parseInt(process.env.PORT || '3000', 10);
  const HOST = process.env.HOST || '0.0.0.0';
  const { server } = createAppServer();

  server.listen(PORT, HOST, () => {
    console.log('\n=== ESCAPE ROOM TERMINAL SERVER ===');
    for (const url of getLocalNetworkUrls(PORT)) {
      console.log(`  Ready at: ${url}`);
    }
    console.log('===================================\n');
  });
}

let cachedVercelHandler = null;
function vercelHandler(req, res) {
  if (!cachedVercelHandler) {
    cachedVercelHandler = createAppServer({ serverless: true }).requestHandler;
  }
  return cachedVercelHandler(req, res);
}
vercelHandler.createAppServer = createAppServer;

module.exports = vercelHandler;
