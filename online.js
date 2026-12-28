/* YT Showdown — Real Online Multiplayer (WebSocket Relay + PeerJS WebRTC Fallback) */
(function () {
  'use strict';

  if (window.__ytOnline && window.__ytOnline.__initialized) return;

  var ROOM_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var PEER_PREFIX = 'ytshowdown-room-';
  var SNAP_INTERVAL_MS = 33; // ~30 Hz authoritative snapshots
  var PEER_CONNECT_TIMEOUT_MS = 12000;
  var WS_PROBE_TIMEOUT_MS = 1500;
  var ICE_CONFIG = {
    iceServers: [
      { urls: 'stun:stun.l.google.com:19302' },
      { urls: 'stun:stun1.l.google.com:19302' }
    ]
  };

  var wsAvailableCache = null; // null | true | false

  var state = {
    open: false,
    tab: 'create', // 'create' | 'join'
    role: null, // 'host' | 'guest' | null
    transport: null, // 'ws' | 'peerjs' | null
    code: '',
    status: 'idle', // 'idle' | 'creating' | 'waiting' | 'connecting' | 'connected' | 'error' | 'disconnected'
    statusText: '',
    p1Id: 0,
    p2Id: 1,
    bestOf: 3,
    stageId: 'comedy',
    hostReady: false,
    guestReady: false,
    localFightersLoading: false,
    remoteFightersLoading: false,
    matchActive: false,
    matchId: 0,
    lastKoKey: '',
    // PeerJS state
    peer: null,
    conn: null,
    peerConnectTimer: null,
    // WebSocket state
    ws: null,
    wsRoomOpen: false,
    wsPeerConnected: false,
    // Timers
    snapTimer: null,
    readyPollTimer: null,
    // Input state
    guestHold: { left: false, right: false, jump: false, crouchBlock: false },
    heldKeys: new Set(),
    portraits: {},
    roster: []
  };

  var ui = {};

  function getApi() {
    return window.__ytOnlineApi || null;
  }

  function genCode() {
    var out = '';
    for (var i = 0; i < 4; i++) {
      out += ROOM_CHARS[Math.floor(Math.random() * ROOM_CHARS.length)];
    }
    return out;
  }

  function normCode(raw) {
    return String(raw || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 4);
  }

  function getWsUrl() {
    var proto = window.location.protocol === 'https:' ? 'wss:' : 'ws:';
    return proto + '//' + window.location.host + '/ws';
  }

  function probeWsAvailability() {
    if (wsAvailableCache !== null) {
      return Promise.resolve(wsAvailableCache);
    }
    if (window.location.protocol !== 'http:' && window.location.protocol !== 'https:') {
      wsAvailableCache = false;
      return Promise.resolve(false);
    }
    var ctrl = typeof AbortController === 'function' ? new AbortController() : null;
    var timer = setTimeout(function () {
      try { if (ctrl) ctrl.abort(); } catch (e) {}
    }, WS_PROBE_TIMEOUT_MS);

    return fetch('/api/online-status', {
      cache: 'no-store',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (res) {
      clearTimeout(timer);
      if (!res.ok) return false;
      return res.json().then(function (j) {
        return !!(j && j.ok && j.transport === 'ws');
      }).catch(function () { return false; });
    }).catch(function () {
      clearTimeout(timer);
      return false;
    }).then(function (ok) {
      wsAvailableCache = ok;
      return ok;
    });
  }

  function waitForPeerLib(timeoutMs) {
    return new Promise(function (resolve, reject) {
      if (typeof window.Peer === 'function') return resolve(window.Peer);
      var start = Date.now();
      var iv = setInterval(function () {
        if (typeof window.Peer === 'function') {
          clearInterval(iv);
          resolve(window.Peer);
        } else if (Date.now() - start > (timeoutMs || 8000)) {
          clearInterval(iv);
          reject(new Error('PeerJS library failed to load. Check your internet connection.'));
        }
      }, 120);
    });
  }

  function injectStyles() {
    if (document.getElementById('yt-online-style')) return;
    var s = document.createElement('style');
    s.id = 'yt-online-style';
    s.textContent = [
      '#yt-online-overlay{position:fixed;inset:0;z-index:9999;display:none;align-items:center;justify-content:center;background:rgba(4,7,18,.86);font-family:"Barlow Condensed","Rajdhani",system-ui,sans-serif;color:#f8fafc;padding:14px;}',
      '#yt-online-overlay.is-open{display:flex;}',
      '.yto-card{width:min(760px,96vw);max-height:92vh;overflow:auto;background:linear-gradient(160deg,rgba(15,23,42,.98),rgba(9,13,26,.98));border:2px solid rgba(251,191,36,.55);border-radius:16px;padding:16px 18px;box-shadow:0 24px 64px rgba(0,0,0,.68),0 0 36px rgba(56,189,248,.16);}',
      '.yto-head{display:flex;align-items:center;justify-content:space-between;gap:10px;margin-bottom:12px;}',
      '.yto-title{margin:0;font-size:26px;font-weight:900;font-style:italic;letter-spacing:.06em;color:#fde68a;text-shadow:0 2px 12px rgba(251,191,36,.4);}',
      '.yto-close{background:rgba(255,255,255,.08);color:#e2e8f0;border:1.5px solid rgba(255,255,255,.2);border-radius:8px;padding:5px 12px;font-weight:800;font-size:13px;cursor:pointer;letter-spacing:.06em;}',
      '.yto-close:hover{background:rgba(239,68,68,.3);border-color:rgba(248,113,113,.6);}',
      '.yto-tabs{display:grid;grid-template-columns:1fr 1fr;gap:8px;margin-bottom:12px;}',
      '.yto-tab{padding:9px 10px;border-radius:10px;border:1.5px solid rgba(148,163,184,.28);background:rgba(15,23,42,.7);color:#cbd5e1;font-weight:900;font-size:15px;letter-spacing:.06em;cursor:pointer;}',
      '.yto-tab.active{background:linear-gradient(135deg,rgba(245,158,11,.26),rgba(56,189,248,.22));border-color:#facc15;color:#fff;}',
      '.yto-bar{display:flex;flex-wrap:wrap;align-items:center;justify-content:space-between;gap:10px;padding:10px 12px;border-radius:12px;background:rgba(0,0,0,.42);border:1.5px solid rgba(56,189,248,.32);margin-bottom:10px;}',
      '.yto-code{font-size:32px;font-weight:900;letter-spacing:.28em;color:#fde68a;font-variant-numeric:tabular-nums;}',
      '.yto-input{flex:1;min-width:130px;padding:9px 12px;border-radius:9px;border:1.5px solid rgba(56,189,248,.55);background:rgba(0,0,0,.6);color:#fff;font-size:20px;font-weight:900;letter-spacing:.24em;text-transform:uppercase;text-align:center;}',
      '.yto-btn{border:none;border-radius:9px;padding:9px 14px;font-weight:900;font-size:14px;letter-spacing:.07em;cursor:pointer;transition:transform .08s,opacity .15s;}',
      '.yto-btn:active{transform:scale(.97);}',
      '.yto-btn:disabled{opacity:.48;cursor:not-allowed;}',
      '.yto-btn-gold{background:linear-gradient(180deg,#fde047,#f59e0b);color:#111827;}',
      '.yto-btn-cyan{background:linear-gradient(180deg,#38bdf8,#0284c7);color:#082f49;}',
      '.yto-btn-ghost{background:rgba(255,255,255,.1);color:#f8fafc;border:1px solid rgba(255,255,255,.22);}',
      '.yto-status{font-size:14px;font-weight:800;letter-spacing:.05em;padding:7px 10px;border-radius:8px;background:rgba(15,23,42,.78);border-left:4px solid #38bdf8;margin-bottom:10px;color:#e2e8f0;}',
      '.yto-status.ok{border-left-color:#22c55e;color:#bbf7d0;}',
      '.yto-status.err{border-left-color:#ef4444;color:#fecaca;}',
      '.yto-status.warn{border-left-color:#facc15;color:#fef08a;}',
      '.yto-meta{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:8px;margin-bottom:8px;font-size:13px;font-weight:800;color:#94a3b8;}',
      '.yto-grid{display:grid;grid-template-columns:repeat(auto-fill,minmax(78px,1fr));gap:6px;max-height:220px;overflow-y:auto;padding:4px;border-radius:10px;background:rgba(0,0,0,.35);border:1px solid rgba(148,163,184,.2);margin-bottom:12px;}',
      '.yto-tile{position:relative;display:flex;flex-direction:column;align-items:center;gap:3px;padding:5px 4px;border-radius:8px;border:1.5px solid rgba(148,163,184,.25);background:rgba(15,23,42,.75);color:#f8fafc;cursor:pointer;font-size:10px;font-weight:800;}',
      '.yto-tile img{width:46px;height:46px;object-fit:cover;border-radius:6px;background:#0f172a;}',
      '.yto-tile span{max-width:100%;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;}',
      '.yto-tile.is-p1{border-color:#facc15;box-shadow:0 0 12px rgba(250,204,21,.45);}',
      '.yto-tile.is-p2{border-color:#38bdf8;box-shadow:0 0 12px rgba(56,189,248,.45);}',
      '.yto-badge{position:absolute;top:2px;left:2px;padding:1px 4px;border-radius:4px;font-size:9px;font-weight:900;background:#facc15;color:#111827;}',
      '.yto-badge.p2{left:auto;right:2px;background:#38bdf8;color:#082f49;}',
      '.yto-foot{display:flex;align-items:center;justify-content:space-between;flex-wrap:wrap;gap:10px;}',
      '.yto-bo{display:flex;gap:4px;}',
      '.yto-bo button{padding:5px 9px;border-radius:7px;border:1px solid rgba(148,163,184,.35);background:rgba(15,23,42,.7);color:#cbd5e1;font-size:12px;font-weight:900;cursor:pointer;}',
      '.yto-bo button.active{background:#facc15;color:#111827;border-color:#facc15;}',
      '.yto-ready{min-width:190px;padding:11px 18px;font-size:17px;}',
      '#yt-online-hud{position:fixed;top:96px;right:14px;z-index:9990;display:none;align-items:center;gap:8px;padding:6px 11px;border-radius:10px;background:rgba(9,13,26,.9);border:1.5px solid rgba(56,189,248,.6);color:#f8fafc;font-family:"Barlow Condensed",system-ui,sans-serif;font-weight:900;font-size:13px;letter-spacing:.06em;box-shadow:0 6px 20px rgba(0,0,0,.45);}',
      '#yt-online-hud.is-show{display:flex;}',
      '#yt-online-hud button{border:none;border-radius:6px;padding:3px 9px;background:#ef4444;color:#fff;font-weight:900;font-size:11px;cursor:pointer;letter-spacing:.06em;}',
      '#yt-online-guest-hint{position:fixed;bottom:48px;left:50%;transform:translateX(-50%);z-index:9989;display:none;padding:4px 12px;border-radius:8px;background:rgba(9,13,26,.88);border:1px solid rgba(56,189,248,.5);color:#bae6fd;font-family:"Barlow Condensed",system-ui,sans-serif;font-size:11px;font-weight:800;letter-spacing:.06em;pointer-events:none;white-space:nowrap;}',
      '#yt-online-guest-hint.is-show{display:block;}'
    ].join('\n');
    document.head.appendChild(s);
  }

  function buildUI() {
    if (ui.overlay) return;
    injectStyles();

    var ov = document.createElement('div');
    ov.id = 'yt-online-overlay';
    ov.setAttribute('role', 'dialog');
    ov.setAttribute('aria-modal', 'true');
    ov.setAttribute('aria-label', 'Online Multiplayer Lobby');

    ov.innerHTML = [
      '<div class="yto-card">',
      '  <div class="yto-head">',
      '    <h2 class="yto-title">PLAY WITH A FRIEND</h2>',
      '    <button type="button" class="yto-close" id="yto-close">CLOSE</button>',
      '  </div>',
      '  <div class="yto-tabs">',
      '    <button type="button" class="yto-tab active" id="yto-tab-create">CREATE ROOM</button>',
      '    <button type="button" class="yto-tab" id="yto-tab-join">JOIN ROOM</button>',
      '  </div>',
      '  <div class="yto-bar" id="yto-create-bar">',
      '    <div>',
      '      <div style="font-size:11px;font-weight:800;color:#94a3b8;letter-spacing:.1em;">ROOM CODE</div>',
      '      <div class="yto-code" id="yto-code">----</div>',
      '    </div>',
      '    <div style="display:flex;gap:6px;flex-wrap:wrap;">',
      '      <button type="button" class="yto-btn yto-btn-ghost" id="yto-copy-code">COPY CODE</button>',
      '      <button type="button" class="yto-btn yto-btn-cyan" id="yto-copy-link">COPY LINK</button>',
      '      <button type="button" class="yto-btn yto-btn-gold" id="yto-new-room">NEW CODE</button>',
      '    </div>',
      '  </div>',
      '  <div class="yto-bar" id="yto-join-bar" style="display:none;">',
      '    <input type="text" maxlength="4" class="yto-input" id="yto-join-input" placeholder="CODE" autocomplete="off" />',
      '    <button type="button" class="yto-btn yto-btn-cyan" id="yto-join-btn">JOIN ROOM</button>',
      '  </div>',
      '  <div class="yto-status" id="yto-status">Ready to host or join a live room.</div>',
      '  <div class="yto-meta">',
      '    <span id="yto-pick-label">P1 (YOU): -- &nbsp;|&nbsp; P2 (FRIEND): --</span>',
      '    <span id="yto-role-label">ROLE: --</span>',
      '  </div>',
      '  <div class="yto-grid" id="yto-roster-grid"></div>',
      '  <div class="yto-foot">',
      '    <div style="display:flex;flex-direction:column;gap:6px;">',
      '      <div class="yto-bo" id="yto-stage-wrap">',
      '        <button type="button" data-stage="comedy" class="active">COMEDY CLUB</button>',
      '        <button type="button" data-stage="gaming">GAMING STUDIO</button>',
      '        <button type="button" data-stage="awards">CREATOR AWARDS</button>',
      '      </div>',
      '      <div class="yto-bo" id="yto-bo-wrap">',
      '        <button type="button" data-bo="1">BO1</button>',
      '        <button type="button" data-bo="3" class="active">BO3</button>',
      '        <button type="button" data-bo="5">BO5</button>',
      '      </div>',
      '    </div>',
      '    <button type="button" class="yto-btn yto-btn-gold yto-ready" id="yt-online-ready" data-online-ready="1">START MATCH</button>',
      '  </div>',
      '</div>'
    ].join('');

    document.body.appendChild(ov);

    var hud = document.createElement('div');
    hud.id = 'yt-online-hud';
    hud.innerHTML = '<span id="yto-hud-text">ONLINE</span><button type="button" id="yto-hud-leave">LEAVE</button>';
    document.body.appendChild(hud);

    var gh = document.createElement('div');
    gh.id = 'yt-online-guest-hint';
    gh.textContent = 'P2 CONTROLS: A/D MOVE • W JUMP • S CROUCH/BLOCK • J PUNCH • K KICK • G GRAB • L SUPER';
    document.body.appendChild(gh);

    ui = {
      overlay: ov,
      close: ov.querySelector('#yto-close'),
      tabCreate: ov.querySelector('#yto-tab-create'),
      tabJoin: ov.querySelector('#yto-tab-join'),
      createBar: ov.querySelector('#yto-create-bar'),
      joinBar: ov.querySelector('#yto-join-bar'),
      code: ov.querySelector('#yto-code'),
      copyCode: ov.querySelector('#yto-copy-code'),
      copyLink: ov.querySelector('#yto-copy-link'),
      newRoom: ov.querySelector('#yto-new-room'),
      joinInput: ov.querySelector('#yto-join-input'),
      joinBtn: ov.querySelector('#yto-join-btn'),
      status: ov.querySelector('#yto-status'),
      pickLabel: ov.querySelector('#yto-pick-label'),
      roleLabel: ov.querySelector('#yto-role-label'),
      grid: ov.querySelector('#yto-roster-grid'),
      boWrap: ov.querySelector('#yto-bo-wrap'),
      stageWrap: ov.querySelector('#yto-stage-wrap'),
      readyBtn: ov.querySelector('#yt-online-ready'),
      hud: hud,
      hudText: hud.querySelector('#yto-hud-text'),
      hudLeave: hud.querySelector('#yto-hud-leave'),
      guestHint: gh
    };

    ui.close.addEventListener('click', closeLobby);
    ov.addEventListener('click', function (ev) {
      if (ev.target === ov) closeLobby();
    });

    ui.tabCreate.addEventListener('click', function () {
      state.tab = 'create';
      render();
      if (!hasLiveHostSession()) {
        createRoom();
      }
    });

    ui.tabJoin.addEventListener('click', function () {
      state.tab = 'join';
      render();
      setTimeout(function () { try { ui.joinInput.focus(); } catch (e) {} }, 40);
    });

    ui.copyCode.addEventListener('click', function () {
      if (!state.code) return;
      copyText(state.code, 'Room code ' + state.code + ' copied!');
    });

    ui.copyLink.addEventListener('click', function () {
      if (!state.code) return;
      try {
        var u = new URL(window.location.href);
        u.searchParams.set('room', state.code);
        copyText(u.toString(), 'Invite link copied!');
      } catch (e) {
        copyText(state.code, 'Room code ' + state.code + ' copied!');
      }
    });

    ui.newRoom.addEventListener('click', function () {
      createRoom();
    });

    ui.joinInput.addEventListener('input', function () {
      ui.joinInput.value = normCode(ui.joinInput.value);
    });

    ui.joinInput.addEventListener('keydown', function (ev) {
      if (ev.key === 'Enter') {
        ev.preventDefault();
        joinRoom(ui.joinInput.value);
      }
    });

    ui.joinBtn.addEventListener('click', function () {
      joinRoom(ui.joinInput.value);
    });

    ui.boWrap.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (state.role !== 'host') return;
        state.bestOf = Number(b.dataset.bo) || 3;
        send({
          type: 'lobby:state',
          p1Id: state.p1Id,
          p2Id: state.p2Id,
          bestOf: state.bestOf,
          stageId: state.stageId,
          hostReady: state.hostReady,
          loading: isLocalLoading()
        });
        render();
      });
    });

    ui.stageWrap.querySelectorAll('button').forEach(function (b) {
      b.addEventListener('click', function () {
        if (state.role !== 'host') return;
        state.stageId = b.dataset.stage || 'comedy';
        syncStagePreview();
        send({
          type: 'lobby:state',
          p1Id: state.p1Id,
          p2Id: state.p2Id,
          bestOf: state.bestOf,
          stageId: state.stageId,
          hostReady: state.hostReady,
          loading: isLocalLoading()
        });
        render();
      });
    });

    ui.readyBtn.addEventListener('click', onReadyClick);
    ui.hudLeave.addEventListener('click', function () {
      leaveMatch(true);
    });
  }

  function hasLiveHostSession() {
    if (state.role !== 'host') return false;
    if (state.transport === 'ws') return !!(state.ws && state.ws.readyState === 1 && state.wsRoomOpen);
    if (state.transport === 'peerjs') return !!(state.peer && !state.peer.destroyed);
    return false;
  }

  function copyText(txt, okMsg) {
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(txt).then(function () {
        setStatus('ok', okMsg);
      }).catch(function () {
        setStatus('warn', 'Copy manually: ' + txt);
      });
    } else {
      setStatus('warn', 'Copy manually: ' + txt);
    }
  }

  function setStatus(kind, msg) {
    state.status = kind;
    state.statusText = msg;
    if (!ui.status) return;
    ui.status.textContent = msg;
    ui.status.className = 'yto-status' + (kind === 'ok' ? ' ok' : kind === 'err' ? ' err' : kind === 'warn' ? ' warn' : '');
  }

  function loadRoster() {
    var api = getApi();
    if (!api) return;
    try {
      state.roster = api.getRoster() || [];
      state.portraits = api.getPortraits() || {};
      if (api.startPortraits) api.startPortraits();
    } catch (e) {}
  }

  function fighterName(id) {
    var f = state.roster.find(function (x) { return x.id === id; });
    return f ? f.name : ('#' + id);
  }

  function renderGrid() {
    if (!ui.grid) return;
    ui.grid.innerHTML = '';
    var api = getApi();
    if (api && api.getPortraits) {
      try { state.portraits = api.getPortraits() || state.portraits; } catch (e) {}
    }
    state.roster.forEach(function (f) {
      var btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'yto-tile' + (f.id === state.p1Id ? ' is-p1' : '') + (f.id === state.p2Id ? ' is-p2' : '');
      var imgSrc = state.portraits[f.id] || '';
      var badge = '';
      if (f.id === state.p1Id) badge += '<span class="yto-badge">P1</span>';
      if (f.id === state.p2Id) badge += '<span class="yto-badge p2">P2</span>';
      btn.innerHTML = badge + (imgSrc ? '<img src="' + imgSrc + '" alt="">' : '<div style="width:46px;height:46px;border-radius:6px;background:linear-gradient(135deg,#1e293b,#334155);"></div>') + '<span>' + escapeHtml(f.name) + '</span>';
      btn.addEventListener('click', function () {
        if (state.role === 'guest') {
          if (f.id === state.p1Id) {
            setStatus('warn', 'P1 already picked ' + f.name + '. Choose a different fighter for P2!');
            return;
          }
          state.p2Id = f.id;
          state.guestReady = false;
          send({ type: 'lobby:pick', side: 1, fighterId: f.id });
        } else {
          if (f.id === state.p2Id) {
            setStatus('warn', 'P2 already picked ' + f.name + '. Choose a different fighter for P1!');
            return;
          }
          state.p1Id = f.id;
          state.hostReady = false;
          send({ type: 'lobby:pick', side: 0, fighterId: f.id });
        }
        syncPairPreview();
        render();
      });
      ui.grid.appendChild(btn);
    });
  }

  function escapeHtml(s) {
    return String(s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
  }

  function syncPairPreview() {
    var api = getApi();
    if (!api || typeof api.setFighterPair !== 'function') return;
    try { api.setFighterPair(state.p1Id, state.p2Id); } catch (e) {}
  }

  function syncStagePreview() {
    var api = getApi();
    if (!api || typeof api.setStage !== 'function') return;
    try { api.setStage(state.stageId || 'comedy'); } catch (e) {}
  }

  function render() {
    if (!ui.overlay) return;
    ui.overlay.classList.toggle('is-open', state.open);
    ui.tabCreate.classList.toggle('active', state.tab === 'create');
    ui.tabJoin.classList.toggle('active', state.tab === 'join');
    ui.createBar.style.display = state.tab === 'create' ? 'flex' : 'none';
    ui.joinBar.style.display = state.tab === 'join' ? 'flex' : 'none';
    ui.code.textContent = state.code || '----';
    ui.pickLabel.innerHTML = 'P1 ' + (state.role === 'host' ? '(YOU)' : '(HOST)') + ': <strong style="color:#fde68a">' + escapeHtml(fighterName(state.p1Id)) + '</strong> &nbsp;|&nbsp; P2 ' + (state.role === 'guest' ? '(YOU)' : '(FRIEND)') + ': <strong style="color:#7dd3fc">' + escapeHtml(fighterName(state.p2Id)) + '</strong>';
    ui.roleLabel.textContent = state.role === 'host'
      ? ('HOST • ' + (isConnected() ? 'CONNECTED' : 'WAITING'))
      : state.role === 'guest'
        ? ('GUEST • ' + (isConnected() ? 'CONNECTED' : 'CONNECTING'))
        : 'NOT CONNECTED';

    ui.boWrap.querySelectorAll('button').forEach(function (b) {
      b.classList.toggle('active', Number(b.dataset.bo) === state.bestOf);
      b.disabled = state.role !== 'host';
    });

    if (ui.stageWrap) {
      ui.stageWrap.querySelectorAll('button').forEach(function (b) {
        b.classList.toggle('active', (b.dataset.stage || 'comedy') === (state.stageId || 'comedy'));
        b.disabled = state.role !== 'host';
      });
    }

    var loadingLocal = isLocalLoading();
    var connected = isConnected();
    if (state.role === 'guest') {
      ui.readyBtn.textContent = loadingLocal ? 'DOWNLOADING FIGHTERS...' : state.guestReady ? 'READY ✓ (WAIT HOST)' : 'READY UP';
      ui.readyBtn.disabled = !connected || loadingLocal;
    } else {
      var canStart = connected && !loadingLocal && !state.remoteFightersLoading && state.guestReady;
      ui.readyBtn.textContent = loadingLocal ? 'DOWNLOADING FIGHTERS...' : !connected ? 'WAITING FOR FRIEND...' : state.remoteFightersLoading ? 'FRIEND DOWNLOADING...' : !state.guestReady ? 'WAITING FOR P2 READY' : 'START MATCH!';
      ui.readyBtn.disabled = !canStart;
    }

    ui.hud.classList.toggle('is-show', state.matchActive);
    ui.hudText.textContent = 'ONLINE ' + state.code + ' • ' + (state.role === 'host' ? 'P1 HOST' : 'P2 GUEST');
    ui.guestHint.classList.toggle('is-show', state.matchActive && state.role === 'guest');

    renderGrid();
  }

  function isLocalLoading() {
    var api = getApi();
    if (!api || typeof api.isFightersReady !== 'function') return state.localFightersLoading;
    try { return !api.isFightersReady(); } catch (e) { return state.localFightersLoading; }
  }

  function isConnected() {
    if (state.transport === 'ws') {
      return !!(state.ws && state.ws.readyState === 1 && state.wsPeerConnected);
    }
    return !!(state.conn && state.conn.open);
  }

  function send(msg) {
    if (!isConnected()) return false;
    if (state.transport === 'ws') {
      try {
        state.ws.send(JSON.stringify({ type: 'ws:relay', data: msg }));
        return true;
      } catch (e) {
        return false;
      }
    }
    try {
      state.conn.send(msg);
      return true;
    } catch (e) {
      return false;
    }
  }

  function clearPeerConnectTimer() {
    if (state.peerConnectTimer) {
      clearTimeout(state.peerConnectTimer);
      state.peerConnectTimer = null;
    }
  }

  function stopReadyPoll() {
    if (state.readyPollTimer) {
      clearInterval(state.readyPollTimer);
      state.readyPollTimer = null;
    }
  }

  function startReadyPoll() {
    stopReadyPoll();
    state.readyPollTimer = setInterval(function () {
      if (!state.open) {
        stopReadyPoll();
        return;
      }
      var loading = isLocalLoading();
      if (loading !== state.localFightersLoading) {
        state.localFightersLoading = loading;
        if (isConnected()) {
          send({ type: 'lobby:loading', loading: loading });
        }
        render();
      }
    }, 700);
  }

  function cleanupNetwork() {
    stopSnapLoop();
    clearPeerConnectTimer();
    if (state.ws) {
      try {
        if (state.ws.readyState === 1) {
          state.ws.send(JSON.stringify({ type: 'ws:leave' }));
        }
        state.ws.onclose = null;
        state.ws.close();
      } catch (e) {}
      state.ws = null;
    }
    state.wsRoomOpen = false;
    state.wsPeerConnected = false;

    if (state.conn) {
      try { state.conn.close(); } catch (e) {}
      state.conn = null;
    }
    if (state.peer) {
      try { state.peer.destroy(); } catch (e) {}
      state.peer = null;
    }
    state.transport = null;
    state.guestReady = false;
    state.hostReady = false;
    state.remoteFightersLoading = false;
  }

  function stopSnapLoop() {
    if (state.snapTimer) {
      clearInterval(state.snapTimer);
      state.snapTimer = null;
    }
  }

  function startSnapLoop() {
    stopSnapLoop();
    state.snapTimer = setInterval(function () {
      if (!state.matchActive || state.role !== 'host' || !isConnected()) return;
      var api = getApi();
      if (!api || typeof api.getSnapshot !== 'function') return;
      try {
        var snap = api.getSnapshot();
        send({ type: 'match:snap', matchId: state.matchId, snap: snap });
        if (snap.ph === 'ko') {
          var key = state.matchId + ':' + snap.rd + ':' + snap.vw;
          if (key !== state.lastKoKey) {
            state.lastKoKey = key;
            send({ type: 'match:ko', matchId: state.matchId, reason: snap.tl <= 0 ? 'timeout' : 'ko', winnerSide: snap.vw });
          }
        }
      } catch (e) {}
    }, SNAP_INTERVAL_MS);
  }

  function onPeerConnected(role) {
    clearPeerConnectTimer();
    if (role === 'host') {
      setStatus('ok', 'Friend joined room ' + state.code + '! Pick fighters and wait for P2 READY.');
      send({
        type: 'lobby:state',
        p1Id: state.p1Id,
        p2Id: state.p2Id,
        bestOf: state.bestOf,
        stageId: state.stageId,
        hostReady: state.hostReady,
        loading: isLocalLoading()
      });
    } else {
      setStatus('ok', 'Connected to room ' + state.code + '! Pick P2 and press READY UP.');
      send({ type: 'lobby:hello', loading: isLocalLoading() });
    }
    syncPairPreview();
    render();
  }

  function onPeerDisconnected() {
    stopSnapLoop();
    clearPeerConnectTimer();
    var wasMatch = state.matchActive;
    state.conn = null;
    state.wsPeerConnected = false;
    state.guestReady = false;
    state.remoteFightersLoading = false;
    if (wasMatch) {
      state.matchActive = false;
      state.open = true;
      try { getApi()?.stopOnlineMatch?.(); } catch (e) {}
      setStatus('err', 'Opponent disconnected from the match.');
    } else {
      setStatus('warn', state.role === 'host'
        ? 'Friend left. Waiting for someone to join room ' + state.code + '...'
        : 'Disconnected from host room.');
    }
    render();
  }

  function attachConnHandlers(conn, role) {
    state.conn = conn;

    conn.on('open', function () {
      onPeerConnected(role);
    });

    conn.on('data', function (msg) {
      if (!msg || typeof msg !== 'object') return;
      handleMessage(msg);
    });

    conn.on('close', function () {
      onPeerDisconnected();
    });

    conn.on('error', function (err) {
      clearPeerConnectTimer();
      setStatus('err', 'Connection error: ' + (err && err.message ? err.message : 'Unable to reach peer'));
      render();
    });
  }

  function handleMessage(msg) {
    var api = getApi();
    switch (msg.type) {
      case 'lobby:hello':
        state.remoteFightersLoading = !!msg.loading;
        send({
          type: 'lobby:state',
          p1Id: state.p1Id,
          p2Id: state.p2Id,
          bestOf: state.bestOf,
          stageId: state.stageId,
          hostReady: state.hostReady,
          loading: isLocalLoading()
        });
        render();
        break;

      case 'lobby:state':
        if (state.role === 'guest') {
          if (typeof msg.p1Id === 'number') state.p1Id = msg.p1Id;
          if (typeof msg.p2Id === 'number') state.p2Id = msg.p2Id;
          if (typeof msg.bestOf === 'number') state.bestOf = msg.bestOf;
          if (typeof msg.stageId === 'string') state.stageId = msg.stageId;
          if (typeof msg.hostReady === 'boolean') state.hostReady = msg.hostReady;
          if (typeof msg.loading === 'boolean') state.remoteFightersLoading = msg.loading;
          syncPairPreview();
          syncStagePreview();
          render();
        }
        break;

      case 'lobby:pick':
        if (msg.side === 0 && typeof msg.fighterId === 'number') {
          state.p1Id = msg.fighterId;
          state.hostReady = false;
        } else if (msg.side === 1 && typeof msg.fighterId === 'number') {
          state.p2Id = msg.fighterId;
          state.guestReady = false;
        }
        syncPairPreview();
        if (state.role === 'host') {
          send({
            type: 'lobby:state',
            p1Id: state.p1Id,
            p2Id: state.p2Id,
            bestOf: state.bestOf,
            stageId: state.stageId,
            hostReady: state.hostReady,
            loading: isLocalLoading()
          });
        }
        render();
        break;

      case 'lobby:ready':
        if (state.role === 'host') {
          state.guestReady = !!msg.ready;
          state.remoteFightersLoading = !!msg.loading;
          setStatus(state.guestReady ? 'ok' : 'warn', state.guestReady ? 'P2 is READY! Press START MATCH.' : 'Waiting for P2 to ready up...');
          render();
        }
        break;

      case 'lobby:loading':
        state.remoteFightersLoading = !!msg.loading;
        render();
        break;

      case 'match:start':
        if (state.matchActive && msg.matchId === state.matchId) return;
        state.matchId = msg.matchId || Date.now();
        state.p1Id = typeof msg.p1Id === 'number' ? msg.p1Id : state.p1Id;
        state.p2Id = typeof msg.p2Id === 'number' ? msg.p2Id : state.p2Id;
        state.bestOf = msg.bestOf || 3;
        if (typeof msg.stageId === 'string') state.stageId = msg.stageId;
        state.matchActive = true;
        state.open = false;
        state.lastKoKey = '';
        state.heldKeys.clear();
        resetGuestHold();
        if (api && api.startOnlineMatch) {
          api.startOnlineMatch(state.p1Id, state.p2Id, { bestOf: state.bestOf, stageId: state.stageId, timerSec: 99 });
        }
        render();
        break;

      case 'match:input':
        if (state.role === 'host' && state.matchActive && api && api.setGuestInput) {
          api.setGuestInput(msg.hold || {}, msg.edges || {});
        }
        break;

      case 'match:snap':
        if (state.role === 'guest' && state.matchActive && api && api.applySnapshot) {
          api.applySnapshot(msg.snap, 0.52);
        }
        break;

      case 'match:ko':
        if (state.role === 'guest' && state.matchActive && api && api.showKoBanner) {
          var key = (msg.matchId || state.matchId) + ':' + msg.reason + ':' + msg.winnerSide;
          if (key !== state.lastKoKey) {
            state.lastKoKey = key;
            api.showKoBanner(msg.reason, msg.winnerSide);
          }
        }
        break;

      case 'match:leave':
        stopSnapLoop();
        state.matchActive = false;
        state.guestReady = false;
        state.open = true;
        try { api?.stopOnlineMatch?.(); } catch (e) {}
        setStatus('warn', 'Friend left the match.');
        render();
        break;
    }
  }

  function createRoomWs(attempt) {
    var ws;
    try {
      ws = new WebSocket(getWsUrl());
    } catch (e) {
      createRoomPeerJs(attempt);
      return;
    }
    state.ws = ws;
    state.transport = 'ws';

    ws.onopen = function () {
      try {
        ws.send(JSON.stringify({ type: 'ws:create', code: state.code }));
      } catch (e) {
        setStatus('err', 'Could not create room.');
        render();
      }
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ws:created') {
        state.wsRoomOpen = true;
        setStatus('ok', 'Room ' + state.code + ' is LIVE! Share code or link with a friend.');
        render();
      } else if (msg.type === 'ws:peer-joined') {
        state.wsPeerConnected = true;
        onPeerConnected('host');
      } else if (msg.type === 'ws:peer-left') {
        onPeerDisconnected();
      } else if (msg.type === 'ws:relay' && msg.data && typeof msg.data === 'object') {
        handleMessage(msg.data);
      } else if (msg.type === 'ws:error') {
        if (msg.reason === 'unavailable-id' && attempt < 4) {
          createRoom(attempt + 1);
          return;
        }
        setStatus('err', msg.message || 'Could not create room.');
        render();
      }
    };

    ws.onclose = function () {
      if (state.ws !== ws) return;
      state.wsRoomOpen = false;
      onPeerDisconnected();
    };

    ws.onerror = function () {
      if (state.ws !== ws) return;
      if (!state.wsRoomOpen) {
        wsAvailableCache = false;
        createRoomPeerJs(attempt);
      }
    };
  }

  function joinRoomWs(code) {
    var ws;
    try {
      ws = new WebSocket(getWsUrl());
    } catch (e) {
      joinRoomPeerJs(code);
      return;
    }
    state.ws = ws;
    state.transport = 'ws';

    ws.onopen = function () {
      try {
        ws.send(JSON.stringify({ type: 'ws:join', code: code }));
      } catch (e) {
        setStatus('err', 'Could not join room ' + code + '.');
        render();
      }
    };

    ws.onmessage = function (ev) {
      var msg;
      try { msg = JSON.parse(ev.data); } catch (e) { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.type === 'ws:joined') {
        state.wsRoomOpen = true;
        state.wsPeerConnected = true;
        onPeerConnected('guest');
      } else if (msg.type === 'ws:peer-left') {
        state.wsRoomOpen = false;
        onPeerDisconnected();
      } else if (msg.type === 'ws:relay' && msg.data && typeof msg.data === 'object') {
        handleMessage(msg.data);
      } else if (msg.type === 'ws:error') {
        if (msg.reason === 'peer-unavailable') {
          setStatus('err', 'Room ' + code + ' not found. Check the code and try again.');
        } else {
          setStatus('err', msg.message || 'Could not join room.');
        }
        render();
      }
    };

    ws.onclose = function () {
      if (state.ws !== ws) return;
      state.wsRoomOpen = false;
      onPeerDisconnected();
    };

    ws.onerror = function () {
      if (state.ws !== ws) return;
      if (!state.wsRoomOpen) {
        wsAvailableCache = false;
        joinRoomPeerJs(code);
      }
    };
  }

  function createRoomPeerJs(attempt) {
    state.transport = 'peerjs';
    waitForPeerLib(8000).then(function (PeerCtor) {
      if (state.role !== 'host' || state.transport !== 'peerjs') return;
      var peerId = PEER_PREFIX + state.code;
      var peer = new PeerCtor(peerId, { config: ICE_CONFIG });
      state.peer = peer;

      peer.on('open', function () {
        setStatus('ok', 'Room ' + state.code + ' is LIVE! Share code or link with a friend.');
        render();
      });

      peer.on('connection', function (conn) {
        if (isConnected()) {
          try { conn.on('open', function () { conn.close(); }); } catch (e) {}
          return;
        }
        attachConnHandlers(conn, 'host');
      });

      peer.on('error', function (err) {
        if (err && err.type === 'unavailable-id' && attempt < 4) {
          createRoom(attempt + 1);
          return;
        }
        setStatus('err', 'Could not create room: ' + (err && err.message ? err.message : (err && err.type) || 'network error'));
        render();
      });

      peer.on('disconnected', function () {
        if (!peer.destroyed) {
          try { peer.reconnect(); } catch (e) {}
        }
      });
    }).catch(function (err) {
      setStatus('err', err.message);
      render();
    });
  }

  function joinRoomPeerJs(code) {
    state.transport = 'peerjs';
    clearPeerConnectTimer();
    state.peerConnectTimer = setTimeout(function () {
      if (state.role === 'guest' && !isConnected()) {
        setStatus('err', 'Direct P2P connection timed out. Please retry or check network/firewall.');
        render();
      }
    }, PEER_CONNECT_TIMEOUT_MS);

    waitForPeerLib(8000).then(function (PeerCtor) {
      if (state.role !== 'guest' || state.transport !== 'peerjs') return;
      var peer = new PeerCtor(undefined, { config: ICE_CONFIG });
      state.peer = peer;

      peer.on('open', function () {
        var conn = peer.connect(PEER_PREFIX + code, { reliable: true, serialization: 'json' });
        attachConnHandlers(conn, 'guest');
      });

      peer.on('error', function (err) {
        clearPeerConnectTimer();
        if (err && err.type === 'peer-unavailable') {
          setStatus('err', 'Room ' + code + ' not found. Check the code and try again.');
        } else {
          setStatus('err', 'Could not join room: ' + (err && err.message ? err.message : (err && err.type) || 'network error'));
        }
        render();
      });
    }).catch(function (err) {
      clearPeerConnectTimer();
      setStatus('err', err.message);
      render();
    });
  }

  function createRoom(attempt) {
    attempt = attempt || 0;
    cleanupNetwork();
    state.role = 'host';
    state.tab = 'create';
    state.code = genCode();
    state.guestReady = false;
    state.hostReady = false;
    state.matchActive = false;
    setStatus('warn', 'Creating live room ' + state.code + '...');
    render();

    probeWsAvailability().then(function (useWs) {
      if (state.role !== 'host') return;
      if (useWs) {
        createRoomWs(attempt);
      } else {
        createRoomPeerJs(attempt);
      }
    });
  }

  function joinRoom(rawCode) {
    var code = normCode(rawCode);
    if (code.length !== 4) {
      setStatus('err', 'Enter a 4-character room code.');
      return;
    }
    cleanupNetwork();
    state.role = 'guest';
    state.tab = 'join';
    state.code = code;
    state.guestReady = false;
    state.matchActive = false;
    if (ui.joinInput) ui.joinInput.value = code;
    setStatus('warn', 'Connecting to room ' + code + '...');
    render();

    probeWsAvailability().then(function (useWs) {
      if (state.role !== 'guest' || state.code !== code) return;
      if (useWs) {
        joinRoomWs(code);
      } else {
        joinRoomPeerJs(code);
      }
    });
  }

  function onReadyClick() {
    if (!isConnected()) return;
    if (isLocalLoading()) return;

    if (state.role === 'guest') {
      state.guestReady = !state.guestReady;
      send({ type: 'lobby:ready', ready: state.guestReady, loading: isLocalLoading() });
      render();
      return;
    }

    if (state.role === 'host') {
      if (!state.guestReady || state.remoteFightersLoading) return;
      if (state.p1Id === state.p2Id && state.roster.length > 1) {
        var alt = state.roster.find(function (x) { return x.id !== state.p1Id; });
        if (alt) state.p2Id = alt.id;
      }
      var api = getApi();
      state.matchId = Date.now();
      state.matchActive = true;
      state.open = false;
      state.lastKoKey = '';
      stopReadyPoll();
      send({
        type: 'match:start',
        matchId: state.matchId,
        p1Id: state.p1Id,
        p2Id: state.p2Id,
        bestOf: state.bestOf,
        stageId: state.stageId
      });
      if (api && api.startOnlineMatch) {
        api.startOnlineMatch(state.p1Id, state.p2Id, { bestOf: state.bestOf, stageId: state.stageId, timerSec: 99 });
      }
      startSnapLoop();
      render();
    }
  }

  function leaveMatch(notify) {
    stopSnapLoop();
    if (notify) send({ type: 'match:leave' });
    state.matchActive = false;
    state.guestReady = false;
    state.heldKeys.clear();
    resetGuestHold();
    try { getApi()?.stopOnlineMatch?.(); } catch (e) {}
    state.open = false;
    stopReadyPoll();
    render();
  }

  function openLobby(defaultTab) {
    buildUI();
    loadRoster();
    try {
      var api = getApi();
      if (api && typeof api.getStage === 'function') state.stageId = api.getStage() || state.stageId;
    } catch (e) {}
    state.open = true;
    state.tab = defaultTab === 'join' ? 'join' : 'create';
    startReadyPoll();
    render();
    if (state.tab === 'create' && !hasLiveHostSession()) {
      createRoom();
    }
  }

  function closeLobby() {
    state.open = false;
    stopReadyPoll();
    render();
  }

  function resetGuestHold() {
    state.guestHold.left = false;
    state.guestHold.right = false;
    state.guestHold.jump = false;
    state.guestHold.crouchBlock = false;
  }

  function updateGuestInput(edges) {
    if (state.role !== 'guest' || !state.matchActive || !isConnected()) return;
    state.guestHold.left = state.heldKeys.has('a') || state.heldKeys.has('arrowleft');
    state.guestHold.right = state.heldKeys.has('d') || state.heldKeys.has('arrowright');
    state.guestHold.jump = state.heldKeys.has('w') || state.heldKeys.has('arrowup');
    state.guestHold.crouchBlock = state.heldKeys.has('s') || state.heldKeys.has('arrowdown') || state.heldKeys.has('f');
    send({
      type: 'match:input',
      hold: {
        left: state.guestHold.left,
        right: state.guestHold.right,
        jump: state.guestHold.jump,
        crouchBlock: state.guestHold.crouchBlock
      },
      edges: edges || {}
    });
  }

  window.addEventListener('keydown', function (ev) {
    if (ev.target && /^(INPUT|TEXTAREA|SELECT)$/.test(ev.target.tagName)) return;
    if (!state.matchActive || state.role !== 'guest') return;
    var k = String(ev.key || '').toLowerCase();
    var isAction = (k === 'j' || k === 'k' || k === 'g' || k === 'l');
    var isMove = (k === 'a' || k === 'd' || k === 'w' || k === 's' || k === 'f' || k === 'arrowleft' || k === 'arrowright' || k === 'arrowup' || k === 'arrowdown');
    if (!isAction && !isMove) return;
    if (k.startsWith('arrow')) ev.preventDefault();
    var edges = {};
    if (isAction && !ev.repeat) {
      if (k === 'j') edges.punch = true;
      else if (k === 'k') edges.kick = true;
      else if (k === 'g') edges.grab = true;
      else if (k === 'l') edges.super = true;
    }
    state.heldKeys.add(k);
    updateGuestInput(edges);
  }, true);

  window.addEventListener('keyup', function (ev) {
    if (!state.matchActive || state.role !== 'guest') return;
    var k = String(ev.key || '').toLowerCase();
    if (state.heldKeys.delete(k)) {
      updateGuestInput({});
    }
  }, true);

  window.addEventListener('blur', function () {
    if (state.matchActive && state.role === 'guest') {
      state.heldKeys.clear();
      updateGuestInput({});
    }
  });

  // Sync fighter download status across lobby peers
  window.addEventListener('yt-glb-state', function (ev) {
    var d = ev.detail || {};
    var loading = !!(d.p1Loading || d.p2Loading);
    if (loading !== state.localFightersLoading) {
      state.localFightersLoading = loading;
      if (isConnected()) {
        send({ type: 'lobby:loading', loading: loading });
      }
    }
    if (state.open) {
      setTimeout(render, 0);
    }
  });

  window.addEventListener('beforeunload', function () {
    if (state.matchActive) send({ type: 'match:leave' });
    cleanupNetwork();
  });

  window.__ytOnline = {
    __initialized: true,
    openLobby: openLobby,
    closeLobby: closeLobby,
    createRoom: createRoom,
    joinRoom: joinRoom,
    leaveMatch: function () { leaveMatch(true); },
    blocksGameKeys: function () {
      return state.open || (state.matchActive && state.role === 'guest');
    },
    onPortraitsUpdated: function () {
      if (state.open) renderGrid();
    },
    getState: function () {
      return {
        open: state.open,
        tab: state.tab,
        role: state.role,
        transport: state.transport,
        code: state.code,
        connected: isConnected(),
        status: state.status,
        statusText: state.statusText,
        p1Id: state.p1Id,
        p2Id: state.p2Id,
        bestOf: state.bestOf,
        stageId: state.stageId,
        guestReady: state.guestReady,
        localFightersLoading: isLocalLoading(),
        remoteFightersLoading: state.remoteFightersLoading,
        matchActive: state.matchActive
      };
    }
  };

  // Auto-open JOIN tab if opened via invite link (?room=XXXX)
  function checkUrlRoom() {
    try {
      var sp = new URLSearchParams(window.location.search);
      var rm = normCode(sp.get('room'));
      if (rm.length === 4) {
        setTimeout(function () {
          openLobby('join');
          if (ui.joinInput) ui.joinInput.value = rm;
          joinRoom(rm);
        }, 650);
      }
    } catch (e) {}
  }

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', checkUrlRoom);
  } else {
    checkUrlRoom();
  }
})();
