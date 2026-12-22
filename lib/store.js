const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const TEAM_COLORS = [
  '#FF2424', // Brutal Red
  '#0066FF', // Electric Blue
  '#FFE600', // Acid Yellow
  '#00D26A', // Neon Mint
  '#FF6B00', // Hazard Orange
  '#9D4EDD', // Hyper Violet
  '#FF2E93', // Hot Magenta
  '#00C2D1'  // Cyber Cyan
];

function hashPassword(password, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(password), salt, 64).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPassword(password, storedHash) {
  if (!storedHash || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const expected = Buffer.from(keyHex, 'hex');
  const actual = crypto.scryptSync(String(password), salt, 64);
  if (expected.length !== actual.length) return false;
  return crypto.timingSafeEqual(expected, actual);
}

function sanitizeColor(color, fallback = '#FF2424') {
  if (typeof color === 'string' && /^#[0-9A-Fa-f]{6}$/.test(color.trim())) {
    return color.trim().toUpperCase();
  }
  return fallback;
}

function sanitizeCode(code, fallback = '1234') {
  const digits = String(code ?? '').replace(/\D/g, '');
  return digits.length > 0 ? digits.slice(0, 12) : fallback;
}

function makeDefaultTeam(index) {
  const num = index + 1;
  const color = TEAM_COLORS[index % TEAM_COLORS.length];
  const code = String((1000 + num * 1111) % 9000 + 1000).slice(0, 4);
  return {
    id: `team-${num}`,
    name: `TEAM ${num}`,
    color,
    escapeCode: code,
    loginId: `team${num}`,
    loginPass: `pass${num}`,
    status: 'idle', // 'idle' | 'wrong' | 'escaped'
    attempts: 0,
    lastAttemptAt: null,
    escapedAt: null,
    resetVersion: 1
  };
}

class EscapeStore {
  constructor(dataFilePath, options = {}) {
    this.dataFilePath = dataFilePath;
    this.dataDir = path.dirname(dataFilePath);
    this.seedFilePath = options.seedFilePath || null;
    this.seedData = options.seedData || null;
    this.allowReadOnlyFallback = Boolean(options.allowReadOnlyFallback);
    this.state = this._loadOrInit();
  }

  _createInitialState() {
    const adminUser = process.env.ADMIN_USER || 'admin';
    const adminPass = process.env.ADMIN_PASS || 'escape-admin';
    return {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      admin: {
        username: adminUser,
        passwordHash: hashPassword(adminPass)
      },
      teams: [
        makeDefaultTeam(0),
        makeDefaultTeam(1)
      ]
    };
  }

  _readJsonIfValid(filePath) {
    if (!filePath || !fs.existsSync(filePath)) return null;
    try {
      const raw = fs.readFileSync(filePath, 'utf8');
      const parsed = JSON.parse(raw);
      if (parsed && parsed.admin && Array.isArray(parsed.teams) && parsed.sessionSecret) {
        return parsed;
      }
    } catch {
      // Fall back if unreadable or corrupted
    }
    return null;
  }

  _loadOrInit() {
    const existing = this._readJsonIfValid(this.dataFilePath);
    if (existing) return existing;

    const seeded = this._readJsonIfValid(this.seedFilePath) || (
      this.seedData && this.seedData.admin && Array.isArray(this.seedData.teams) && this.seedData.sessionSecret
        ? JSON.parse(JSON.stringify(this.seedData))
        : null
    );
    const initial = seeded || this._createInitialState();
    this._save(initial);
    return initial;
  }

  _save(stateToSave = this.state) {
    try {
      fs.mkdirSync(this.dataDir, { recursive: true });
      const tmpPath = `${this.dataFilePath}.${process.pid}.${Date.now()}.tmp`;
      fs.writeFileSync(tmpPath, JSON.stringify(stateToSave, null, 2), 'utf8');
      fs.renameSync(tmpPath, this.dataFilePath);
    } catch (err) {
      if (this.allowReadOnlyFallback && (err.code === 'EROFS' || err.code === 'EACCES' || err.code === 'EPERM')) {
        return;
      }
      throw err;
    }
  }

  getSessionSecret() {
    return process.env.SESSION_SECRET || this.state.sessionSecret;
  }

  authenticate(username, password) {
    const cleanUser = String(username ?? '').trim();
    const cleanPass = String(password ?? '');
    if (!cleanUser || !cleanPass) return null;

    if (
      cleanUser.toLowerCase() === this.state.admin.username.toLowerCase() &&
      verifyPassword(cleanPass, this.state.admin.passwordHash)
    ) {
      return { role: 'admin', username: this.state.admin.username };
    }

    const team = this.state.teams.find(
      (t) =>
        t.loginId.toLowerCase() === cleanUser.toLowerCase() &&
        t.loginPass === cleanPass
    );
    if (team) {
      return { role: 'team', teamId: team.id };
    }

    return null;
  }

  getAdminUsername() {
    return this.state.admin.username;
  }

  updateAdminCredentials(currentPassword, newUsername, newPassword) {
    if (!verifyPassword(String(currentPassword ?? ''), this.state.admin.passwordHash)) {
      return { ok: false, error: 'Current password is incorrect.' };
    }
    const trimmedUser = String(newUsername ?? '').trim();
    if (trimmedUser.length < 2) {
      return { ok: false, error: 'Admin username must be at least 2 characters.' };
    }
    const conflict = this.state.teams.some(
      (t) => t.loginId.toLowerCase() === trimmedUser.toLowerCase()
    );
    if (conflict) {
      return { ok: false, error: 'Username conflicts with an existing team login ID.' };
    }
    this.state.admin.username = trimmedUser;
    if (newPassword && String(newPassword).length > 0) {
      if (String(newPassword).length < 4) {
        return { ok: false, error: 'New password must be at least 4 characters.' };
      }
      this.state.admin.passwordHash = hashPassword(newPassword);
    }
    this._save();
    return { ok: true, username: this.state.admin.username };
  }

  getAllTeamsForAdmin() {
    return this.state.teams.map((t) => ({ ...t }));
  }

  getTeamForClient(teamId) {
    const team = this.state.teams.find((t) => t.id === teamId);
    if (!team) return null;
    return {
      id: team.id,
      name: team.name,
      color: team.color,
      status: team.status,
      attempts: team.attempts,
      lastAttemptAt: team.lastAttemptAt,
      escapedAt: team.escapedAt,
      resetVersion: team.resetVersion
    };
  }

  setTeamCount(count) {
    const parsed = Number.parseInt(count, 10);
    if (Number.isNaN(parsed) || parsed < 1 || parsed > 30) {
      return { ok: false, error: 'Number of teams must be between 1 and 30.' };
    }

    const current = this.state.teams;
    if (parsed === current.length) {
      return { ok: true, teams: this.getAllTeamsForAdmin() };
    }

    if (parsed < current.length) {
      this.state.teams = current.slice(0, parsed);
    } else {
      const next = [...current];
      const existingLoginIds = new Set(next.map((t) => t.loginId.toLowerCase()));
      existingLoginIds.add(this.state.admin.username.toLowerCase());

      for (let i = current.length; i < parsed; i++) {
        const candidate = makeDefaultTeam(i);
        candidate.id = `team-${crypto.randomBytes(4).toString('hex')}`;
        let suffix = i + 1;
        while (existingLoginIds.has(candidate.loginId.toLowerCase())) {
          suffix += 1;
          candidate.loginId = `team${suffix}`;
        }
        existingLoginIds.add(candidate.loginId.toLowerCase());
        next.push(candidate);
      }
      this.state.teams = next;
    }

    this._save();
    return { ok: true, teams: this.getAllTeamsForAdmin() };
  }

  saveTeams(teamsPayload) {
    if (!Array.isArray(teamsPayload) || teamsPayload.length < 1 || teamsPayload.length > 30) {
      return { ok: false, error: 'Teams list must contain between 1 and 30 teams.' };
    }

    const seenLoginIds = new Set([this.state.admin.username.toLowerCase()]);
    const existingById = new Map(this.state.teams.map((t) => [t.id, t]));
    const updated = [];

    for (let i = 0; i < teamsPayload.length; i++) {
      const item = teamsPayload[i] || {};
      const prev = existingById.get(item.id);
      const name = String(item.name ?? '').trim() || `TEAM ${i + 1}`;
      const color = sanitizeColor(item.color, prev ? prev.color : TEAM_COLORS[i % TEAM_COLORS.length]);
      const escapeCodeRaw = String(item.escapeCode ?? '').replace(/\D/g, '');
      if (escapeCodeRaw.length === 0) {
        return { ok: false, error: `Team "${name}" must have a numeric escape code (digits 0-9).` };
      }
      const escapeCode = escapeCodeRaw.slice(0, 12);

      const loginId = String(item.loginId ?? '').trim();
      if (!loginId) {
        return { ok: false, error: `Team "${name}" must have a login ID.` };
      }
      const lowerLogin = loginId.toLowerCase();
      if (seenLoginIds.has(lowerLogin)) {
        return { ok: false, error: `Duplicate login ID "${loginId}". Each team and admin must have a unique login ID.` };
      }
      seenLoginIds.add(lowerLogin);

      const loginPass = String(item.loginPass ?? '').trim();
      if (!loginPass) {
        return { ok: false, error: `Team "${name}" must have a login password.` };
      }

      updated.push({
        id: prev ? prev.id : (item.id || `team-${crypto.randomBytes(4).toString('hex')}`),
        name,
        color,
        escapeCode,
        loginId,
        loginPass,
        status: prev ? prev.status : 'idle',
        attempts: prev ? prev.attempts : 0,
        lastAttemptAt: prev ? prev.lastAttemptAt : null,
        escapedAt: prev ? prev.escapedAt : null,
        resetVersion: prev ? prev.resetVersion : 1
      });
    }

    this.state.teams = updated;
    this._save();
    return { ok: true, teams: this.getAllTeamsForAdmin() };
  }

  submitCodeAttempt(teamId, codeInput) {
    const team = this.state.teams.find((t) => t.id === teamId);
    if (!team) {
      return { ok: false, statusCode: 404, error: 'Team not found.' };
    }

    const entered = String(codeInput ?? '').replace(/\D/g, '');
    if (!entered) {
      return { ok: false, statusCode: 400, error: 'Please enter a code.' };
    }

    const now = new Date().toISOString();
    team.attempts += 1;
    team.lastAttemptAt = now;

    if (entered === team.escapeCode) {
      team.status = 'escaped';
      team.escapedAt = now;
    } else {
      team.status = 'wrong';
      team.escapedAt = null;
    }

    this._save();
    return {
      ok: true,
      correct: team.status === 'escaped',
      team: this.getTeamForClient(team.id)
    };
  }

  resetTeam(teamId) {
    const team = this.state.teams.find((t) => t.id === teamId);
    if (!team) return null;
    team.status = 'idle';
    team.attempts = 0;
    team.lastAttemptAt = null;
    team.escapedAt = null;
    team.resetVersion = (team.resetVersion || 1) + 1;
    this._save();
    return this.getTeamForClient(team.id);
  }

  resetAllTeams() {
    for (const team of this.state.teams) {
      team.status = 'idle';
      team.attempts = 0;
      team.lastAttemptAt = null;
      team.escapedAt = null;
      team.resetVersion = (team.resetVersion || 1) + 1;
    }
    this._save();
    return this.getAllTeamsForAdmin();
  }
}

module.exports = {
  EscapeStore,
  TEAM_COLORS,
  hashPassword,
  verifyPassword
};
