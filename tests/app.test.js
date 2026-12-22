const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const http = require('node:http');
const { createAppServer } = require('../server');

async function startTestServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'escape-room-test-'));
  const dataFilePath = path.join(tmpDir, 'store.json');
  const { server } = createAppServer({ dataFilePath });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  const baseUrl = `http://127.0.0.1:${address.port}`;

  return {
    baseUrl,
    dataFilePath,
    close: () =>
      new Promise((resolve) => {
        server.close(() => {
          fs.rmSync(tmpDir, { recursive: true, force: true });
          resolve();
        });
      })
  };
}

class CookieClient {
  constructor(baseUrl) {
    this.baseUrl = baseUrl;
    this.cookie = '';
  }

  async request(pathname, options = {}) {
    const headers = {
      'Content-Type': 'application/json',
      ...(options.headers || {})
    };
    if (this.cookie) {
      headers.Cookie = this.cookie;
    }

    const res = await fetch(`${this.baseUrl}${pathname}`, {
      ...options,
      headers
    });

    const setCookie = res.headers.get('set-cookie');
    if (setCookie) {
      this.cookie = setCookie.split(';')[0];
    }

    const text = await res.text();
    let json = null;
    try {
      json = JSON.parse(text);
    } catch {
      json = null;
    }
    return { status: res.status, json, text };
  }
}

test('admin login, team count, team config, team login, wrong/correct code, and reset', async () => {
  const srv = await startTestServer();
  try {
    const admin = new CookieClient(srv.baseUrl);
    const teamClient = new CookieClient(srv.baseUrl);

    // Reject bad login
    const badLogin = await admin.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'wrong' })
    });
    assert.equal(badLogin.status, 401);

    // Valid default admin login
    const adminLogin = await admin.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'escape-admin' })
    });
    assert.equal(adminLogin.status, 200);
    assert.equal(adminLogin.json.role, 'admin');
    assert.equal(adminLogin.json.teams.length, 2);

    // Set number of teams to 3
    const setCount = await admin.request('/api/admin/count', {
      method: 'PUT',
      body: JSON.stringify({ count: 3 })
    });
    assert.equal(setCount.status, 200);
    assert.equal(setCount.json.teams.length, 3);

    // Invalid team count rejected
    const badCount = await admin.request('/api/admin/count', {
      method: 'PUT',
      body: JSON.stringify({ count: 0 })
    });
    assert.equal(badCount.status, 400);

    // Configure teams with custom name, colour, leading-zero code, and credentials
    const configured = setCount.json.teams.map((t, i) => ({
      ...t,
      name: i === 0 ? 'CRIMSON VIPERS' : `SQUAD ${i + 1}`,
      color: i === 0 ? '#FF2424' : '#0066FF',
      escapeCode: i === 0 ? '0451' : `900${i}`,
      loginId: i === 0 ? 'vipers' : `squad${i + 1}`,
      loginPass: i === 0 ? 'viperpass' : `pass${i + 1}`
    }));

    const saveRes = await admin.request('/api/admin/teams', {
      method: 'PUT',
      body: JSON.stringify({ teams: configured })
    });
    assert.equal(saveRes.status, 200);
    assert.equal(saveRes.json.teams[0].escapeCode, '0451');

    // Team login with team credentials
    const teamLogin = await teamClient.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'vipers', password: 'viperpass' })
    });
    assert.equal(teamLogin.status, 200);
    assert.equal(teamLogin.json.role, 'team');
    assert.equal(teamLogin.json.team.name, 'CRIMSON VIPERS');
    assert.equal(teamLogin.json.team.color, '#FF2424');
    assert.equal(teamLogin.json.team.status, 'idle');
    // Ensure escapeCode is NOT leaked to team client
    assert.equal(teamLogin.json.team.escapeCode, undefined);

    // Team cannot access admin APIs
    const forbidden = await teamClient.request('/api/admin/reset-all', {
      method: 'POST'
    });
    assert.equal(forbidden.status, 403);

    // Team enters wrong code ('451' != '0451')
    const wrongAttempt = await teamClient.request('/api/team/attempt', {
      method: 'POST',
      body: JSON.stringify({ code: '451' })
    });
    assert.equal(wrongAttempt.status, 200);
    assert.equal(wrongAttempt.json.correct, false);
    assert.equal(wrongAttempt.json.team.status, 'wrong');
    assert.equal(wrongAttempt.json.team.attempts, 1);

    // Admin resets team back to new after wrong code
    const teamId = teamLogin.json.team.id;
    const resetAfterWrong = await admin.request(`/api/admin/teams/${teamId}/reset`, {
      method: 'POST'
    });
    assert.equal(resetAfterWrong.status, 200);
    assert.equal(resetAfterWrong.json.team.status, 'idle');
    assert.equal(resetAfterWrong.json.team.attempts, 0);
    assert.equal(resetAfterWrong.json.team.resetVersion, 2);

    // Team enters correct code ('0451')
    const rightAttempt = await teamClient.request('/api/team/attempt', {
      method: 'POST',
      body: JSON.stringify({ code: '0451' })
    });
    assert.equal(rightAttempt.status, 200);
    assert.equal(rightAttempt.json.correct, true);
    assert.equal(rightAttempt.json.team.status, 'escaped');

    // Admin resets all teams back to new after escape
    const resetAll = await admin.request('/api/admin/reset-all', {
      method: 'POST'
    });
    assert.equal(resetAll.status, 200);
    assert.equal(resetAll.json.teams[0].status, 'idle');
    assert.equal(resetAll.json.teams[0].escapedAt, null);
    assert.equal(resetAll.json.teams[0].resetVersion, 3);
  } finally {
    await srv.close();
  }
});

test('SSE pushes live reset event to connected team phone', async () => {
  const srv = await startTestServer();
  try {
    const admin = new CookieClient(srv.baseUrl);
    const teamClient = new CookieClient(srv.baseUrl);

    await admin.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'escape-admin' })
    });

    const teamLogin = await teamClient.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'team1', password: 'pass1' })
    });
    const teamId = teamLogin.json.team.id;

    // Trigger wrong code first
    await teamClient.request('/api/team/attempt', {
      method: 'POST',
      body: JSON.stringify({ code: '9999' })
    });

    const url = new URL(`${srv.baseUrl}/api/events`);
    const receivedEvent = await new Promise((resolve, reject) => {
      const req = http.get(
        {
          hostname: url.hostname,
          port: url.port,
          path: url.pathname,
          headers: { Cookie: teamClient.cookie }
        },
        (res) => {
          let buffer = '';
          res.on('data', (chunk) => {
            buffer += chunk.toString('utf8');
            if (buffer.includes('event: connected') && !req._triggeredReset) {
              req._triggeredReset = true;
              admin.request(`/api/admin/teams/${teamId}/reset`, { method: 'POST' }).catch(reject);
            }
            if (buffer.includes('event: team_updated')) {
              const match = buffer.match(/event: team_updated\ndata: (.+)\n/);
              if (match) {
                req.destroy();
                resolve(JSON.parse(match[1]));
              }
            }
          });
        }
      );
      req.on('error', (err) => {
        if (err.code !== 'ECONNRESET') reject(err);
      });
      setTimeout(() => {
        req.destroy();
        reject(new Error('Timed out waiting for SSE team_updated'));
      }, 3000);
    });

    assert.equal(receivedEvent.team.status, 'idle');
    assert.equal(receivedEvent.team.attempts, 0);
  } finally {
    await srv.close();
  }
});

test('data persists across server restarts and admin credentials can be updated', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'escape-persist-'));
  const dataFilePath = path.join(tmpDir, 'store.json');

  try {
    const first = createAppServer({ dataFilePath });
    await new Promise((resolve) => first.server.listen(0, '127.0.0.1', resolve));
    const port1 = first.server.address().port;
    const admin1 = new CookieClient(`http://127.0.0.1:${port1}`);

    await admin1.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'escape-admin' })
    });
    await admin1.request('/api/admin/count', {
      method: 'PUT',
      body: JSON.stringify({ count: 4 })
    });
    const credRes = await admin1.request('/api/admin/credentials', {
      method: 'PUT',
      body: JSON.stringify({
        currentPassword: 'escape-admin',
        newUsername: 'gamemaster',
        newPassword: 'new-secret-password'
      })
    });
    assert.equal(credRes.status, 200);

    await new Promise((resolve) => first.server.close(resolve));

    // Restart server pointing to same dataFilePath
    const second = createAppServer({ dataFilePath });
    await new Promise((resolve) => second.server.listen(0, '127.0.0.1', resolve));
    const port2 = second.server.address().port;
    const admin2 = new CookieClient(`http://127.0.0.1:${port2}`);

    const login2 = await admin2.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'gamemaster', password: 'new-secret-password' })
    });
    assert.equal(login2.status, 200);
    assert.equal(login2.json.teams.length, 4);

    await new Promise((resolve) => second.server.close(resolve));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('serves static frontend assets, enforces validation rules, and handles logout/team deletion', async () => {
  const srv = await startTestServer();
  try {
    const htmlRes = await fetch(`${srv.baseUrl}/`);
    assert.equal(htmlRes.status, 200);
    const html = await htmlRes.text();
    assert.match(html, /ESCAPE ROOM TERMINAL/i);

    const cssRes = await fetch(`${srv.baseUrl}/styles.css`);
    assert.equal(cssRes.status, 200);
    const css = await cssRes.text();
    assert.match(css, /\.escaped-overlay/);
    assert.match(css, /\.try-again-banner/);

    const jsRes = await fetch(`${srv.baseUrl}/app.js`);
    assert.equal(jsRes.status, 200);
    const js = await jsRes.text();
    assert.match(js, /You have escaped/);
    assert.match(js, /try again/);
    assert.match(js, /playWrongBuzzer/);
    assert.match(js, /playCorrectBuzzer/);
    assert.match(js, /\/sound-effect\/correct\.mp3/);
    assert.match(js, /\/sound-effect\/wrong\.mp3/);

    const correctSfxRes = await fetch(`${srv.baseUrl}/sound-effect/correct.mp3`);
    assert.equal(correctSfxRes.status, 200);
    assert.equal(correctSfxRes.headers.get('content-type'), 'audio/mpeg');
    const correctBytes = await correctSfxRes.arrayBuffer();
    assert.ok(correctBytes.byteLength > 0);

    const wrongSfxRes = await fetch(`${srv.baseUrl}/sound-effect/wrong.mp3`);
    assert.equal(wrongSfxRes.status, 200);
    assert.equal(wrongSfxRes.headers.get('content-type'), 'audio/mpeg');
    const wrongBytes = await wrongSfxRes.arrayBuffer();
    assert.ok(wrongBytes.byteLength > 0);

    const admin = new CookieClient(srv.baseUrl);
    await admin.request('/api/login', {
      method: 'POST',
      body: JSON.stringify({ username: 'admin', password: 'escape-admin' })
    });

    // Reject duplicate login IDs
    const dupRes = await admin.request('/api/admin/teams', {
      method: 'PUT',
      body: JSON.stringify({
        teams: [
          { id: 'team-1', name: 'A', color: '#FF2424', escapeCode: '1111', loginId: 'same', loginPass: 'p1' },
          { id: 'team-2', name: 'B', color: '#0066FF', escapeCode: '2222', loginId: 'same', loginPass: 'p2' }
        ]
      })
    });
    assert.equal(dupRes.status, 400);

    // Reject non-numeric escape code
    const badCodeRes = await admin.request('/api/admin/teams', {
      method: 'PUT',
      body: JSON.stringify({
        teams: [
          { id: 'team-1', name: 'A', color: '#FF2424', escapeCode: 'ABCD', loginId: 't1', loginPass: 'p1' }
        ]
      })
    });
    assert.equal(badCodeRes.status, 400);

    // Logout clears session
    await admin.request('/api/logout', { method: 'POST' });
    const meAfterLogout = await admin.request('/api/me');
    assert.equal(meAfterLogout.json.authenticated, false);
  } finally {
    await srv.close();
  }
});

test('Vercel serverless handler (api/index.js) serves health and reports poll mode', async () => {
  const handler = require('../api/index');
  const server = http.createServer((req, res) => handler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.realtimeMode, 'poll');

    const rewrittenRes = await fetch(`http://127.0.0.1:${port}/api/index?__path=/api/health`);
    assert.equal(rewrittenRes.status, 200);
    const rewritten = await rewrittenRes.json();
    assert.equal(rewritten.ok, true);
    assert.equal(rewritten.realtimeMode, 'poll');

    const meRes = await fetch(`http://127.0.0.1:${port}/api/me`);
    assert.equal(meRes.status, 200);
    const me = await meRes.json();
    assert.equal(me.authenticated, false);
    assert.equal(me.realtimeMode, 'poll');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('root server.js default export is callable as a Vercel handler', async () => {
  const rootHandler = require('../server');
  assert.equal(typeof rootHandler, 'function');
  const server = http.createServer((req, res) => rootHandler(req, res));
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const healthRes = await fetch(`http://127.0.0.1:${port}/api/health`);
    assert.equal(healthRes.status, 200);
    const health = await healthRes.json();
    assert.equal(health.ok, true);
    assert.equal(health.realtimeMode, 'poll');

    const rewrittenRes = await fetch(`http://127.0.0.1:${port}/api/index?__path=/api/health`);
    assert.equal(rewrittenRes.status, 200);
    const rewritten = await rewrittenRes.json();
    assert.equal(rewritten.ok, true);
    assert.equal(rewritten.realtimeMode, 'poll');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});
