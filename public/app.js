(() => {
  'use strict';

  const DEFAULT_PALETTE = [
    '#FF2424',
    '#0066FF',
    '#FFE600',
    '#00D26A',
    '#FF6B00',
    '#9D4EDD',
    '#FF2E93',
    '#00C2D1'
  ];

  const appEl = document.getElementById('app');

  function createSoundEntry(src) {
    const audio = new Audio(src);
    audio.preload = 'auto';
    return { audio, priming: false };
  }

  const wrongSound = createSoundEntry('/sound-effect/wrong.mp3');
  const correctSound = createSoundEntry('/sound-effect/correct.mp3');
  const allSounds = [wrongSound, correctSound];
  let audioUnlocked = false;

  function unlockAudio() {
    if (audioUnlocked) return;
    audioUnlocked = true;
    for (const entry of allSounds) {
      entry.priming = true;
      try {
        entry.audio.muted = true;
        const playPromise = entry.audio.play();
        if (playPromise && typeof playPromise.then === 'function') {
          playPromise
            .then(() => {
              if (!entry.priming) return;
              entry.priming = false;
              entry.audio.pause();
              entry.audio.currentTime = 0;
              entry.audio.muted = false;
            })
            .catch(() => {
              entry.priming = false;
              entry.audio.muted = false;
            });
        } else {
          entry.priming = false;
          entry.audio.pause();
          entry.audio.currentTime = 0;
          entry.audio.muted = false;
        }
      } catch {
        entry.priming = false;
        entry.audio.muted = false;
      }
    }
  }

  function playSoundEffect(target) {
    try {
      for (const entry of allSounds) {
        if (entry !== target) {
          entry.priming = false;
          entry.audio.pause();
          entry.audio.currentTime = 0;
        }
      }
      target.priming = false;
      target.audio.muted = false;
      target.audio.currentTime = 0;
      const playPromise = target.audio.play();
      if (playPromise && typeof playPromise.catch === 'function') {
        playPromise.catch(() => {});
      }
    } catch {
      // ignore audio errors on unsupported/restricted devices
    }
  }

  function playWrongBuzzer() {
    playSoundEffect(wrongSound);
  }

  function playCorrectBuzzer() {
    playSoundEffect(correctSound);
  }

  const state = {
    view: 'loading', // 'loading' | 'login' | 'team' | 'admin'
    loginError: '',
    loginShowPassword: false,
    loginLoading: false,
    // Team view state
    team: null,
    enteredCode: '',
    submittingAttempt: false,
    shakeCodeBox: false,
    lastResetVersion: null,
    // Admin view state
    adminUsername: '',
    palette: DEFAULT_PALETTE,
    serverTeams: [],
    draftTeams: [],
    dirty: false,
    adminBanner: null, // { type: 'green' | 'red', text: string }
    savingTeams: false,
    teamCountInput: 2,
    showAdminSettings: false,
    settingsError: '',
    // SSE / polling sync
    eventSource: null,
    pollTimer: null,
    realtimeMode: 'sse'
  };

  function escapeHtml(value) {
    return String(value ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;')
      .replace(/'/g, '&#39;');
  }

  function getContrastColor(hex) {
    if (typeof hex !== 'string' || !/^#[0-9A-Fa-f]{6}$/.test(hex)) {
      return '#FFFFFF';
    }
    const r = parseInt(hex.slice(1, 3), 16);
    const g = parseInt(hex.slice(3, 5), 16);
    const b = parseInt(hex.slice(5, 7), 16);
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    return luminance > 0.62 ? '#0A0A0A' : '#FFFFFF';
  }

  async function apiFetch(url, options = {}) {
    const res = await fetch(url, {
      credentials: 'same-origin',
      headers: {
        'Content-Type': 'application/json',
        ...(options.headers || {})
      },
      ...options
    });
    let data = {};
    try {
      data = await res.json();
    } catch {
      data = {};
    }
    if (!res.ok) {
      const err = new Error(data.error || `Request failed (${res.status})`);
      err.status = res.status;
      err.data = data;
      throw err;
    }
    return data;
  }

  function closeSse() {
    if (state.eventSource) {
      state.eventSource.close();
      state.eventSource = null;
    }
    if (state.pollTimer) {
      clearInterval(state.pollTimer);
      state.pollTimer = null;
    }
  }

  function connectSse() {
    closeSse();
    if (state.view !== 'team' && state.view !== 'admin') return;

    if (state.realtimeMode === 'poll') {
      state.pollTimer = setInterval(async () => {
        if (state.view !== 'team' && state.view !== 'admin') {
          closeSse();
          return;
        }
        try {
          const me = await apiFetch('/api/me');
          if (!me.authenticated) {
            closeSse();
            state.view = 'login';
            state.team = null;
            state.enteredCode = '';
            state.loginError = 'TEAM SESSION ENDED BY ADMIN';
            syncBodyState();
            render();
            return;
          }
          if (state.view === 'team' && me.role === 'team' && me.team) {
            const cur = state.team;
            const next = me.team;
            const changed =
              !cur ||
              cur.status !== next.status ||
              cur.resetVersion !== next.resetVersion ||
              cur.name !== next.name ||
              cur.color !== next.color ||
              cur.attempts !== next.attempts;
            if (changed) {
              applyTeamState(next);
            }
          } else if (state.view === 'admin' && me.role === 'admin' && Array.isArray(me.teams)) {
            if (JSON.stringify(state.serverTeams) !== JSON.stringify(me.teams)) {
              mergeServerTeamsIntoAdmin(me.teams);
            }
          }
        } catch {
          // ignore transient poll failures
        }
      }, 2500);
      return;
    }

    const es = new EventSource('/api/events');
    state.eventSource = es;

    es.addEventListener('team_updated', (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload && payload.team && state.view === 'team') {
          applyTeamState(payload.team);
        }
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener('teams_updated', (ev) => {
      try {
        const payload = JSON.parse(ev.data);
        if (payload && Array.isArray(payload.teams) && state.view === 'admin') {
          mergeServerTeamsIntoAdmin(payload.teams);
        }
      } catch {
        // ignore malformed event
      }
    });

    es.addEventListener('session_invalidated', () => {
      closeSse();
      state.view = 'login';
      state.team = null;
      state.enteredCode = '';
      state.loginError = 'TEAM SESSION ENDED BY ADMIN';
      syncBodyState();
      render();
    });
  }

  function applyTeamState(team) {
    const prevResetVersion = state.lastResetVersion;
    state.team = team;
    if (prevResetVersion !== null && team.resetVersion !== prevResetVersion) {
      state.enteredCode = '';
      state.shakeCodeBox = false;
    }
    state.lastResetVersion = team.resetVersion;
    syncBodyState();
    render();
  }

  function mergeServerTeamsIntoAdmin(teams) {
    state.serverTeams = teams;
    if (!state.dirty) {
      state.draftTeams = teams.map((t) => ({ ...t }));
      state.teamCountInput = teams.length;
      render();
      return;
    }
    // Preserve admin's active edits while refreshing status badges and stats
    const serverById = new Map(teams.map((t) => [t.id, t]));
    for (const draft of state.draftTeams) {
      const fresh = serverById.get(draft.id);
      if (fresh) {
        draft.status = fresh.status;
        draft.attempts = fresh.attempts;
        draft.lastAttemptAt = fresh.lastAttemptAt;
        draft.escapedAt = fresh.escapedAt;
        draft.resetVersion = fresh.resetVersion;
      }
    }
    updateAdminLiveIndicators();
  }

  function updateAdminLiveIndicators() {
    const statsEl = document.getElementById('admin-stats-row');
    if (statsEl) {
      statsEl.innerHTML = buildStatsHtml(state.serverTeams);
    }
    for (const serverTeam of state.serverTeams) {
      const badgeEl = document.getElementById(`status-badge-${serverTeam.id}`);
      if (badgeEl) {
        badgeEl.className = `status-badge ${statusBadgeClass(serverTeam.status)}`;
        badgeEl.textContent = formatStatusLabel(serverTeam);
      }
      const metaEl = document.getElementById(`meta-attempts-${serverTeam.id}`);
      if (metaEl) {
        metaEl.textContent = formatAttemptsMeta(serverTeam);
      }
    }
  }

  function syncBodyState() {
    const isWrong = state.view === 'team' && state.team && state.team.status === 'wrong';
    document.body.classList.toggle('state-wrong', Boolean(isWrong));
  }

  function statusBadgeClass(status) {
    if (status === 'escaped') return 'status-escaped';
    if (status === 'wrong') return 'status-wrong';
    return '';
  }

  function formatStatusLabel(team) {
    if (team.status === 'escaped') return 'ESCAPED!';
    if (team.status === 'wrong') return `TRY AGAIN (${team.attempts})`;
    return 'READY';
  }

  function formatAttemptsMeta(team) {
    if (team.status === 'escaped' && team.escapedAt) {
      return `Escaped at ${new Date(team.escapedAt).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' })} • Attempts: ${team.attempts}`;
    }
    return `Attempts: ${team.attempts || 0}`;
  }

  function buildStatsHtml(teams) {
    const total = teams.length;
    const escaped = teams.filter((t) => t.status === 'escaped').length;
    const wrong = teams.filter((t) => t.status === 'wrong').length;
    return `
      <div class="stat-box">
        <div class="stat-num">${total}</div>
        <div class="stat-lbl">Total Teams</div>
      </div>
      <div class="stat-box stat-green">
        <div class="stat-num">${escaped}</div>
        <div class="stat-lbl">Escaped</div>
      </div>
      <div class="stat-box stat-red">
        <div class="stat-num">${wrong}</div>
        <div class="stat-lbl">Wrong Code</div>
      </div>
    `;
  }

  async function bootstrap() {
    try {
      const me = await apiFetch('/api/me');
      if (me.realtimeMode) {
        state.realtimeMode = me.realtimeMode;
      }
      if (!me.authenticated) {
        state.view = 'login';
        syncBodyState();
        render();
        return;
      }
      if (me.role === 'admin') {
        state.view = 'admin';
        state.adminUsername = me.username;
        state.palette = me.palette || DEFAULT_PALETTE;
        state.serverTeams = me.teams || [];
        state.draftTeams = state.serverTeams.map((t) => ({ ...t }));
        state.teamCountInput = state.serverTeams.length;
        state.dirty = false;
        syncBodyState();
        render();
        connectSse();
        return;
      }
      if (me.role === 'team') {
        state.view = 'team';
        state.enteredCode = '';
        state.lastResetVersion = me.team.resetVersion;
        applyTeamState(me.team);
        connectSse();
      }
    } catch {
      state.view = 'login';
      syncBodyState();
      render();
    }
  }

  async function handleLogout() {
    closeSse();
    try {
      await apiFetch('/api/logout', { method: 'POST' });
    } catch {
      // ignore
    }
    state.view = 'login';
    state.team = null;
    state.enteredCode = '';
    state.loginError = '';
    state.dirty = false;
    state.adminBanner = null;
    state.showAdminSettings = false;
    syncBodyState();
    render();
  }

  // ===================== RENDER: LOGIN =====================
  function renderLogin() {
    const errorHtml = state.loginError
      ? `<div class="inline-alert inline-alert-red" role="alert">${escapeHtml(state.loginError)}</div>`
      : '';

    appEl.innerHTML = `
      <main class="login-shell">
        <section class="nb-card login-card" aria-label="Escape Room Login">
          <header class="login-hero">
            <span class="login-kicker"><span class="rec-dot"></span>CONTAINMENT // SECTOR 09</span>
            <h1 class="login-title">LOCKDOWN<br/>TERMINAL</h1>
            <p class="login-subtitle">THE DOOR IS SEALED. ENTER CREDENTIALS TO ACCESS.</p>
          </header>
          <form id="login-form" class="login-body" autocomplete="off">
            ${errorHtml}
            <div>
              <label class="nb-label" for="login-username">Subject / Unit ID</label>
              <input
                id="login-username"
                name="username"
                type="text"
                class="nb-input"
                placeholder="e.g. team1 or admin"
                required
                autocapitalize="none"
                autocorrect="off"
                spellcheck="false"
              />
            </div>
            <div>
              <label class="nb-label" for="login-password">Access Cipher</label>
              <div class="password-wrap">
                <input
                  id="login-password"
                  name="password"
                  type="${state.loginShowPassword ? 'text' : 'password'}"
                  class="nb-input"
                  placeholder="••••••••"
                  required
                />
                <button
                  type="button"
                  id="toggle-pass-btn"
                  class="nb-btn nb-btn-sm"
                  aria-label="Toggle password visibility"
                >
                  ${state.loginShowPassword ? 'HIDE' : 'SHOW'}
                </button>
              </div>
            </div>
            <button
              type="submit"
              class="nb-btn nb-btn-red login-submit"
              ${state.loginLoading ? 'disabled' : ''}
            >
              ${state.loginLoading ? 'DECRYPTING...' : 'BREACH TERMINAL'}
            </button>
            <div class="login-footnote">ALL ATTEMPTS MONITORED // NO EXIT WITHOUT CODE</div>
          </form>
        </section>
      </main>
    `;

    const form = document.getElementById('login-form');
    const toggleBtn = document.getElementById('toggle-pass-btn');
    const userInput = document.getElementById('login-username');
    const passInput = document.getElementById('login-password');

    toggleBtn.addEventListener('click', () => {
      const savedUser = userInput.value;
      const savedPass = passInput.value;
      state.loginShowPassword = !state.loginShowPassword;
      renderLogin();
      document.getElementById('login-username').value = savedUser;
      document.getElementById('login-password').value = savedPass;
    });

    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (state.loginLoading) return;
      const username = userInput.value.trim();
      const password = passInput.value;
      state.loginLoading = true;
      state.loginError = '';
      renderLogin();
      document.getElementById('login-username').value = username;
      document.getElementById('login-password').value = password;

      try {
        const result = await apiFetch('/api/login', {
          method: 'POST',
          body: JSON.stringify({ username, password })
        });
        if (result.realtimeMode) {
          state.realtimeMode = result.realtimeMode;
        }
        state.loginLoading = false;
        if (result.role === 'admin') {
          state.view = 'admin';
          state.adminUsername = result.username;
          state.palette = result.palette || DEFAULT_PALETTE;
          state.serverTeams = result.teams || [];
          state.draftTeams = state.serverTeams.map((t) => ({ ...t }));
          state.teamCountInput = state.serverTeams.length;
          state.dirty = false;
          state.adminBanner = null;
          syncBodyState();
          render();
          connectSse();
        } else if (result.role === 'team') {
          state.view = 'team';
          state.enteredCode = '';
          state.lastResetVersion = result.team.resetVersion;
          applyTeamState(result.team);
          connectSse();
        }
      } catch (err) {
        state.loginLoading = false;
        state.loginError = err.message || 'INVALID CREDENTIALS';
        renderLogin();
        document.getElementById('login-username').value = username;
        document.getElementById('login-password').focus();
      }
    });
  }

  // ===================== RENDER: TEAM ESCAPE TERMINAL =====================
  function renderTeam() {
    const team = state.team;
    if (!team) return;

    const teamBg = team.color || '#FF2424';
    const teamFg = getContrastColor(teamBg);
    const isWrong = team.status === 'wrong';
    const isEscaped = team.status === 'escaped';

    const codeDisplay = state.enteredCode
      ? escapeHtml(state.enteredCode)
      : '<span class="code-placeholder">____</span>';

    const compactClass = state.enteredCode.length > 6 ? ' compact' : '';
    const shakeClass = state.shakeCodeBox ? ' shake' : '';

    const tryAgainHtml = isWrong
      ? `<div id="try-again-banner" class="try-again-banner" role="status">try again</div>`
      : '';

    const escapedOverlayHtml = isEscaped
      ? `
        <div id="escaped-overlay" class="escaped-overlay" role="dialog" aria-modal="true" aria-label="Escape complete">
          <div class="escaped-top-badge">LOCKDOWN DISENGAGED</div>
          <div class="escaped-center">
            <div class="escaped-team-pill" style="background:${escapeHtml(teamBg)};color:${escapeHtml(teamFg)};">
              ${escapeHtml(team.name)}
            </div>
            <h1 class="escaped-heading">You have escaped</h1>
            <p class="escaped-sub">CODE ACCEPTED // DOOR UNLOCKED</p>
          </div>
          <div class="escaped-footer">
            <button type="button" id="escaped-logout-btn" class="nb-btn nb-btn-black nb-btn-sm">
              LOGOUT
            </button>
          </div>
        </div>
      `
      : '';

    appEl.innerHTML = `
      <main class="team-shell">
        <header class="team-topbar">
          <div class="team-identity" style="background:${escapeHtml(teamBg)};color:${escapeHtml(teamFg)};">
            <span class="team-name-text">${escapeHtml(team.name)}</span>
            <span class="team-tag">${isWrong ? 'ALERT' : 'SEALED'}</span>
          </div>
          <button type="button" id="team-logout-btn" class="nb-btn nb-btn-black team-logout-btn">
            EXIT
          </button>
        </header>

        <section class="terminal-panel" aria-label="Escape Code Keypad">
          <div class="terminal-status-strip">
            <span><span class="rec-dot"></span>${isWrong ? 'BREACH DENIED' : 'LOCKED // OVERRIDE'}</span>
            <span>KEYPAD ACTIVE</span>
          </div>
          <div class="code-display-wrap">
            <div
              id="code-box"
              class="code-box${compactClass}${shakeClass}"
              aria-live="polite"
              aria-label="Entered code"
            >
              ${codeDisplay}
            </div>
            ${tryAgainHtml}
          </div>

          <div class="keypad-grid" role="group" aria-label="Numeric Keypad">
            ${['1', '2', '3', '4', '5', '6', '7', '8', '9']
              .map(
                (digit) => `
              <button type="button" class="key-btn" data-key="${digit}">${digit}</button>
            `
              )
              .join('')}
            <button type="button" class="key-btn key-btn-action key-btn-clear" data-action="clear">CLR</button>
            <button type="button" class="key-btn" data-key="0">0</button>
            <button type="button" class="key-btn key-btn-action" data-action="backspace" aria-label="Backspace">⌫</button>
          </div>

          <button
            type="button"
            id="submit-code-btn"
            class="key-enter-btn"
            style="${!isWrong ? `background:${escapeHtml(teamBg)};color:${escapeHtml(teamFg)};` : ''}"
            ${state.submittingAttempt ? 'disabled' : ''}
          >
            ${state.submittingAttempt ? 'CHECKING...' : 'ENTER CODE'}
          </button>
        </section>
      </main>
      ${escapedOverlayHtml}
    `;

    document.getElementById('team-logout-btn').addEventListener('click', handleLogout);

    const escapedLogoutBtn = document.getElementById('escaped-logout-btn');
    if (escapedLogoutBtn) {
      escapedLogoutBtn.addEventListener('click', handleLogout);
    }

    const keypadBtns = appEl.querySelectorAll('.key-btn');
    for (const btn of keypadBtns) {
      btn.addEventListener('click', () => {
        if (state.submittingAttempt || isEscaped) return;
        unlockAudio();
        const digit = btn.getAttribute('data-key');
        const action = btn.getAttribute('data-action');
        if (digit !== null) {
          appendDigit(digit);
        } else if (action === 'clear') {
          clearEnteredCode();
        } else if (action === 'backspace') {
          backspaceDigit();
        }
      });
    }

    document.getElementById('submit-code-btn').addEventListener('click', submitAttempt);
  }

  function appendDigit(digit) {
    if (state.enteredCode.length >= 12) return;
    state.enteredCode += digit;
    state.shakeCodeBox = false;
    updateCodeBoxDom();
  }

  function backspaceDigit() {
    if (!state.enteredCode) return;
    state.enteredCode = state.enteredCode.slice(0, -1);
    updateCodeBoxDom();
  }

  function clearEnteredCode() {
    state.enteredCode = '';
    updateCodeBoxDom();
  }

  function updateCodeBoxDom() {
    const box = document.getElementById('code-box');
    if (!box) return;
    box.classList.toggle('compact', state.enteredCode.length > 6);
    box.classList.remove('shake');
    box.innerHTML = state.enteredCode
      ? escapeHtml(state.enteredCode)
      : '<span class="code-placeholder">____</span>';
  }

  async function submitAttempt() {
    if (state.submittingAttempt) return;
    if (!state.team || state.team.status === 'escaped') return;
    unlockAudio();
    if (!state.enteredCode) {
      state.shakeCodeBox = true;
      renderTeam();
      setTimeout(() => {
        state.shakeCodeBox = false;
      }, 320);
      return;
    }

    state.submittingAttempt = true;
    renderTeam();

    try {
      const result = await apiFetch('/api/team/attempt', {
        method: 'POST',
        body: JSON.stringify({ code: state.enteredCode })
      });
      state.submittingAttempt = false;
      if (result.correct) {
        playCorrectBuzzer();
        state.enteredCode = '';
        state.shakeCodeBox = false;
      } else {
        playWrongBuzzer();
        state.enteredCode = '';
        state.shakeCodeBox = true;
        setTimeout(() => {
          state.shakeCodeBox = false;
        }, 320);
      }
      applyTeamState(result.team);
    } catch {
      state.submittingAttempt = false;
      renderTeam();
    }
  }

  // ===================== RENDER: ADMIN ACCESS PAGE =====================
  function renderAdmin() {
    const bannerHtml = state.adminBanner
      ? `<div class="inline-alert ${state.adminBanner.type === 'green' ? 'inline-alert-green' : 'inline-alert-red'}" role="status">${escapeHtml(state.adminBanner.text)}</div>`
      : '';

    const saveBarHtml = state.dirty
      ? `
        <div class="save-bar" role="region" aria-label="Unsaved changes">
          <span class="save-bar-status">UNSAVED TEAM CONFIGURATION CHANGES</span>
          <button type="button" id="save-all-sticky-btn" class="nb-btn nb-btn-black" ${state.savingTeams ? 'disabled' : ''}>
            ${state.savingTeams ? 'SAVING...' : 'SAVE ALL TEAMS'}
          </button>
        </div>
      `
      : '';

    const teamCardsHtml = state.draftTeams
      .map((team, idx) => {
        const bg = team.color || '#FF2424';
        const fg = getContrastColor(bg);
        const swatchesHtml = state.palette
          .map(
            (swatch) => `
              <button
                type="button"
                class="color-swatch ${bg.toUpperCase() === swatch.toUpperCase() ? 'selected' : ''}"
                style="background:${escapeHtml(swatch)};"
                data-team-idx="${idx}"
                data-swatch="${escapeHtml(swatch)}"
                aria-label="Choose color ${escapeHtml(swatch)}"
              ></button>
            `
          )
          .join('');

        return `
          <article class="nb-card team-config-card" data-team-id="${escapeHtml(team.id)}">
            <div class="team-config-header" style="background:${escapeHtml(bg)};color:${escapeHtml(fg)};">
              <span class="team-config-title">#${idx + 1} // ${escapeHtml(team.name || `TEAM ${idx + 1}`)}</span>
              <span id="status-badge-${escapeHtml(team.id)}" class="status-badge ${statusBadgeClass(team.status)}">
                ${escapeHtml(formatStatusLabel(team))}
              </span>
            </div>

            <div class="team-config-body">
              <div class="field-row-2">
                <div>
                  <label class="nb-label" for="team-name-${idx}">Team Name</label>
                  <input
                    id="team-name-${idx}"
                    type="text"
                    class="nb-input"
                    data-field="name"
                    data-idx="${idx}"
                    value="${escapeHtml(team.name)}"
                    maxlength="40"
                  />
                </div>
                <div>
                  <label class="nb-label" for="team-code-${idx}">Escape Code (0-9)</label>
                  <input
                    id="team-code-${idx}"
                    type="text"
                    inputmode="numeric"
                    class="nb-input"
                    data-field="escapeCode"
                    data-idx="${idx}"
                    value="${escapeHtml(team.escapeCode)}"
                    maxlength="12"
                    placeholder="e.g. 4829"
                  />
                </div>
              </div>

              <div>
                <label class="nb-label">Team Colour</label>
                <div class="color-picker-row">
                  ${swatchesHtml}
                  <input
                    type="color"
                    class="color-native-input"
                    data-field="color"
                    data-idx="${idx}"
                    value="${escapeHtml(bg)}"
                    aria-label="Custom colour picker for ${escapeHtml(team.name)}"
                  />
                  <span class="color-hex-tag">${escapeHtml(bg)}</span>
                </div>
              </div>

              <div class="field-row-2">
                <div>
                  <label class="nb-label" for="team-login-${idx}">Team Login ID</label>
                  <input
                    id="team-login-${idx}"
                    type="text"
                    class="nb-input"
                    data-field="loginId"
                    data-idx="${idx}"
                    value="${escapeHtml(team.loginId)}"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                  />
                </div>
                <div>
                  <label class="nb-label" for="team-pass-${idx}">Team Password</label>
                  <input
                    id="team-pass-${idx}"
                    type="text"
                    class="nb-input"
                    data-field="loginPass"
                    data-idx="${idx}"
                    value="${escapeHtml(team.loginPass)}"
                    autocapitalize="none"
                    autocorrect="off"
                    spellcheck="false"
                  />
                </div>
              </div>
            </div>

            <footer class="team-card-footer">
              <span id="meta-attempts-${escapeHtml(team.id)}" class="meta-text">
                ${escapeHtml(formatAttemptsMeta(team))}
              </span>
              <div style="display:flex;gap:8px;flex-wrap:wrap;">
                <button type="button" class="nb-btn nb-btn-sm copy-creds-btn" data-idx="${idx}">
                  COPY LOGIN
                </button>
                <button type="button" class="nb-btn nb-btn-red nb-btn-sm reset-team-btn" data-team-id="${escapeHtml(team.id)}">
                  RESET TEAM
                </button>
              </div>
            </footer>
          </article>
        `;
      })
      .join('');

    const settingsModalHtml = state.showAdminSettings
      ? `
        <div class="modal-backdrop" role="dialog" aria-modal="true" aria-label="Admin credentials">
          <div class="nb-card modal-card">
            <div class="nb-stripe-red">ADMIN CREDENTIALS</div>
            <form id="admin-settings-form" class="modal-body">
              ${state.settingsError ? `<div class="inline-alert inline-alert-red">${escapeHtml(state.settingsError)}</div>` : ''}
              <div>
                <label class="nb-label" for="adm-cur-pass">Current Password</label>
                <input id="adm-cur-pass" type="password" class="nb-input" required />
              </div>
              <div>
                <label class="nb-label" for="adm-new-user">Admin Username</label>
                <input id="adm-new-user" type="text" class="nb-input" value="${escapeHtml(state.adminUsername)}" required />
              </div>
              <div>
                <label class="nb-label" for="adm-new-pass">New Password (leave blank to keep)</label>
                <input id="adm-new-pass" type="password" class="nb-input" placeholder="Min 4 characters" />
              </div>
              <div class="modal-actions">
                <button type="button" id="close-settings-btn" class="nb-btn">CANCEL</button>
                <button type="submit" class="nb-btn nb-btn-red">UPDATE</button>
              </div>
            </form>
          </div>
        </div>
      `
      : '';

    appEl.innerHTML = `
      <main class="admin-shell">
        <header class="admin-header">
          <div class="admin-title-group">
            <h1>ADMIN ACCESS // GAME MASTER</h1>
            <p>SIGNED IN AS ${escapeHtml(state.adminUsername)} • LIVE SYNC ACTIVE</p>
          </div>
          <div class="admin-header-actions">
            <button type="button" id="admin-settings-btn" class="nb-btn nb-btn-sm">CREDENTIALS</button>
            <button type="button" id="reset-all-btn" class="nb-btn nb-btn-yellow nb-btn-sm">RESET ALL TEAMS</button>
            <button type="button" id="admin-logout-btn" class="nb-btn nb-btn-black nb-btn-sm">LOGOUT</button>
          </div>
        </header>

        ${bannerHtml}
        ${saveBarHtml}

        <section class="admin-controls-grid">
          <div class="nb-card control-card">
            <h2 class="control-card-title">
              <span>NUMBER OF TEAMS</span>
              <button type="button" id="save-all-top-btn" class="nb-btn nb-btn-red nb-btn-sm" ${state.savingTeams ? 'disabled' : ''}>
                ${state.savingTeams ? 'SAVING...' : 'SAVE TEAMS'}
              </button>
            </h2>
            <div class="count-stepper">
              <button type="button" id="count-dec-btn" class="nb-btn" aria-label="Decrease teams">-</button>
              <input
                id="team-count-input"
                type="number"
                min="1"
                max="30"
                class="nb-input"
                value="${escapeHtml(state.teamCountInput)}"
              />
              <button type="button" id="count-inc-btn" class="nb-btn" aria-label="Increase teams">+</button>
              <button type="button" id="apply-count-btn" class="nb-btn nb-btn-black">APPLY</button>
            </div>
          </div>

          <div class="nb-card control-card">
            <h2 class="control-card-title">LIVE ROOM STATUS</h2>
            <div id="admin-stats-row" class="stats-row">
              ${buildStatsHtml(state.serverTeams)}
            </div>
          </div>
        </section>

        <section class="teams-grid" aria-label="Team Configurations">
          ${teamCardsHtml}
        </section>
      </main>
      ${settingsModalHtml}
    `;

    wireAdminEvents();
  }

  function wireAdminEvents() {
    document.getElementById('admin-logout-btn').addEventListener('click', handleLogout);

    document.getElementById('admin-settings-btn').addEventListener('click', () => {
      state.showAdminSettings = true;
      state.settingsError = '';
      renderAdmin();
    });

    const closeSettingsBtn = document.getElementById('close-settings-btn');
    if (closeSettingsBtn) {
      closeSettingsBtn.addEventListener('click', () => {
        state.showAdminSettings = false;
        renderAdmin();
      });
    }

    const settingsForm = document.getElementById('admin-settings-form');
    if (settingsForm) {
      settingsForm.addEventListener('submit', async (e) => {
        e.preventDefault();
        const currentPassword = document.getElementById('adm-cur-pass').value;
        const newUsername = document.getElementById('adm-new-user').value.trim();
        const newPassword = document.getElementById('adm-new-pass').value;
        try {
          const res = await apiFetch('/api/admin/credentials', {
            method: 'PUT',
            body: JSON.stringify({ currentPassword, newUsername, newPassword })
          });
          state.adminUsername = res.username;
          state.showAdminSettings = false;
          state.adminBanner = { type: 'green', text: 'ADMIN CREDENTIALS UPDATED' };
          renderAdmin();
        } catch (err) {
          state.settingsError = err.message || 'Failed to update credentials';
          renderAdmin();
        }
      });
    }

    const countInput = document.getElementById('team-count-input');
    document.getElementById('count-dec-btn').addEventListener('click', () => {
      const val = Math.max(1, (parseInt(countInput.value, 10) || 1) - 1);
      countInput.value = val;
      state.teamCountInput = val;
    });
    document.getElementById('count-inc-btn').addEventListener('click', () => {
      const val = Math.min(30, (parseInt(countInput.value, 10) || 1) + 1);
      countInput.value = val;
      state.teamCountInput = val;
    });
    document.getElementById('apply-count-btn').addEventListener('click', async () => {
      const count = parseInt(countInput.value, 10);
      if (Number.isNaN(count) || count < 1 || count > 30) {
        state.adminBanner = { type: 'red', text: 'TEAM COUNT MUST BE BETWEEN 1 AND 30' };
        renderAdmin();
        return;
      }
      try {
        if (state.dirty) {
          await apiFetch('/api/admin/teams', {
            method: 'PUT',
            body: JSON.stringify({ teams: state.draftTeams })
          });
        }
        const res = await apiFetch('/api/admin/count', {
          method: 'PUT',
          body: JSON.stringify({ count })
        });
        state.serverTeams = res.teams;
        state.draftTeams = res.teams.map((t) => ({ ...t }));
        state.teamCountInput = res.teams.length;
        state.dirty = false;
        state.adminBanner = { type: 'green', text: `TEAM COUNT SET TO ${res.teams.length}` };
        renderAdmin();
      } catch (err) {
        state.adminBanner = { type: 'red', text: err.message };
        renderAdmin();
      }
    });

    const saveTopBtn = document.getElementById('save-all-top-btn');
    const saveStickyBtn = document.getElementById('save-all-sticky-btn');
    if (saveTopBtn) saveTopBtn.addEventListener('click', saveAllTeams);
    if (saveStickyBtn) saveStickyBtn.addEventListener('click', saveAllTeams);

    document.getElementById('reset-all-btn').addEventListener('click', async () => {
      try {
        const res = await apiFetch('/api/admin/reset-all', { method: 'POST' });
        state.serverTeams = res.teams;
        if (!state.dirty) {
          state.draftTeams = res.teams.map((t) => ({ ...t }));
        } else {
          mergeServerTeamsIntoAdmin(res.teams);
        }
        state.adminBanner = { type: 'green', text: 'ALL TEAMS RESET TO NEW' };
        renderAdmin();
      } catch (err) {
        state.adminBanner = { type: 'red', text: err.message };
        renderAdmin();
      }
    });

    for (const input of appEl.querySelectorAll('[data-field][data-idx]')) {
      input.addEventListener('input', (e) => {
        const idx = parseInt(e.target.getAttribute('data-idx'), 10);
        const field = e.target.getAttribute('data-field');
        if (!state.draftTeams[idx]) return;
        let val = e.target.value;
        if (field === 'escapeCode') {
          val = val.replace(/\D/g, '').slice(0, 12);
          e.target.value = val;
        }
        state.draftTeams[idx][field] = val;
        markDirty();
        if (field === 'color') {
          const card = e.target.closest('.team-config-card');
          if (card) {
            const header = card.querySelector('.team-config-header');
            if (header) {
              header.style.background = val;
              header.style.color = getContrastColor(val);
            }
            const hexTag = card.querySelector('.color-hex-tag');
            if (hexTag) hexTag.textContent = val.toUpperCase();
            for (const sw of card.querySelectorAll('.color-swatch')) {
              const swHex = sw.getAttribute('data-swatch') || '';
              sw.classList.toggle('selected', swHex.toUpperCase() === val.toUpperCase());
            }
          }
        } else if (field === 'name') {
          const card = e.target.closest('.team-config-card');
          const titleEl = card && card.querySelector('.team-config-title');
          if (titleEl) titleEl.textContent = `#${idx + 1} // ${val || `TEAM ${idx + 1}`}`;
        }
      });
    }

    for (const swatch of appEl.querySelectorAll('.color-swatch[data-team-idx]')) {
      swatch.addEventListener('click', () => {
        const idx = parseInt(swatch.getAttribute('data-team-idx'), 10);
        const hex = swatch.getAttribute('data-swatch');
        if (!state.draftTeams[idx]) return;
        state.draftTeams[idx].color = hex;
        state.dirty = true;
        renderAdmin();
      });
    }

    for (const btn of appEl.querySelectorAll('.reset-team-btn[data-team-id]')) {
      btn.addEventListener('click', async () => {
        const teamId = btn.getAttribute('data-team-id');
        try {
          const res = await apiFetch(`/api/admin/teams/${encodeURIComponent(teamId)}/reset`, {
            method: 'POST'
          });
          state.serverTeams = res.teams;
          mergeServerTeamsIntoAdmin(res.teams);
          state.adminBanner = { type: 'green', text: `RESET ${res.team.name} BACK TO NEW` };
          renderAdmin();
        } catch (err) {
          state.adminBanner = { type: 'red', text: err.message };
          renderAdmin();
        }
      });
    }

    for (const btn of appEl.querySelectorAll('.copy-creds-btn[data-idx]')) {
      btn.addEventListener('click', async () => {
        const idx = parseInt(btn.getAttribute('data-idx'), 10);
        const team = state.draftTeams[idx];
        if (!team) return;
        const text = `Team: ${team.name}\nUsername: ${team.loginId}\nPassword: ${team.loginPass}`;
        try {
          await navigator.clipboard.writeText(text);
          const orig = btn.textContent;
          btn.textContent = 'COPIED!';
          setTimeout(() => {
            btn.textContent = orig;
          }, 1200);
        } catch {
          state.adminBanner = { type: 'green', text: `${team.name} -> ID: ${team.loginId} | PASS: ${team.loginPass}` };
          renderAdmin();
        }
      });
    }
  }

  function markDirty() {
    if (!state.dirty) {
      state.dirty = true;
      // Inject sticky save bar if not already visible without re-rendering inputs
      const shell = appEl.querySelector('.admin-shell');
      const controls = appEl.querySelector('.admin-controls-grid');
      if (shell && controls && !appEl.querySelector('.save-bar')) {
        const bar = document.createElement('div');
        bar.className = 'save-bar';
        bar.setAttribute('role', 'region');
        bar.setAttribute('aria-label', 'Unsaved changes');
        bar.innerHTML = `
          <span class="save-bar-status">UNSAVED TEAM CONFIGURATION CHANGES</span>
          <button type="button" id="save-all-sticky-btn" class="nb-btn nb-btn-black">SAVE ALL TEAMS</button>
        `;
        shell.insertBefore(bar, controls);
        bar.querySelector('#save-all-sticky-btn').addEventListener('click', saveAllTeams);
      }
    }
  }

  async function saveAllTeams() {
    if (state.savingTeams) return;
    state.savingTeams = true;
    state.adminBanner = null;
    renderAdmin();

    try {
      const res = await apiFetch('/api/admin/teams', {
        method: 'PUT',
        body: JSON.stringify({ teams: state.draftTeams })
      });
      state.savingTeams = false;
      state.serverTeams = res.teams;
      state.draftTeams = res.teams.map((t) => ({ ...t }));
      state.dirty = false;
      state.adminBanner = { type: 'green', text: 'ALL TEAM CONFIGURATIONS SAVED' };
      renderAdmin();
    } catch (err) {
      state.savingTeams = false;
      state.adminBanner = { type: 'red', text: err.message || 'FAILED TO SAVE TEAMS' };
      renderAdmin();
    }
  }

  // Physical keyboard support on Team view for convenience
  document.addEventListener('keydown', (e) => {
    if (state.view !== 'team' || !state.team || state.team.status === 'escaped') return;
    if (e.target && (e.target.tagName === 'INPUT' || e.target.tagName === 'TEXTAREA')) return;
    if (/^[0-9]$/.test(e.key)) {
      e.preventDefault();
      appendDigit(e.key);
    } else if (e.key === 'Backspace') {
      e.preventDefault();
      backspaceDigit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      clearEnteredCode();
    } else if (e.key === 'Enter') {
      e.preventDefault();
      submitAttempt();
    }
  });

  function render() {
    if (state.view === 'login') {
      renderLogin();
    } else if (state.view === 'team') {
      renderTeam();
    } else if (state.view === 'admin') {
      renderAdmin();
    }
  }

  bootstrap();
})();
