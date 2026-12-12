import { apiRequest } from './api.js?v=sb6';
import { API_ORIGIN } from './config.js?v=sb4';
import { createRealtimeSocket } from './realtime.js?v=sb22';
import { startLiveFrameGuard } from './content-guard.js?v=1';
import { createCameraFilter } from './live-camera-filter.js?v=7';
import { openShareDialog, SHARE_BASE_URL } from './share.js?v=5';
import { supabase, restoreSupabaseSession } from './supabase-client.js';
import { shareLoginUrl } from './share-login.js?v=1';
import { createAudioDevices } from './audio-devices.js?v=1';
import { attachChatComposer } from './chat-composer.js?v=1';
import { setScreenGuard } from './screen-guard.js';
import { createCameraSwitcher } from './camera-devices.js';
import { LIVE_GIFT_CATALOG, pointsToLevelProgress } from './live-gifts.js?v=2';
try { screen.orientation?.lock?.('portrait').catch(() => {}); } catch { /* unsupported */ }

let stopLiveFrameGuard = null;
let socket = null;
let cameraStream = null;
let cameraMirrored = false;
let cameraFilter = null;
let cameraFilterName = 'none';
let cameraFilterSetup = null;
let cameraFilterGeneration = 0;
let imageStream = null;
let imageObjectUrl = null;
let imageAnimationFrame = null;
let localVideoTrack = null;
let localAudioTrack = null;
let peerConnections = {};
let pendingIceCandidates = {};
let peerSenders = {};
let remoteMediaStreams = {};
const remoteAudioElements = {};
const audioDevices = createAudioDevices({
  getTrack: () => localAudioTrack,
  getOutputs: () => Object.values(remoteAudioElements),
  onError: showLiveError,
  async replaceTrack(oldTrack, newTrack) {
    const stream = cameraStream;
    if (!stream || localAudioTrack !== oldTrack) throw new Error('Live microphone changed.');
    const senders = Object.values(peerSenders).map(item => item.audio).filter(Boolean);
    const replaced = [];
    try {
      for (const sender of senders) {
        await sender.replaceTrack(newTrack);
        replaced.push(sender);
      }
      if (cameraStream !== stream || localAudioTrack !== oldTrack) throw new Error('Live microphone changed.');
    } catch (error) {
      const results = await Promise.allSettled(replaced.map(sender => sender.replaceTrack(oldTrack)));
      if (results.some(result => result.status === 'rejected')) {
        console.error('Unable to restore all live microphone senders:', results);
        showLiveError('Microphone switching failed. Rejoin the live to restore audio.');
      }
      throw error;
    }
    newTrack.enabled = oldTrack.enabled;
    stream.removeTrack(oldTrack);
    stream.addTrack(newTrack);
    localAudioTrack = newTrack;
  }
});
const remoteCameraStates = new Map();
const remoteImagePeers = new Set();
let peerNegotiationState = {};
let pendingNegotiations = {};
let activeBroadcastSessionId = null;
let activeRoomSessionId = null;
let selectedLiveSessionId = null;
let broadcastStartedAt = 0;
let missedStreamPolls = 0;
let liveStreamsRefreshInterval = null;
let liveHostHeartbeatTimer = null;
let liveSocketReconnectTimer = null;
let liveSocketReconnectAttempt = 0;
let renderedStreamIds = null;
let liveGiftWallet = { balance: 0, spent: 0, level: 1 };
let liveGiftRankings = { gifters: [], receivers: [] };
let liveGiftTotals = [];
let liveGiftTotalsSessionId = null;
let latestLiveViewers = [];
let selectedLiveGiftId = LIVE_GIFT_CATALOG[0]?.id || '';
const HD_VIDEO_CONSTRAINTS = { width: { ideal: 1920, min: 640 }, height: { ideal: 1080, min: 360 }, frameRate: { ideal: 30, max: 30 }, facingMode: 'user' };
const HD_AUDIO_CONSTRAINTS = { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1, sampleRate: 48000 };
const cameraSwitcher = createCameraSwitcher({
  getStream: () => imageStream ? null : cameraStream,
  constraints: { width: { ideal: 1920, min: 640 }, height: { ideal: 1080, min: 360 }, frameRate: { ideal: 30, max: 30 } },
  onError: showLiveError,
  async replaceTrack(oldTrack, newTrack) {
    if (cameraFilter) {
      await cameraFilter.replaceSource(newTrack);
      return;
    }
    const replaced = [];
    try {
      for (const { video } of Object.values(peerSenders)) {
        if (!video) continue;
        await video.replaceTrack(newTrack);
        replaced.push(video);
      }
    } catch (error) {
      const results = await Promise.allSettled(replaced.map(sender => sender.replaceTrack(oldTrack)));
      if (results.some(result => result.status === 'rejected')) {
        console.error('Unable to restore all live camera senders:', results);
        showLiveError('Camera switching failed. Rejoin the live to restore video.');
      }
      throw error;
    }
  },
  onChanged(track) {
    localVideoTrack = cameraFilter?.track || track;
    publishLocalMedia().catch(error => {
      console.error('Unable to publish the switched camera:', error);
      showLiveError('Could not send the new camera to all viewers. Turn the camera off and on to retry.');
    });
    updateLocalMediaControls('');
  }
});
const rtcConfig = { iceServers: [{ urls: 'stun:stun.l.google.com:19302' }, { urls: ['turn:openrelay.metered.ca:80','turn:openrelay.metered.ca:443','turn:openrelay.metered.ca:443?transport=tcp'], username: 'openrelayproject', credential: 'openrelayproject' }] };

const LIVE_TITLE_KEY = 'vynzo_live_title';
const LIVE_AUDIENCE_KEY = 'vynzo_live_selected_viewers';
const TITLE_EMOJIS = ['😀','😂','😍','🔥','🎉','🎶','🎮','💬','❤️','👏','✨','🌟','🙏','😎','🤝','📣'];

export function getSelectedLiveAudience() {
  try {
    const ids = JSON.parse(sessionStorage.getItem(LIVE_AUDIENCE_KEY) || '[]');
    return Array.isArray(ids) ? [...new Set(ids.filter(id => typeof id === 'string'))] : [];
  } catch (err) {
    console.warn('Could not read the selected livestream audience:', err);
    return [];
  }
}

export function getSavedLiveTitle() {
  return localStorage.getItem(LIVE_TITLE_KEY) || '';
}

// Inline title field with an emoji bar. onCommit(title) runs on Enter or when the field loses focus.
export function createTitleEditor({ value = '', onCommit, autoSave = false } = {}) {
  const wrap = document.createElement('div');
  wrap.style.cssText = 'display:flex;flex-direction:column;gap:6px;min-width:0';
  const row = document.createElement('div');
  row.style.cssText = 'display:flex;gap:6px;align-items:center';
  const input = document.createElement('input');
  input.type = 'text';
  input.maxLength = 100;
  input.value = value;
  input.placeholder = 'Live title \u2728';
  input.style.cssText = 'flex:1;min-width:0;padding:8px 10px;border-radius:10px;border:1px solid #5b38ff;background:#120d22;color:#fff;font-size:14px';
  const toggle = document.createElement('button');
  toggle.type = 'button';
  toggle.textContent = '\uD83D\uDE00';
  toggle.title = 'Add emoji';
  toggle.style.cssText = 'font-size:18px;background:#2a2045;border:0;border-radius:8px;padding:4px 8px;cursor:pointer';
  const emojis = document.createElement('div');
  emojis.hidden = true;
  emojis.style.cssText = 'display:flex;flex-wrap:wrap;gap:4px';
  const commit = () => {
    const title = input.value.trim();
    if (title) localStorage.setItem(LIVE_TITLE_KEY, title);
    if (onCommit) onCommit(title);
  };
  TITLE_EMOJIS.forEach((emoji) => {
    const b = document.createElement('button');
    b.type = 'button';
    b.textContent = emoji;
    b.style.cssText = 'font-size:18px;background:#2a2045;border:0;border-radius:8px;padding:2px 6px;cursor:pointer';
    b.addEventListener('mousedown', e => e.preventDefault());
    b.addEventListener('click', () => {
      const start = input.selectionStart ?? input.value.length;
      const end = input.selectionEnd ?? start;
      input.value = input.value.slice(0, start) + emoji + input.value.slice(end);
      input.focus();
      input.setSelectionRange(start + emoji.length, start + emoji.length);
      if (autoSave) commit();
    });
    emojis.appendChild(b);
  });
  toggle.addEventListener('mousedown', e => e.preventDefault());
  toggle.addEventListener('click', () => { emojis.hidden = !emojis.hidden; input.focus(); });
  input.addEventListener('keydown', (e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); input.blur(); } });
  input.addEventListener(autoSave ? 'input' : 'blur', commit);
  row.append(input, toggle);
  wrap.append(row, emojis);
  return { element: wrap, input };
}

function scheduleLiveSocketReconnect() {
  if (liveSocketReconnectTimer !== null) return;
  const delay = Math.min(30000, 1000 * (2 ** liveSocketReconnectAttempt));
  liveSocketReconnectAttempt = Math.min(liveSocketReconnectAttempt + 1, 5);
  liveSocketReconnectTimer = setTimeout(() => {
    liveSocketReconnectTimer = null;
    if (socket && !socket.connected) socket.connect();
  }, delay);
}

function cancelLiveSocketReconnect() {
  if (liveSocketReconnectTimer !== null) clearTimeout(liveSocketReconnectTimer);
  liveSocketReconnectTimer = null;
  liveSocketReconnectAttempt = 0;
}

export async function initLiveStudio() {
  const container = document.getElementById('live-streams-list');
  if (!container) return;
  if (new URLSearchParams(window.location.search).has('sessionId') && !localStorage.getItem('vynzo_token')) {
    try {
      await restoreSupabaseSession();
    } catch (error) {
      console.error('Unable to restore the session:', error);
      showLiveError('Unable to restore your session. Please try again.');
      return;
    }
    if (!localStorage.getItem('vynzo_token')) {
      window.location.href = shareLoginUrl(window.location);
      return;
    }
  }

  const setScreenSecure = enabled => setScreenGuard('live', enabled).catch(error => console.error('Could not update live screen protection:', error));
  setScreenSecure(true);
  window.addEventListener('pagehide', () => {
    setScreenSecure(false);
    cancelLiveSocketReconnect();
  });

  const token = localStorage.getItem('vynzo_token');
  if (token) {
    try {
      const { data } = await supabase.auth.getSession();
      if (!data?.session?.access_token) await restoreSupabaseSession();
    } catch (error) {
      console.error('Unable to prepare realtime auth session:', error);
      showLiveError('Could not restore live authentication. Please sign in again.');
      return;
    }
  }
  socket = createRealtimeSocket({
    auth: token ? { token } : {},
    autoConnect: false
  });
  socket.on('connect_error', (err) => {
    console.error('Live connection failed:', err.message);
    setLiveChatStatus('Chat server unavailable. Reconnecting...', false);
    if (liveSocketReconnectAttempt === 0) {
      showLiveError('Unable to connect to live chat. Retrying automatically.');
    }
    scheduleLiveSocketReconnect();
  });
  socket.on('disconnect', () => {
    activeRoomSessionId = null;
    closeAllPeerConnections();
    setLiveChatStatus('Reconnecting to chat...', false);
  });
  socket.on('connect', () => {
    cancelLiveSocketReconnect();
    if (selectedLiveSessionId) joinLiveRoom(selectedLiveSessionId);
  });

  const streams = await refreshLiveStreams();
  clearInterval(liveStreamsRefreshInterval);
  liveStreamsRefreshInterval = setInterval(refreshLiveStreams, 4000);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') refreshLiveStreams();
  });

  const requestedSessionId = new URLSearchParams(window.location.search).get('sessionId');
  if (requestedSessionId && streams) {
    const requestedStream = streams.find(stream => String(stream.id) === requestedSessionId);
    if (requestedStream) {
      await joinLiveSession(requestedStream);
    } else {
      const mainView = document.getElementById('live-main-view');
      if (mainView) {
        mainView.textContent = 'This livestream is no longer active.';
      }
    }
  }
  if (!socket.connected && !socket.active) socket.connect();
}

async function refreshLiveStreams() {
  try {
    const data = await apiRequest('/live');
    renderActiveStreams(data.liveStreams);
    return data.liveStreams;
  } catch (err) {
    console.error('Failed to load live streams:', err);
    return null;
  }
}

function renderActiveStreams(streams) {
  const container = document.getElementById('live-streams-list');
  if (!container) return;

  const hostStartingUp = activeBroadcastSessionId && Date.now() - broadcastStartedAt < 15000;
  const isOwnBroadcast = Boolean(activeBroadcastSessionId) && activeBroadcastSessionId === selectedLiveSessionId;
  const selectedMissing = selectedLiveSessionId
    && !streams.some(stream => String(stream.id) === String(selectedLiveSessionId));
  missedStreamPolls = selectedMissing ? missedStreamPolls + 1 : 0;
  // The host only ends a stream explicitly; viewers need two consecutive misses to avoid a flaky poll.
  if (selectedMissing && !activeBroadcastSessionId && !hostStartingUp && !isOwnBroadcast && missedStreamPolls >= 2) {
    missedStreamPolls = 0;
    selectedLiveSessionId = null;
    activeRoomSessionId = null;
    closeAllPeerConnections();
    stopLocalMedia();
    const input = document.getElementById('live-chat-input');
    if (input) input.disabled = true;
    document.querySelectorAll('.live-media-button:not(#live-guest-exit-btn), #live-image-file').forEach(control => {
      control.disabled = true;
    });
    setLiveChatStatus('This livestream has ended. Select an active stream to join.', false);
    const goLive = document.getElementById('start-broadcast-btn');
    if (goLive && !activeBroadcastSessionId) goLive.style.display = '';
    document.querySelector('.live-container')?.classList.add('live-stage-ended');
    if (activeBroadcastSessionId) {
      activeBroadcastSessionId = null;
      const broadcastButton = document.getElementById('start-broadcast-btn');
      if (broadcastButton) broadcastButton.textContent = 'Go Live';
      window.location.href = '../index.html';
    } else {
      setTimeout(() => { window.location.href = '../index.html'; }, 1500);
    }
  }

  const streamIds = streams.map(stream => `${stream.id}:${stream.is_friend ? 1 : 0}`).sort().join(',');
  if (renderedStreamIds === streamIds) {
    streams.forEach(stream => {
      const count = container.querySelector(`[data-viewer-count="${stream.id}"]`);
      if (count) count.textContent = stream.viewer_count;
    });
    return;
  }

  renderedStreamIds = streamIds;
  const loggedIn = Boolean(localStorage.getItem('vynzo_token'));
  const avatarSrc = url => url ? (/^https?:/i.test(url) ? url : `${API_ORIGIN}${url}`) : '';
  const cardHtml = stream => `
    <div class="stream-card${stream.is_friend ? ' is-friend-live' : ''}" data-session-id="${stream.id}" style="display:flex;align-items:center;gap:10px;padding:12px 16px; border-bottom:1px solid var(--border-color); cursor:pointer;${stream.is_friend ? ' background:linear-gradient(90deg,rgba(255,200,60,.14),transparent); border-left:3px solid #ffc83c;' : ''}">
      ${stream.host_avatar_url ? `<img src="${escapeHtml(avatarSrc(stream.host_avatar_url))}" alt="" style="width:40px;height:40px;border-radius:50%;object-fit:cover;flex:none;box-shadow:0 0 0 2px #e5334b;">` : ''}
      <div style="flex:1;min-width:0;">
        <div style="font-weight:600;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;">${escapeHtml(stream.title)}</div>
        <div style="font-size:12px; color:var(--text-muted);">@${escapeHtml(stream.host_username || 'user')} | Viewers: <span data-viewer-count="${stream.id}">${stream.viewer_count}</span></div>
      </div>
      <span style="flex:none;padding:5px 12px;border-radius:14px;background:#e5334b;color:#fff;font-size:12px;font-weight:700;">Join</span>
    </div>
  `;
  const friendStreams = streams.filter(stream => stream.is_friend);
  const otherStreams = streams.filter(stream => !stream.is_friend);
  const sectionTitle = text => `<div style="padding:10px 16px 4px; font-size:12px; font-weight:700; letter-spacing:.06em; text-transform:uppercase; color:var(--text-muted);">${text}</div>`;
  const friendsBlock = loggedIn
    ? sectionTitle('&#128101; Friends live now') + (friendStreams.length
      ? friendStreams.map(cardHtml).join('')
      : '<p style="padding:6px 16px 12px; color:var(--text-muted); font-size:13px;">None of your friends are live right now.</p>')
    : '';
  const everyone = streams.length
    ? (loggedIn ? sectionTitle('Everyone') : '') + otherStreams.map(cardHtml).join('')
    : '<p style="padding:16px; color:var(--text-muted);">No active livestreams right now. Start one!</p>';
  container.innerHTML = friendsBlock + everyone;

  container.querySelectorAll('.stream-card').forEach(card => {
    card.addEventListener('click', () => {
      const stream = streams.find(item => String(item.id) === card.dataset.sessionId);
      if (stream) joinLiveSession(stream);
    });
  });
}

async function joinLiveSession(stream) {
  const sessionId = String(stream.id);
  if (selectedLiveSessionId === sessionId && activeRoomSessionId === sessionId) return;
  resetLiveGiftTotalsForSession(sessionId);
  if (selectedLiveSessionId && selectedLiveSessionId !== sessionId) {
    closeAllPeerConnections();
    await stopLocalMedia();
  }
  const currentUser = JSON.parse(localStorage.getItem('vynzo_user') || '{}');
  const isHost = String(currentUser.id || '') !== '' && String(currentUser.id) === String(stream.host_id || '');
  if (isHost) {
    activeBroadcastSessionId = sessionId;
    const broadcastButton = document.getElementById('start-broadcast-btn');
    if (broadcastButton) {
      broadcastButton.textContent = 'Exit Live';
      broadcastButton.style.display = 'none';
      broadcastButton.setAttribute('aria-label', 'Exit live and return home');
    }
  }
  const goLiveButton = document.getElementById('start-broadcast-btn');
  document.querySelector('.live-container')?.classList.remove('live-stage-ended');
  if (goLiveButton && !activeBroadcastSessionId) goLiveButton.style.display = isHost ? '' : 'none';
  const mainView = document.getElementById('live-main-view');
  mainView.innerHTML = createLiveStage(
    'Say something in live chat...',
    isHost,
    stream.host_username,
    stream.title,
    { id: stream.host_id, name: stream.host_display_name || stream.host_username, avatar: stream.host_avatar_url }
  );
  if (!isHost) setupFriendButton(stream.host_id);
  liveHostInfo = { name: stream.host_display_name || stream.host_username || 'Host', avatar_url: stream.host_avatar_url || null };
  liveHostSocketId = null;
  attachLiveHeader(isHost);
  Object.keys(hostGuestMuted).forEach(key => delete hostGuestMuted[key]);

  attachLiveChatForm(sessionId);
  registerLiveListeners();
  attachLiveMediaControls();
  if (isHost) attachChatStyleControls(sessionId);
  ensureHostPlaceholder();
  document.querySelectorAll('.live-media-button:not(#live-guest-exit-btn), #live-image-file').forEach(control => {
    control.disabled = false;
  });
  joinLiveRoom(sessionId);
}

function joinLiveRoom(sessionId, attempt = 1) {
  const liveSessionId = String(sessionId || '');
  if (!liveSessionId) {
    setLiveChatStatus('Invalid livestream.', false);
    return;
  }
  selectedLiveSessionId = liveSessionId;
  const input = document.getElementById('live-chat-input');
  if (input) input.disabled = true;
  document.querySelectorAll('.live-chat-error').forEach(notice => notice.remove());
  setLiveChatStatus(attempt > 1 ? 'Reconnecting to chat...' : 'Connecting to chat...', false);

  const enterRoom = () => {
    socket.timeout(10000).emit('join_live_room', {
      sessionId: liveSessionId,
      isHostHint: Boolean(activeBroadcastSessionId && String(activeBroadcastSessionId) === liveSessionId)
    }, (err, result) => {
      if (err) {
        if (selectedLiveSessionId !== liveSessionId) return;
        if (attempt < 3) {
          if (!socket.connected) socket.connect();
          setTimeout(() => {
            if (selectedLiveSessionId === liveSessionId && activeRoomSessionId !== liveSessionId) joinLiveRoom(liveSessionId, attempt + 1);
          }, 1000);
          return;
        }
        activeRoomSessionId = null;
        selectedLiveSessionId = null;
        if (input) input.disabled = true;
        setLiveChatStatus('Unable to confirm chat connection. Select the stream to retry.', false);
        showLiveError('Could not connect to live chat. Please select this stream to retry.');
        refreshLiveStreams();
        return;
      }
      if (!result || !result.ok) {
        activeRoomSessionId = null;
        selectedLiveSessionId = null;
        if (input) input.disabled = true;
        setLiveChatStatus('Chat unavailable', false);
        showLiveError(result?.error || 'Unable to join this livestream.');
        refreshLiveStreams();
        return;
      }

      activeRoomSessionId = liveSessionId;
      if (input) input.disabled = false;
      setLiveChatStatus('Connected', true);
      applyLiveLayout(result.layout, result.hostSocketId, result.hostPlatform);
      refreshViewers();
      (result.messages || []).forEach(renderChatMessage);
    });
  };

  if (activeRoomSessionId && activeRoomSessionId !== liveSessionId) {
    socket.timeout(5000).emit('leave_live_room', activeRoomSessionId, (err) => {
      if (err) {
        showLiveError('Unable to leave the previous live chat.');
        return;
      }
      enterRoom();
    });
    activeRoomSessionId = null;
    return;
  }

  if (!socket.connected) {
    socket.connect();
    return;
  }
  enterRoom();
}

function setLiveChatStatus(message, connected) {
  const dot = document.getElementById('live-status-dot');
  const badge = document.querySelector('.live-you-badge');
  const isConnected = Boolean(connected);
  if (badge) badge.hidden = !isConnected;
  if (!dot) return;
  dot.classList.toggle('is-on', isConnected);
  dot.classList.toggle('is-connected', isConnected);
  dot.title = message;
  dot.setAttribute('aria-label', dot.title);
}

let liveHostSocketId = null;
let liveHostInfo = null;

// Keeps the host visible with their profile photo while their camera is off.
function ensureHostPlaceholder() {
  if (!liveHostInfo || !document.getElementById('live-video-grid')) return;
  if (!isGuestRole()) {
    if (localVideoTrack) return;
    const tile = ensureVideoTile('self', true);
    if (tile) tile.video.srcObject = null;
    showStageGuestTile('self', liveHostInfo, true);
  } else if (liveHostSocketId) {
    showStageGuestTile(liveHostSocketId, liveHostInfo, false);
  }
}
let viewersTimer = null;

async function showProfile(userId) {
  if (!userId) return;
  try {
    const mod = await import('./users.js?v=live-alerts2');
    await mod.openUserProfile(userId);
  } catch (err) {
    console.error('Unable to open profile:', err);
  }
}

function applyLiveLayout(layout, hostSocketId, hostPlatform) {
  if (hostSocketId !== undefined) liveHostSocketId = hostSocketId;
  updateLiveGiftRecipients(latestLiveViewers);
  if (liveHostInfo && (hostPlatform === 'web' || hostPlatform === 'app')) liveHostInfo.platform = hostPlatform;
  const grid = document.getElementById('live-video-grid');
  if (grid && ['full', 'two', 'four', 'six', 'host-left', 'top-two', 'host-overlay'].includes(layout)) grid.dataset.choice = layout;
  ensureHostPlaceholder();
  updateVideoGridLayout();
}

function refreshViewers() {
  if (!socket || !socket.connected || !activeRoomSessionId) return;
  socket.timeout(5000).emit('live_viewers', (err, res) => {
    if (err || !res || !res.ok) {
      if (document.getElementById('live-viewers-menu')?.dataset.inviteOnly === 'true') {
        showLiveError(res?.error || 'Unable to load viewers. Please try again.');
      }
      return;
    }
    const total = document.getElementById('live-viewers-total');
    const avatars = document.getElementById('live-viewers-avatars');
    const menu = document.getElementById('live-viewers-menu');
    if (!total || !avatars || !menu) return;
    const viewers = res.viewers || [];
    latestLiveViewers = viewers;
    renderLiveGiftTotals();
    total.textContent = String(res.total ?? viewers.length);
    avatars.innerHTML = viewers.slice(0, 1)
      .map(v => liveAvatarHtml(v.avatar_url, v.display_name || v.username, 'live-avatar live-avatar-sm'))
      .join('');
    const inviteOnly = menu.dataset.inviteOnly === 'true' && !isGuestRole();
    const listedViewers = inviteOnly
      ? viewers.filter(v => v.socketId && v.socketId !== socket.id && !stageGuestIds.has(v.socketId))
      : viewers;
    menu.replaceChildren(...listedViewers.map(v => {
      const row = document.createElement('button');
      row.type = 'button';
      row.className = 'live-viewer-row';
      row.setAttribute('role', 'menuitem');
      const level = normalizeLiveLevel(v.level);
      const levelBadge = level ? ` <span class="live-level-badge">Lv.${level}</span>` : '';
      row.innerHTML = `${liveAvatarHtml(v.avatar_url, v.display_name || v.username)}<span>${escapeHtml(v.display_name || v.username || 'Viewer')}${levelBadge}${v.platform === 'web' ? ' <b class="live-web-badge" title="W: using the website" aria-label="Using the website">W</b>' : ''}<small>@${escapeHtml(v.username || 'viewer')}</small></span>`;
      row.addEventListener('click', () => {
        menu.hidden = true;
        document.getElementById('live-viewers-btn')?.setAttribute('aria-expanded', 'false');
        if (inviteOnly) inviteLiveViewer(v.socketId, v.display_name || v.username);
        else showProfile(v.id);
      });
      return row;
    }));
    if (!listedViewers.length) {
      const empty = document.createElement('p');
      empty.className = 'live-viewers-empty';
      empty.textContent = inviteOnly ? 'No viewers available to invite.' : 'No signed-in viewers yet.';
      menu.replaceChildren(empty);
    }
    updateLiveGiftRecipients(viewers);
  });
}

function scheduleViewersRefresh() {
  clearTimeout(viewersTimer);
  viewersTimer = setTimeout(refreshViewers, 300);
}

function attachLiveHeader() {
  const chip = document.getElementById('live-host-chip');
  if (chip) {
    chip.addEventListener('click', () => showProfile(chip.dataset.userId));
  }

  const viewersBtn = document.getElementById('live-viewers-btn');
  const menu = document.getElementById('live-viewers-menu');
  if (viewersBtn && menu) {
    viewersBtn.addEventListener('click', event => {
      event.stopPropagation();
      menu.dataset.inviteOnly = 'false';
      menu.hidden = !menu.hidden;
      viewersBtn.setAttribute('aria-expanded', String(!menu.hidden));
      if (!menu.hidden) refreshViewers();
    });
    menu.addEventListener('click', event => event.stopPropagation());
    document.addEventListener('click', () => {
      menu.hidden = true;
      viewersBtn.setAttribute('aria-expanded', 'false');
    });
  }

  const shareBtn = document.getElementById('live-share-btn');
  if (shareBtn) {
    shareBtn.addEventListener('click', () => {
      const sessionId = activeBroadcastSessionId || activeRoomSessionId || selectedLiveSessionId;
      if (!sessionId) return;
      const liveTitle = document.getElementById('live-title-text')?.textContent?.trim();
      openShareDialog({
        title: 'Share this live',
        text: `🔴 Invitation to join live${liveTitle ? `: ${liveTitle}` : ''}`,
        url: `${SHARE_BASE_URL}/pages/live.html?sessionId=${encodeURIComponent(sessionId)}`,
        preview: { type: 'live', name: liveHostInfo?.name || 'Host', avatar: liveHostInfo?.avatar_url || '' }
      });
    });
  }

  const hostExit = document.getElementById('live-host-exit-btn');
  if (hostExit) {
    hostExit.addEventListener('click', () => {
      if (confirm('End your live stream?')) exitBroadcasting();
    });
  }

  updateVideoGridLayout();
}

function showLiveError(message) {
  const chatBox = document.getElementById('live-chat-messages');
  if (!chatBox) return;
  const notice = document.createElement('p');
  notice.className = 'live-chat-error';
  notice.textContent = message;
  chatBox.appendChild(notice);
  chatBox.scrollTop = chatBox.scrollHeight;
}

async function setupFriendButton(hostId) {
  const button = document.getElementById('live-add-friend-btn');
  if (!button || !hostId) return;
  const paint = rel => {
    button.hidden = false;
    button.dataset.following = rel.is_following ? '1' : '';
    button.textContent = rel.is_friend ? 'Friends \u2713' : rel.is_following ? 'Added \u2713' : '+ Add friend';
  };
  try {
    const data = await apiRequest(`/users/${encodeURIComponent(hostId)}/profile`);
    if (data.profile?.is_owner) return;
    paint(data.profile);
  } catch (_) { return; }
  button.addEventListener('click', async () => {
    button.disabled = true;
    try {
      const rel = await apiRequest(`/users/${encodeURIComponent(hostId)}/follow`, {
        method: button.dataset.following ? 'DELETE' : 'POST'
      });
      paint(rel);
    } catch (err) {
      showLiveError(err.message || 'Could not update friendship.');
    } finally {
      button.disabled = false;
    }
  });
}

function liveAvatarHtml(avatarUrl, name, cls = 'live-avatar') {
  const initial = escapeHtml(String(name || 'U').trim().charAt(0).toUpperCase() || 'U');
  const img = avatarUrl ? `<img src="${escapeHtml(API_ORIGIN + avatarUrl)}" alt="" onerror="this.remove()">` : '';
  return `<span class="${cls}">${initial}${img}</span>`;
}

function appendLiveWebBadge(element, platform) {
  if (platform !== 'web') return;
  const badge = document.createElement('span');
  badge.className = 'live-web-badge';
  badge.textContent = ' W';
  badge.title = 'W: using the website';
  badge.setAttribute('aria-label', 'Using the website');
  element.appendChild(badge);
}

const LIVE_GIFT_ICONS = Object.freeze({
  like: '👍',
  rose: '🌹',
  heart: '❤️',
  star: '⭐',
  clap: '👏',
  fire: '🔥',
  coffee: '☕',
  cake: '🍰',
  balloon: '🎈',
  diamond: '💎',
  crown: '👑',
  microphone: '🎤',
  headphones: '🎧',
  gamepad: '🎮',
  camera: '📷',
  sunglasses: '🕶️',
  rocket: '🚀',
  'super-chat': '💬',
  'treasure-box': '🎁',
  'sports-car': '🏎️',
  motorbike: '🏍️',
  'golden-ring': '💍',
  'vip-badge': '🏅',
  'magic-wand': '🪄',
  helicopter: '🚁',
  lion: '🦁',
  dragon: '🐉',
  yacht: '🛥️',
  castle: '🏰',
  galaxy: '🌌',
  meteor: '☄️',
  phoenix: '🕊️',
  'king-throne': '🪑',
  universe: '🪐',
  'legend-drop': '🌟'
});

function getLiveGiftIcon(giftId) {
  return LIVE_GIFT_ICONS[giftId] || '🎁';
}

let liveGiftAnimationSequence = 0;

function renderLiveGiftIcon(container, giftId, animated = false) {
  if (giftId !== 'rocket' && !(giftId === 'dragon' && animated)) {
    container.textContent = getLiveGiftIcon(giftId);
    return null;
  }
  const image = document.createElement('img');
  image.className = 'live-gift-art';
  image.alt = '';
  // Fragments share an image cache entry; a unique query gives each launch its own playback.
  image.src = animated
    ? `../assets/gifts/${giftId === 'dragon' ? 'dragon.webp' : 'rocket.webp'}?launch=${Date.now()}-${++liveGiftAnimationSequence}`
    : '../assets/gifts/rocket.png';
  container.appendChild(image);
  return image;
}

function normalizeLiveLevel(level) {
  if (!Number.isFinite(level)) return null;
  const parsed = Math.floor(level);
  return parsed > 0 ? parsed : null;
}

function createLiveLevelBadge(level) {
  const normalizedLevel = normalizeLiveLevel(level);
  if (!normalizedLevel) return null;
  const badge = document.createElement('span');
  badge.className = 'live-level-badge';
  badge.textContent = `Lv.${normalizedLevel}`;
  badge.setAttribute('aria-label', `Level ${normalizedLevel}`);
  return badge;
}

function createLiveStage(placeholder, isHost, hostUsername = '', title = '', hostInfo = {}) {
  const hostName = hostInfo.name || hostUsername || 'Host';
  return `
    <div class="live-stage">
      <header class="live-session-context">
        <span class="live-role-badge ${isHost ? 'is-host' : 'is-guest'}" style="display:none" aria-hidden="true"></span>
        <button type="button" class="live-host-chip" id="live-host-chip" data-user-id="${escapeHtml(hostInfo.id || '')}" aria-label="View ${escapeHtml(hostName)}'s profile">
          ${liveAvatarHtml(hostInfo.avatar, hostName, 'live-avatar live-avatar-host')}
          <span class="live-host-text"><strong>${escapeHtml(hostName)}${isHost ? '<span class="live-you-badge" hidden>You live</span>' : ''}</strong><small id="live-title-text">${escapeHtml(title)}</small></span>
        </button>
        ${isHost ? `<details class="live-grid-menu" id="live-grid-menu">
          <summary class="live-media-button">Grid</summary>
          <div class="live-grid-options" aria-label="Stage layout">
            <button type="button" data-layout="full"><span aria-hidden="true">1.</span> <span>Host only</span></button>
            <button type="button" data-layout="two"><span aria-hidden="true">2.</span> <span>Two people</span></button>
            <button type="button" data-layout="four">3. 2 × 2</button>
            <button type="button" data-layout="six">4. 3 × 2</button>
            <button type="button" data-layout="host-left"><span aria-hidden="true">5.</span> <span>Host and guests</span></button>
            <button type="button" data-layout="top-two"><span aria-hidden="true">6.</span> <span>Two above guests</span></button>
            <button type="button" data-layout="host-overlay"><span aria-hidden="true">7.</span> <span>Host with side guests</span></button>
          </div>
        </details>` : ''}
        ${isHost ? '' : '<button type="button" class="live-media-button live-header-btn" id="live-add-friend-btn" hidden>+ Add friend</button>'}
        <div class="live-viewers">
          <button type="button" class="live-viewers-btn" id="live-viewers-btn" aria-haspopup="true" aria-expanded="false"           aria-label="People watching">
            <span class="live-viewers-avatars" id="live-viewers-avatars"></span>
            <b id="live-viewers-total">0</b><span aria-hidden="true">&#9662;</span>
          </button>
          <div class="live-viewers-menu" id="live-viewers-menu" role="menu" hidden></div>
        </div>
        <span class="live-status-dot" id="live-status-dot" role="status" aria-label="Live is off" title="Live is off"></span>
        <button type="button" class="live-exit-x" id="${isHost ? 'live-host-exit-btn' : 'live-guest-exit-btn'}" aria-label="Exit live">&#10005;</button>
      </header>
      <section class="live-chat-panel" aria-label="Live chat">
        <div class="live-chat-content" id="live-chat-content">
          ${isHost ? `
            <div class="live-chat-style-controls" aria-label="Chat appearance controls">
              <label>Background <input id="chat-background-color" type="color" value="#1a1b22"></label>
              <label>Text <input id="chat-font-color" type="color" value="#ffffff"></label>
              <label class="live-chat-size-control">Size <input id="chat-font-size" type="range" min="12" max="24" value="13"><output id="chat-font-size-value">13px</output></label>
            </div>
          ` : ''}
          <div class="live-chat-box" id="live-chat-messages" aria-live="polite"></div>
        </div>
        <form class="live-controls-bar" id="live-chat-form">
          <input type="hidden" id="live-chat-name">
          <div class="live-chat-composer">
            <div class="live-settings-row" aria-label="Live media controls">
              <button type="button" class="live-media-button live-icon-button is-off" id="live-self-mute-btn" aria-pressed="false" aria-label="Start microphone" title="Start microphone"${isHost ? '' : ' hidden'}>&#127908;</button>
              ${isHost ? '' : '<button type="button" class="live-media-button" id="live-request-stage-btn">🎤 Request to Join</button>'}
              <button type="button" class="live-media-button live-icon-button is-off" id="live-enable-camera-btn" aria-label="${isHost ? 'Open camera' : 'Turn camera on'}" title="${isHost ? 'Open camera' : 'Turn camera on'}"${isHost ? '' : ' hidden'}>📷</button>
              <div class="live-media-menu" id="live-media-menu">
                <button type="button" class="live-media-button live-media-menu-toggle" id="live-media-menu-btn" aria-label="Live settings" aria-haspopup="true" aria-expanded="false" aria-controls="live-media-menu-panel">&#9881; Settings</button>
                <div class="live-media-menu-panel" id="live-media-menu-panel" aria-label="Live settings" hidden>
                  <button type="button" class="live-media-button" id="live-chat-toggle" aria-expanded="true" aria-controls="live-chat-content live-chat-input-row">Hide chat</button>
                  <button type="button" class="live-media-button" id="live-share-btn">Share live</button>
                  <button type="button" class="live-media-button" id="live-audio-devices-btn">🎧 Audio devices</button>
                  <button type="button" class="live-media-button live-media-off-button" id="live-turn-media-off-btn" hidden>${isHost ? 'Turn media off' : 'Leave stage'}</button>
                  ${isHost ? '<button type="button" class="live-media-button" id="live-stop-microphone-btn" hidden>Stop microphone</button>' : ''}
                  <button type="button" class="live-media-button live-media-image-button" id="live-select-image-btn">${isHost ? 'Choose image' : 'Use image'}</button>
                  <input id="live-image-file" type="file" accept="image/jpeg,image/png,image/webp,image/gif" hidden>
                  <button type="button" class="live-media-button live-media-off-button" id="live-remove-image-btn" hidden>Remove image</button>
                  <button type="button" class="live-media-button" id="live-switch-camera-btn" aria-label="Switch camera" hidden>Switch camera</button>
                  <button type="button" class="live-media-button" id="live-mirror-camera-btn" aria-pressed="false" title="Mirror your preview; viewers see the normal camera view" hidden>Mirror camera</button>
                  <label class="live-camera-filter" id="live-camera-filter-control" title="Effects are processed on your device and visible to live viewers" hidden>
                    <span>Filter</span>
                    <select id="live-camera-filter" aria-label="Camera filter or face effect">
                      <option value="none">None</option>
                      <option value="warm">Warm</option>
                      <option value="cool">Cool</option>
                      <option value="vivid">Vivid</option>
                      <option value="skin">Skin smoothing</option>
                      <option value="background-image">Background image...</option>
                    </select>
                  </label>
                  <input id="live-background-file" type="file" accept="image/jpeg,image/png,image/webp" hidden>
                </div>
              </div>
            </div>
            <div class="live-chat-emoji-picker" id="live-chat-emoji-picker" role="group" aria-label="Choose an emoji" hidden>
              ${['😀', '😂', '😍', '❤️', '🔥', '👏', '🎉', '👍', '🙏', '😮', '😢', '💯'].map(emoji => `
                <button type="button" class="live-chat-emoji" aria-label="${emoji}" data-emoji="${emoji}">${emoji}</button>
              `).join('')}
            </div>
            <div class="live-chat-input-row" id="live-chat-input-row">
              <button type="button" class="live-chat-emoji-toggle" aria-label="Add emoji" aria-expanded="false" aria-controls="live-chat-emoji-picker">😊</button>
              <textarea class="chat-input" id="live-chat-input" rows="1" placeholder="${placeholder}" aria-label="Write a live chat message" maxlength="500" required></textarea>
              <button type="button" class="live-chat-gift-toggle" id="live-gift-toggle" aria-expanded="false" aria-controls="live-gift-panel" title="Send a gift">🎁</button>
              <button type="submit" class="btn-live">Send</button>
            </div>
            <section class="live-gift-panel" id="live-gift-panel" hidden aria-label="Live gifts">
              <div class="live-gift-panel-header">
                <strong>Choose a gift</strong>
                <button type="button" class="live-gift-close" id="live-gift-close" aria-label="Close gifts">×</button>
              </div>
              <div class="live-gift-wallet" id="live-gift-wallet">Balance: 0 · Lv.1</div>
              <div class="live-gift-eligibility" id="live-gift-eligibility" aria-live="polite"></div>
              <div class="live-gift-controls">
                <select id="live-gift-recipient" aria-label="Gift receiver"></select>
                <button type="button" class="btn-live live-gift-send" id="live-gift-send">Send gift</button>
              </div>
              <div class="live-gift-grid" id="live-gift-grid" role="listbox" aria-label="Gift choice"></div>
              <div class="live-gift-selected" id="live-gift-selected"></div>
              <div class="live-gift-level" id="live-gift-level"></div>
              <div class="live-gift-ranking" id="live-gift-ranking"></div>
            </section>
          </div>
        </form>
      </section>
      <div class="live-video-area">
        <div class="live-gift-celebrations" id="live-gift-celebrations" aria-live="polite"></div>
        ${isHost ? `<div class="live-stage-toolbar">
          <details class="live-host-panel" id="live-host-panel">
            <summary>Manage guests <span id="live-request-count" aria-live="polite"></span></summary>
            <div class="live-host-panel-content">
              <strong>Requests</strong>
              <div id="live-guest-requests"></div>
              <strong>On stage</strong>
              <div id="live-host-guests" class="live-host-guests"></div>
            </div>
          </details>
        </div>` : ''}
        <div class="live-media-controls" aria-label="Media status">
          <div class="live-media-description">
            <strong></strong>
            <span id="live-media-status"></span>
          </div>
        </div>
        <div class="live-video-grid" id="live-video-grid" data-choice="full">
          <div class="live-video-empty" id="live-video-empty">
            <span aria-hidden="true">📹</span>
          </div>
        </div>
      </div>
    </div>
  `;
}

function attachLiveChatForm(sessionId) {
  const currentUser = JSON.parse(localStorage.getItem('vynzo_user') || '{}');
  let guestName = localStorage.getItem('vynzo_chat_name');
  if (!currentUser.id && !guestName) {
    guestName = `Guest-${Math.floor(1000 + Math.random() * 9000)}`;
    localStorage.setItem('vynzo_chat_name', guestName);
  }

  const nameInput = document.getElementById('live-chat-name');
  nameInput.value = currentUser.id
    ? (currentUser.display_name || currentUser.username || 'Member').slice(0, 24)
    : guestName;
  nameInput.readOnly = Boolean(currentUser.id);

  if (!currentUser.id) {
    nameInput.addEventListener('change', () => {
      const name = nameInput.value.trim().slice(0, 24);
      nameInput.value = name || guestName;
      guestName = nameInput.value;
      localStorage.setItem('vynzo_chat_name', guestName);
    });
  }

  const chatForm = document.getElementById('live-chat-form');
  const input = document.getElementById('live-chat-input');
  const resizeComposer = attachChatComposer(input, chatForm);
  const emojiToggle = chatForm.querySelector('.live-chat-emoji-toggle');
  const emojiPicker = chatForm.querySelector('.live-chat-emoji-picker');

  emojiToggle.addEventListener('click', () => {
    const isExpanded = emojiToggle.getAttribute('aria-expanded') === 'true';
    emojiToggle.setAttribute('aria-expanded', String(!isExpanded));
    emojiPicker.hidden = isExpanded;
    if (!isExpanded) input.focus();
  });

  emojiPicker.addEventListener('click', (event) => {
    const emojiButton = event.target.closest('[data-emoji]');
    if (!emojiButton) return;

    const emoji = emojiButton.dataset.emoji;
    if (input.value.length + emoji.length > input.maxLength) return;

    const start = input.selectionStart ?? input.value.length;
    const end = input.selectionEnd ?? start;
    input.setRangeText(emoji, start, end, 'end');
    resizeComposer();
    input.focus();
    emojiPicker.hidden = true;
    emojiToggle.setAttribute('aria-expanded', 'false');
  });

  input.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && !emojiPicker.hidden) {
      emojiPicker.hidden = true;
      emojiToggle.setAttribute('aria-expanded', 'false');
      emojiToggle.focus();
    }
  });

  chatForm.addEventListener('submit', (event) => {
    event.preventDefault();
    const content = input.value.trim();
    const username = nameInput.value.trim();
    if (!content || !username) return;
    if (!socket.connected || activeRoomSessionId !== sessionId) {
      showLiveError('You are not connected to this live chat yet. Your message is still in the box.');
      if (socket.connected) joinLiveRoom(sessionId);
      else socket.connect();
      return;
    }

    socket.timeout(5000).emit('live_chat_message', {
      sessionId,
      username,
      content
    }, (err, result) => {
      if (err || !result || !result.ok) {
        showLiveError(result?.error || 'Message was not sent. Please try again.');
        return;
      }
      input.value = '';
      resizeComposer();
      emojiPicker.hidden = true;
      emojiToggle.setAttribute('aria-expanded', 'false');
    });
  });

  attachLiveGiftControls(sessionId);
}

function attachLiveGiftControls(sessionId) {
  const toggle = document.getElementById('live-gift-toggle');
  const panel = document.getElementById('live-gift-panel');
  const closeButton = document.getElementById('live-gift-close');
  const recipientSelect = document.getElementById('live-gift-recipient');
  const giftGrid = document.getElementById('live-gift-grid');
  const selectedGift = document.getElementById('live-gift-selected');
  const sendButton = document.getElementById('live-gift-send');
  if (!toggle || !panel || !closeButton || !recipientSelect || !giftGrid || !selectedGift || !sendButton) return;

  const updateSelectedGift = giftId => {
    const gift = LIVE_GIFT_CATALOG.find(item => item.id === giftId) || LIVE_GIFT_CATALOG[0] || null;
    if (!gift) return;
    selectedLiveGiftId = gift.id;
    giftGrid.querySelectorAll('.live-gift-item').forEach(button => {
      const active = button.dataset.giftId === selectedLiveGiftId;
      button.classList.toggle('is-selected', active);
      button.setAttribute('aria-selected', String(active));
    });
    selectedGift.textContent = `Selected: ${gift.name} · ${gift.points} ${gift.points === 1 ? 'point' : 'points'}${gift.animated ? ' ✨' : ''}`;
  };

  giftGrid.replaceChildren(...LIVE_GIFT_CATALOG.map(gift => {
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'live-gift-item';
    button.dataset.giftId = gift.id;
    button.setAttribute('role', 'option');
    button.setAttribute('aria-label', `${gift.name}, ${gift.points} ${gift.points === 1 ? 'point' : 'points'}${gift.animated ? ', animated' : ''}`);
    button.innerHTML = `<span class="live-gift-icon" aria-hidden="true"></span><span class="live-gift-name">${escapeHtml(gift.name)}</span><span class="live-gift-points">${gift.points} ${gift.points === 1 ? 'point' : 'points'}${gift.animated ? ' ✨' : ''}</span>`;
    renderLiveGiftIcon(button.querySelector('.live-gift-icon'), gift.id);
    button.addEventListener('click', () => updateSelectedGift(gift.id));
    return button;
  }));
  updateSelectedGift(selectedLiveGiftId);

  updateLiveGiftRecipients(latestLiveViewers);
  renderLiveGiftWallet();
  renderLiveGiftRankings();

  const setOpen = (open, restoreFocus = true) => {
    panel.hidden = !open;
    toggle.setAttribute('aria-expanded', String(open));
    if (open) closeButton.focus();
    else if (restoreFocus) toggle.focus();
  };

  toggle.addEventListener('click', () => setOpen(panel.hidden));
  closeButton.addEventListener('click', () => setOpen(false));
  panel.addEventListener('keydown', event => {
    if (event.key === 'Escape') {
      event.preventDefault();
      setOpen(false);
    }
  });

  sendButton.addEventListener('click', () => {
    const receiverSocketId = recipientSelect.value;
    const giftId = selectedLiveGiftId;
    if (!receiverSocketId || !giftId) {
      showLiveError('Select a receiver and gift first.');
      return;
    }
    sendButton.disabled = true;
    sendButton.dataset.sending = 'true';
    const timer = setTimeout(() => {
      showLiveError('Gift delivery is taking longer than expected. Please wait or reload before retrying.');
    }, 30000);
    socket.emit('live_send_gift', {
      sessionId,
      receiverSocketId,
      giftId
    }, result => {
      clearTimeout(timer);
      delete sendButton.dataset.sending;
      updateLiveGiftRecipients(latestLiveViewers);
      if (!result?.ok) {
        showLiveError(result?.error || 'Gift delivery could not be confirmed. Retry the same gift.');
        return;
      }
      setOpen(false, !panel.hidden);
    });
  });
}

function updateLiveGiftRecipients(viewers = []) {
  const recipientSelect = document.getElementById('live-gift-recipient');
  if (!recipientSelect) return;

  const sendButton = document.getElementById('live-gift-send');
  const eligibility = document.getElementById('live-gift-eligibility');
  const canSend = !isGuestRole() || guestOnStage;
  if (eligibility) eligibility.textContent = canSend ? 'Gifts can be sent to people on stage.' : 'Join the stage to send gifts.';
  const me = JSON.parse(localStorage.getItem('vynzo_user') || '{}');
  const existing = recipientSelect.value;
  const options = [];

  for (const viewer of viewers) {
    if (!viewer?.socketId) continue;
    if (viewer.socketId !== liveHostSocketId && !stageGuestIds.has(viewer.socketId)) continue;
    if (socket?.id && viewer.socketId === socket.id) continue;
    if (me?.id && viewer.id && viewer.id === me.id) continue;
    options.push(viewer);
  }

  recipientSelect.replaceChildren(...options.map(viewer => {
    const option = document.createElement('option');
    option.value = viewer.socketId;
    const level = normalizeLiveLevel(viewer.level);
    const levelLabel = level ? ` · Lv.${level}` : '';
    option.textContent = `${viewer.display_name || viewer.username || 'Viewer'}${levelLabel}${viewer.platform === 'web' ? ' W' : ''}`;
    return option;
  }));

  if (!options.length) {
    const empty = document.createElement('option');
    empty.value = '';
    empty.textContent = 'No other people on stage';
    recipientSelect.replaceChildren(empty);
    recipientSelect.disabled = true;
    if (sendButton) sendButton.disabled = true;
    return;
  }

  recipientSelect.disabled = false;
  if (sendButton) sendButton.disabled = !canSend || sendButton.dataset.sending === 'true';
  if (existing && options.some(item => item.socketId === existing)) recipientSelect.value = existing;
}

function renderLiveGiftWallet() {
  const wallet = document.getElementById('live-gift-wallet');
  const level = document.getElementById('live-gift-level');
  if (!wallet || !level) return;
  const progress = pointsToLevelProgress(liveGiftWallet.spent || 0);
  wallet.textContent = `Balance: ${liveGiftWallet.balance || 0} · Lv.${progress.level}`;
  level.textContent = `Spent: ${progress.points} · Next Lv in ${progress.pointsNeededForNext} points`;
}

function renderLiveGiftRankings() {
  const el = document.getElementById('live-gift-ranking');
  if (!el) return;
  const topGifter = liveGiftRankings.gifters?.[0];
  const topReceiver = liveGiftRankings.receivers?.[0];
  const gifterText = topGifter
    ? `Top gifter: ${topGifter.gifterName} (${topGifter.points})`
    : 'Top gifter: —';
  const receiverText = topReceiver
    ? `Top receiver: ${topReceiver.receiverName} (${topReceiver.points})`
    : 'Top receiver: —';
  el.textContent = `${gifterText} · ${receiverText}`;
}

function resetLiveGiftTotalsForSession(sessionId) {
  if (liveGiftTotalsSessionId === sessionId) return;
  liveGiftTotalsSessionId = sessionId;
  liveGiftTotals = [];
  latestLiveViewers = [];
}

function renderLiveGiftTotals() {
  const selfId = JSON.parse(localStorage.getItem('vynzo_user') || '{}').id;
  document.querySelectorAll('.live-video-frame').forEach(frame => {
    const socketId = frame.dataset.peerId === 'self' ? socket?.id : frame.dataset.peerId;
    const viewer = latestLiveViewers.find(item => item.socketId === socketId);
    const userId = frame.dataset.peerId === 'self' ? selfId : viewer?.id;
    const total = liveGiftTotals.find(item =>
      (userId && item.userId === userId) || (socketId && item.socketId === socketId)
    );
    const badge = frame.querySelector('.live-video-gift-total');
    if (!badge) return;
    const points = total?.points || 0;
    badge.hidden = !points;
    badge.textContent = `🎁 ${points}`;
    badge.setAttribute('aria-label', `${points} gift points received`);
  });
}

function renderLiveGiftMessage(event) {
  const chatBox = document.getElementById('live-chat-messages');
  if (!chatBox) return;
  const row = document.createElement('div');
  row.className = 'live-chat-message live-chat-system live-gift-message';
  const icon = document.createElement('span');
  icon.className = 'live-gift-message-icon';
  icon.setAttribute('aria-hidden', 'true');
  renderLiveGiftIcon(icon, event.giftId);
  const message = document.createElement('span');
  message.className = 'live-gift-message-copy';
  message.textContent = `${event.senderName} sent ${event.giftName} (${event.points}) to ${event.receiverName}`;
  row.append(icon, message);
  if (event.animated) row.classList.add('is-animated');
  chatBox.appendChild(row);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function showLiveGiftCelebration(event) {
  const isRocket = event.giftId === 'rocket' && event.points === 100;
  if (!isRocket && (!event.animated || event.points <= 100)) return;
  const isDragon = event.giftId === 'dragon';
  const container = document.getElementById('live-gift-celebrations');
  if (!container) return;
  const celebration = document.createElement('div');
  celebration.className = 'live-gift-celebration';
  if (isRocket) celebration.classList.add('is-rocket');
  const icon = document.createElement('span');
  icon.className = 'live-gift-celebration-icon';
  icon.setAttribute('aria-hidden', 'true');
  const reducedMotion = typeof window !== 'undefined'
    && window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  if (isDragon && !reducedMotion) celebration.classList.add('is-dragon');
  const image = renderLiveGiftIcon(icon, event.giftId, (isRocket || isDragon) && !reducedMotion);
  const description = document.createElement('span');
  description.className = 'live-gift-celebration-copy';
  description.textContent = `${event.senderName} sent ${event.giftName} (${event.points}) to ${event.receiverName}`;
  celebration.append(icon, description);
  const show = () => {
    container.appendChild(celebration);
    if (isDragon) {
      // CC0 sound by trazzz123: https://opengameart.org/content/cc0-deep-monster-roar
      const sound = new Audio('../assets/gifts/dragon-roar.wav');
      sound.volume = 0.6;
      sound.play().catch(error => console.warn('Unable to play the dragon gift sound:', error));
    }
    setTimeout(() => celebration.remove(), 3500);
  };
  if (image) {
    const timeout = setTimeout(() => {
      console.error(`The ${event.giftId} gift image did not load.`);
      image.onload = null;
      image.onerror = null;
      icon.textContent = getLiveGiftIcon(event.giftId);
      show();
    }, 15000);
    image.onload = () => {
      clearTimeout(timeout);
      show();
    };
    image.onerror = () => {
      clearTimeout(timeout);
      console.error(`Unable to load the ${event.giftId} gift image.`);
      icon.textContent = getLiveGiftIcon(event.giftId);
      show();
    };
  } else {
    show();
  }
}

let liveGridResizeObserver = null;

function attachLiveMediaControls() {
  const stage = document.querySelector('.live-stage');
  const chatToggle = document.getElementById('live-chat-toggle');
  chatToggle?.addEventListener('click', () => {
    const collapsed = stage.classList.toggle('is-chat-collapsed');
    chatToggle.setAttribute('aria-expanded', String(!collapsed));
    chatToggle.textContent = collapsed ? 'Show chat' : 'Hide chat';
    updateVideoGridLayout();
  });
  const gridMenu = document.getElementById('live-grid-menu');
  if (liveGridResizeObserver) liveGridResizeObserver.disconnect();
  const liveGrid = document.getElementById('live-video-grid');
  if (liveGrid && typeof ResizeObserver !== 'undefined') {
    liveGridResizeObserver = new ResizeObserver(() => updateVideoGridLayout());
    liveGridResizeObserver.observe(liveGrid);
  }
  gridMenu?.querySelectorAll('[data-layout]').forEach(button => {
    button.addEventListener('click', () => {
      button.disabled = true;
      socket.timeout(5000).emit('live_set_layout', button.dataset.layout, (error, result) => {
        button.disabled = false;
        updateVideoGridLayout();
        if (error || !result?.ok) {
          showLiveError(result?.error || 'Unable to change the stage layout. Please try again.');
          return;
        }
        gridMenu.open = false;
      });
    });
  });
  document.getElementById('live-audio-devices-btn')?.addEventListener('click', () => audioDevices.open());
  const cameraButton = document.getElementById('live-enable-camera-btn');
  const imageButton = document.getElementById('live-select-image-btn');
  const imageInput = document.getElementById('live-image-file');
  const removeImageButton = document.getElementById('live-remove-image-btn');
  const requestStageButton = document.getElementById('live-request-stage-btn');
  const offButton = document.getElementById('live-turn-media-off-btn');
  const mirrorButton = document.getElementById('live-mirror-camera-btn');
  const filterSelect = document.getElementById('live-camera-filter');
  const backgroundInput = document.getElementById('live-background-file');
  if (!cameraButton || !imageInput || !offButton) return;

  const menu = document.getElementById('live-media-menu');
  const menuButton = document.getElementById('live-media-menu-btn');
  const menuPanel = document.getElementById('live-media-menu-panel');
  const setMenuOpen = (open) => {
    if (!menuPanel || !menuButton) return;
    menuPanel.hidden = !open;
    menuButton.setAttribute('aria-expanded', String(open));
    if (open) {
      const rect = menuButton.getBoundingClientRect();
      const viewportWidth = document.documentElement.clientWidth;
      const viewportHeight = document.documentElement.clientHeight;
      menuPanel.style.bottom = `${Math.max(8, viewportHeight - rect.top + 6)}px`;
      if (getComputedStyle(menuButton).direction === 'rtl') {
        menuPanel.style.right = 'auto';
        menuPanel.style.left = `${Math.max(8, Math.min(rect.left, viewportWidth - menuPanel.offsetWidth - 8))}px`;
      } else {
        menuPanel.style.left = 'auto';
        menuPanel.style.right = `${Math.max(8, Math.min(viewportWidth - rect.right, viewportWidth - menuPanel.offsetWidth - 8))}px`;
      }
      menuPanel.style.maxHeight = `${Math.max(80, rect.top - 16)}px`;
    }
  };
  if (menu && menuButton && menuPanel) {
    menuButton.addEventListener('click', (event) => {
      event.stopPropagation();
      setMenuOpen(menuPanel.hidden);
    });
    menuPanel.addEventListener('click', (event) => {
      if (event.target.closest('button')) setMenuOpen(false);
    });
    menuPanel.addEventListener('change', () => setMenuOpen(false));
    document.addEventListener('click', (event) => {
      if (!menu.contains(event.target)) setMenuOpen(false);
    });
    document.addEventListener('keydown', (event) => {
      if (event.key === 'Escape') setMenuOpen(false);
    });
  }

  cameraButton.addEventListener('click', () => {
    if (localVideoTrack && (!isGuestRole() || guestOnStage)) turnCameraOff();
    else enableLocalCamera();
  });
  document.getElementById('live-switch-camera-btn')?.addEventListener('click', async event => {
    if (cameraFilterSetup) {
      showLiveError('Wait for the camera filter to finish before switching cameras.');
      return;
    }
    const button = event.currentTarget;
    button.disabled = true;
    if (filterSelect) filterSelect.disabled = true;
    if (mirrorButton) mirrorButton.disabled = true;
    try { await cameraSwitcher.switchCamera(); }
    finally {
      button.disabled = false;
      if (filterSelect) filterSelect.disabled = false;
      if (mirrorButton) mirrorButton.disabled = false;
    }
  });
  if (filterSelect) filterSelect.addEventListener('change', () => {
    if (filterSelect.value === 'background-image') {
      filterSelect.value = cameraFilterName;
      backgroundInput?.click();
    } else applyLocalCameraFilter(filterSelect.value);
  });
  if (backgroundInput) backgroundInput.addEventListener('change', async () => {
    const file = backgroundInput.files?.[0];
    backgroundInput.value = '';
    if (!file) return;
    if (!['image/jpeg', 'image/png', 'image/webp'].includes(file.type) || file.size > 10 * 1024 * 1024) {
      showLiveError('Choose a JPEG, PNG or WebP image smaller than 10 MB.');
      return;
    }
    const generation = cameraFilterGeneration;
    const source = cameraStream?.getVideoTracks()[0];
    const url = URL.createObjectURL(file);
    const image = new Image();
    try {
      image.src = url;
      await image.decode();
      if (!image.naturalWidth || !image.naturalHeight || image.naturalWidth * image.naturalHeight > 32000000) {
        throw new Error('Image dimensions are too large.');
      }
      if (generation !== cameraFilterGeneration || !source || !cameraStream?.getVideoTracks().includes(source)) {
        showLiveError('Background selection was cancelled because your camera changed.');
        return;
      }
      await applyLocalCameraFilter('background-image', image);
    } catch (error) {
      console.error('Unable to open background image:', error);
      showLiveError('Could not open this background image. Choose a different image.');
    } finally {
      URL.revokeObjectURL(url);
    }
  });
  if (mirrorButton) {
    mirrorButton.addEventListener('click', async () => {
      cameraMirrored = !cameraMirrored;
      if (cameraFilter && cameraFilterName !== 'none') cameraFilter.setMirror(cameraMirrored);
      else await applyLocalCameraFilter('none');
      applyCameraMirror();
    });
  }
  if (imageButton) imageButton.addEventListener('click', () => imageInput.click());
  if (removeImageButton) removeImageButton.addEventListener('click', turnCameraOff);
  if (requestStageButton) requestStageButton.addEventListener('click', () => enableLocalCamera());
  const guestExit = document.getElementById('live-guest-exit-btn');
  if (guestExit) {
    guestExit.addEventListener('click', () => {
      try {
        if (socket && selectedLiveSessionId) socket.emit('leave_live_room', selectedLiveSessionId);
        activeRoomSessionId = null;
        selectedLiveSessionId = null;
        closeAllPeerConnections();
        stopLocalMedia().catch(() => {});
      } finally {
        window.location.replace('../index.html');
      }
    });
  }
  imageInput.addEventListener('change', () => {
    const image = imageInput.files && imageInput.files[0];
    imageInput.value = '';
    if (image) useLocalImage(image);
  });
  offButton.addEventListener('click', () => stopLocalMedia());
  const selfMute = document.getElementById('live-self-mute-btn');
  if (selfMute) {
    selfMute.addEventListener('click', toggleSelfMute);
  }
  document.getElementById('live-stop-microphone-btn')?.addEventListener('click', stopHostMicrophone);
}

async function turnCameraOff() {
  stopCameraFilter();
  stopImageSource();
  if (cameraStream) {
    cameraStream.getVideoTracks().forEach(track => {
      track.stop();
      cameraStream.removeTrack(track);
    });
    localAudioTrack = cameraStream.getAudioTracks()[0] || null;
    if (!localAudioTrack) cameraStream = null;
  }
  localVideoTrack = null;
  updateLocalMediaControls('');
  try {
    await publishLocalMedia();
  } catch (err) {
    console.error('Unable to turn off the camera:', err);
    showLiveError('Unable to turn off the camera. Please try again.');
  }
}

async function enableLocalCamera(acceptInvite = false) {
  if (!isGuestRole() && hostMicrophoneStarting) {
    showLiveError('Wait for the microphone to start before opening the camera.');
    return;
  }
  const joiningStage = isGuestRole() && !guestOnStage;
  if (!(await requestGuestSlot(acceptInvite))) return;
  const stageGeneration = guestStageGeneration;
  if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    showLiveError('Camera access is not available in this browser.');
    return;
  }

  if (joiningStage) {
    // Guests join with the camera off; they open it afterwards.
    if (!isGuestRole()) {
      hostCameraStarting = true;
      applyMute();
    }
    try {
      const audioStream = await navigator.mediaDevices.getUserMedia({ audio: audioDevices.audioConstraints(HD_AUDIO_CONSTRAINTS) });
      if (isGuestRole() && (stageGeneration !== guestStageGeneration || !guestOnStage)) {
        audioStream.getTracks().forEach(track => track.stop());
        return;
      }
      stopCameraFilter();
      stopImageSource();
      if (cameraStream) cameraStream.getTracks().forEach(track => track.stop());
      cameraStream = audioStream;
      localVideoTrack = null;
      localAudioTrack = audioStream.getAudioTracks()[0] || null;
      applyMute();
      await publishLocalMedia();
    } catch (err) {
      console.warn('Microphone unavailable for guest:', err.message);
      showLiveError('The host accepted you, but microphone access was blocked. Allow the microphone in your browser settings to talk.');
    }
    const cameraBtn = document.getElementById('live-enable-camera-btn');
    if (cameraBtn) cameraBtn.textContent = '📷 Turn camera on';
    updateLocalMediaControls('');
    return;
  }

  try {
    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ video: HD_VIDEO_CONSTRAINTS, audio: localAudioTrack || (!isGuestRole() && hostMicrophoneStopped) ? false : audioDevices.audioConstraints(HD_AUDIO_CONSTRAINTS) });
    } catch (audioError) {
      if (localAudioTrack || (!isGuestRole() && hostMicrophoneStopped)) throw audioError;
      console.warn('Microphone unavailable; trying camera without audio:', audioError.message);
      stream = await navigator.mediaDevices.getUserMedia({ video: HD_VIDEO_CONSTRAINTS });
      showLiveError('Camera is on, but microphone access is unavailable.');
    }
    if (isGuestRole() && (stageGeneration !== guestStageGeneration || !guestOnStage)) {
      stream.getTracks().forEach(track => track.stop());
      return;
    }
    stopCameraFilter();
    stopImageSource();
    if (cameraStream) {
      cameraStream.getTracks().forEach(track => {
        if (track === localAudioTrack) stream.addTrack(track);
        else track.stop();
      });
    }
    cameraStream = stream;
    localVideoTrack = stream.getVideoTracks()[0] || null;
    localAudioTrack = stream.getAudioTracks()[0] || null;
    applyMute();
    await publishLocalMedia();
    if (cameraMirrored) await applyLocalCameraFilter('none');
    updateLocalMediaControls('');
  } catch (err) {
    console.error('Unable to access the live camera:', err);
    showLiveError('Unable to open the camera. Check browser permissions, or choose an image instead.');
  } finally {
    hostCameraStarting = false;
    applyMute();
  }
}

async function useLocalImage(file) {
  if (!(await requestGuestSlot())) return;
  const stageGeneration = guestStageGeneration;
  if (/\.(heic|heif)$/i.test(file.name || '') || /hei[cf]/i.test(file.type || '')) {
    showLiveError('HEIC photos cannot be shown live. Choose a JPEG, PNG, WebP or GIF image.');
    return;
  }
  if (file.type && !LIVE_IMAGE_TYPES.includes(file.type)) {
    showLiveError('Choose a JPEG, PNG, WebP or GIF image.');
    return;
  }
  if (file.size > 10 * 1024 * 1024) {
    showLiveError('Choose an image smaller than 10 MB.');
    return;
  }

  const objectUrl = URL.createObjectURL(file);
  const image = new Image();
  try {
    await new Promise((resolve, reject) => {
      image.onload = resolve;
      image.onerror = reject;
      image.src = objectUrl;
    });
  } catch (err) {
    URL.revokeObjectURL(objectUrl);
    showLiveError('This image could not be opened. Choose a JPEG, PNG, WebP or GIF image.');
    return;
  }
  if (!image.naturalWidth || !image.naturalHeight) {
    URL.revokeObjectURL(objectUrl);
    showLiveError('This image could not be opened. Choose a different image.');
    return;
  }
  if (isGuestRole() && (stageGeneration !== guestStageGeneration || !guestOnStage)) {
    URL.revokeObjectURL(objectUrl);
    return;
  }

  const box = document.querySelector?.('.live-video-frame[data-peer-id="self"]') || document.querySelector?.('.live-video-grid');
  const size = liveImageCanvasSize(box?.getBoundingClientRect?.(), image.naturalWidth, image.naturalHeight);
  const composed = document.createElement('canvas');
  composed.width = size.width;
  composed.height = size.height;
  const composedContext = composed.getContext('2d');
  const canvas = document.createElement('canvas');
  canvas.width = size.width;
  canvas.height = size.height;
  const context = canvas.getContext('2d');
  if (!context || !composedContext) {
    URL.revokeObjectURL(objectUrl);
    showLiveError('Unable to prepare this image for livestreaming.');
    return;
  }
  drawImageToFitBox(composedContext, image, size.width, size.height);

  // The capture canvas must keep changing for captureStream to keep emitting frames.
  const drawImageFrame = () => {
    context.drawImage(composed, 0, 0);
    imageAnimationFrame = requestAnimationFrame(drawImageFrame);
  };
  context.drawImage(composed, 0, 0);
  let nextImageStream;
  try {
    nextImageStream = canvas.captureStream(10);
    if (!nextImageStream.getVideoTracks()[0]) throw new Error('No image video track was created.');
  } catch (err) {
    if (nextImageStream) nextImageStream.getTracks().forEach(track => track.stop());
    URL.revokeObjectURL(objectUrl);
    console.error('Unable to prepare image video:', err);
    showLiveError('This browser cannot share images as live video.');
    return;
  }
  stopCameraFilter();
  stopImageSource();
  if (cameraStream) {
    cameraStream.getVideoTracks().forEach(track => {
      track.stop();
      cameraStream.removeTrack(track);
    });
    localAudioTrack = cameraStream.getAudioTracks()[0] || null;
    if (!localAudioTrack) cameraStream = null;
  }
  imageStream = nextImageStream;
  imageObjectUrl = objectUrl;
  imageAnimationFrame = requestAnimationFrame(drawImageFrame);
  localVideoTrack = imageStream.getVideoTracks()[0] || null;
  updateLocalMediaControls(`Sharing ${file.name} with everyone.`);

  try {
    await publishLocalMedia();
  } catch (err) {
    console.error('Unable to share the selected image:', err);
    showLiveError('Unable to share this image. Please try again.');
  }
}

const LIVE_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];

// Matches the camera box shape so a shared image fills the tile like camera video does.
function liveImageCanvasSize(box, imageWidth, imageHeight) {
  const ratio = box?.width > 0 && box?.height > 0 ? box.width / box.height : imageWidth / imageHeight;
  const shape = Math.min(16 / 9, Math.max(9 / 16, ratio || 1));
  return shape >= 1
    ? { width: 1280, height: Math.round(1280 / shape) }
    : { width: Math.round(1280 * shape), height: 1280 };
}

function drawImageToFitBox(context, image, width, height) {
  const imageWidth = image.naturalWidth;
  const imageHeight = image.naturalHeight;
  const cover = Math.max(width / imageWidth, height / imageHeight);
  const contain = Math.min(width / imageWidth, height / imageHeight);
  const drawScaled = scale => {
    const drawWidth = imageWidth * scale;
    const drawHeight = imageHeight * scale;
    context.drawImage(image, (width - drawWidth) / 2, (height - drawHeight) / 2, drawWidth, drawHeight);
  };
  // Close shapes fill the box; very different shapes stay whole over a blurred fill instead of being cut off.
  if (cover / contain <= 1.15) {
    drawScaled(cover);
    return;
  }
  context.fillStyle = '#0b0716';
  context.fillRect(0, 0, width, height);
  if ('filter' in context) {
    context.filter = 'blur(32px) brightness(0.6)';
    drawScaled(cover * 1.1);
    context.filter = 'none';
  }
  drawScaled(contain);
}

async function publishLocalMedia() {
  if (socket?.connected && activeRoomSessionId) {
    socket.emit('live_camera_state', { enabled: Boolean(localVideoTrack), image: Boolean(localVideoTrack && imageStream) });
  }
  if (localVideoTrack) {
    const tile = ensureVideoTile('self', true);
    tile.frame.dataset.mediaSource = imageStream ? 'image' : 'camera';
    tile.video.srcObject = new MediaStream([localVideoTrack]);
    tile.status.hidden = true;
    setTileCameraOff(tile, false);
    tile.video.play().catch((err) => {
      console.error('Unable to start local media preview:', err);
      showLiveError('Your media is being shared, but its preview could not start.');
    });
  } else if (guestOnStage && myStageInfo) {
    const tile = ensureVideoTile('self', true);
    tile.video.srcObject = null;
    setTileCameraOff(tile, true);
    showStageGuestTile('self', myStageInfo, true);
  } else {
    const tile = document.querySelector('.live-video-frame[data-peer-id="self"]');
    if (tile) {
      const video = tile.querySelector('video');
      video.srcObject = null;
      setTileCameraOff({ frame: tile, video }, true);
    }
    if (isGuestRole()) removeVideoTile('self');
    else ensureHostPlaceholder();
  }

  await Promise.all(Object.entries(peerSenders).map(async ([socketId, senders]) => {
    const connection = peerConnections[socketId];
    if (!connection || connection.connectionState === 'closed') return;
    await Promise.all([
      senders.video ? senders.video.replaceTrack(localVideoTrack) : Promise.resolve(),
      senders.audio ? senders.audio.replaceTrack(localAudioTrack) : Promise.resolve()
    ]);
  }));
  await Promise.all(Object.keys(peerConnections).map(requestPeerNegotiation));
}

let guestOnStage = false;
let guestStageGeneration = 0;

function isGuestRole() {
  return !!document.querySelector('.live-role-badge.is-guest');
}

let guestRequestPending = false;

function requestGuestSlot(acceptInvite = false) {
  if (!isGuestRole() || guestOnStage) return Promise.resolve(true);
  if (guestRequestPending) {
    showLiveError('Your request is already waiting for the host.');
    return Promise.resolve(false);
  }
  return new Promise((resolve) => {
    // Listen before emitting: the host can accept before the server acknowledges the request.
    guestRequestPending = true;
    updateLocalMediaControls('Request sent. Waiting for the host to accept...');
    let timer = null;
    let finished = false;
    const finish = (approved, message, notifyHost = true) => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      socket.off('live_guest_approved', onApproved);
      socket.off('live_guest_denied', onDenied);
      socket.off('live_remove_from_stage', onRemoved);
      socket.off('live_stage_guest_left', onStageLeft);
      guestRequestPending = false;
      if (approved) {
        guestOnStage = true;
        updateLiveGiftRecipients(latestLiveViewers);
        updateLocalMediaControls('');
      }
      else {
        if (message !== 'NOEMIT' && notifyHost) socket.emit('live_guest_leave');
        showLiveError(message === 'NOEMIT' ? 'Could not send your request. Please try again.' : message);
        updateLocalMediaControls('');
      }
      resolve(approved);
    };
    const onApproved = ({ info } = {}) => {
      if (finished) return;
      if (info?.socketId && info.socketId === socket.id) {
        myStageInfo = info;
        stageGuestIds.add(info.socketId);
        showStageGuestTile('self', info, true);
      }
      finish(true);
    };
    const onDenied = ({ reason } = {}) => finish(false, reason || 'The host declined your request.');
    const onRemoved = () => finish(false, 'The host removed you from the stage. You can continue watching.', false);
    const onStageLeft = ({ socketId } = {}) => {
      if (socketId === socket.id) onRemoved();
    };
    socket.on('live_guest_approved', onApproved);
    socket.on('live_guest_denied', onDenied);
    socket.on('live_remove_from_stage', onRemoved);
    socket.on('live_stage_guest_left', onStageLeft);
    timer = setTimeout(() => finish(false, 'The host did not respond. Try again.'), 90000);

    socket.timeout(30000).emit('live_guest_join', { acceptInvite }, (err, result) => {
      if (!err && result && result.ok && result.approved) {
        finish(true);
      } else if (!err && (!result || !result.ok)) {
        showLiveError((result && result.error) || 'Could not send your request. Please try again.');
        finish(false, 'NOEMIT');
      }
      // On a slow acknowledgement, keep waiting: the request may already be with the host.
    });
  });
}

async function stopLocalMedia(notifyHost = true) {
  hostMicrophoneGeneration++;
  guestStageGeneration++;
  if (guestOnStage) {
    guestOnStage = false;
    updateLiveGiftRecipients(latestLiveViewers);
    if (socket && notifyHost) socket.emit('live_guest_leave');
  }
  stopCameraFilter();
  stopImageSource();
  if (cameraStream) {
    cameraStream.getTracks().forEach(track => track.stop());
    cameraStream = null;
  }
  localVideoTrack = null;
  localAudioTrack = null;
  guestMuted = false;
  updateLocalMediaControls('');
  try {
    await publishLocalMedia();
    const isGuest = !!document.querySelector('.live-role-badge.is-guest');
    const cameraBtn = document.getElementById('live-enable-camera-btn');
    if (isGuest && cameraBtn) cameraBtn.textContent = '🎤 Request to Join';
  } catch (err) {
    console.error('Unable to turn off live media:', err);
    showLiveError('Unable to stop sharing media with other participants.');
  }
}

function stopImageSource() {
  if (imageAnimationFrame !== null) {
    cancelAnimationFrame(imageAnimationFrame);
    imageAnimationFrame = null;
  }
  if (imageStream) {
    imageStream.getTracks().forEach(track => track.stop());
    imageStream = null;
  }
  if (imageObjectUrl) {
    URL.revokeObjectURL(imageObjectUrl);
    imageObjectUrl = null;
  }
}

function updateLocalMediaControls(message) {
  const status = document.getElementById('live-media-status');
  const offButton = document.getElementById('live-turn-media-off-btn');
  const removeImageButton = document.getElementById('live-remove-image-btn');
  const requestStageButton = document.getElementById('live-request-stage-btn');
  const guest = isGuestRole();
  if (status) status.textContent = message || (guest && guestOnStage ? 'You are on stage' : '');
  if (offButton) offButton.hidden = !guest || !guestOnStage;
  if (removeImageButton) removeImageButton.hidden = !imageStream;
  if (requestStageButton) {
    requestStageButton.hidden = !guest || guestOnStage;
    requestStageButton.disabled = guestRequestPending;
    requestStageButton.textContent = guestRequestPending ? 'Waiting for host…' : '🎤 Request to Join';
  }
  const cameraButton = document.getElementById('live-enable-camera-btn');
  if (cameraButton) {
    cameraButton.hidden = guest && !guestOnStage;
    const cameraLabel = localVideoTrack ? 'Turn camera off' : (guest ? 'Turn camera on' : 'Open camera');
    cameraButton.textContent = '📷';
    cameraButton.setAttribute('aria-label', cameraLabel);
    cameraButton.setAttribute('title', cameraLabel);
    cameraButton.classList?.toggle('is-off', !localVideoTrack);
  }
  applyCameraMirror();
  applyMute();
  updateVideoGridLayout();
}

function applyCameraMirror() {
  const mirrorButton = document.getElementById('live-mirror-camera-btn');
  const hasCameraTrack = Boolean(
    cameraStream && localVideoTrack &&
    (cameraStream.getVideoTracks().includes(localVideoTrack) || cameraFilter?.track === localVideoTrack)
  );
  const filterControl = document.getElementById('live-camera-filter-control');
  if (filterControl) filterControl.hidden = !hasCameraTrack;
  const switchButton = document.getElementById('live-switch-camera-btn');
  if (switchButton) switchButton.hidden = !hasCameraTrack;
  document.querySelector('.live-media-controls')?.classList.toggle('has-camera-filter', hasCameraTrack);
  const preview = document.querySelector('.live-video-frame[data-peer-id="self"] .live-video-player');
  if (mirrorButton) {
    mirrorButton.hidden = !hasCameraTrack;
    mirrorButton.setAttribute('aria-pressed', String(cameraMirrored));
  }
  if (preview) preview.classList.remove('is-mirrored');
}

function stopCameraFilter() {
  cameraFilterGeneration++;
  if (cameraFilterSetup) cameraFilterSetup.abort();
  cameraFilterSetup = null;
  if (cameraFilter) cameraFilter.stop();
  cameraFilter = null;
  cameraFilterName = 'none';
  const select = document.getElementById('live-camera-filter');
  if (select) {
    select.value = 'none';
    select.disabled = false;
  }
}

async function applyLocalCameraFilter(name, backgroundImage) {
  const select = document.getElementById('live-camera-filter');
  const source = cameraStream?.getVideoTracks()[0];
  if (!source || source.readyState !== 'live') {
    if (select) select.value = 'none';
    showLiveError('Turn on your camera before choosing a filter.');
    return;
  }
  const generation = ++cameraFilterGeneration;
  if (cameraFilter && (name !== 'none' || cameraMirrored) && cameraFilter.supportsFilter(name)) {
    cameraFilter.setFilter(name);
    cameraFilterName = name;
    return;
  }
  const previous = cameraFilter;
  const previousName = cameraFilterName;
  const setup = new AbortController();
  cameraFilterSetup = setup;
  if (select) {
    select.value = previousName;
    select.disabled = true;
  }
  if (name.startsWith('background-')) {
    updateLocalMediaControls('Setting up the background. Your current video remains visible until it is ready.');
  }
  try {
    let next;
    next = (name === 'none' && !cameraMirrored) ? null : await createCameraFilter(source, name, (error) => {
      if (!next || cameraFilter !== next) return;
      console.error('Live camera filter failed:', error);
      stopCameraFilter();
      const wasBackground = name.startsWith('background-');
      const activeSource = cameraStream?.getVideoTracks()[0];
      if (wasBackground) activeSource?.stop();
      localVideoTrack = !wasBackground && activeSource?.readyState === 'live' ? activeSource : null;
      publishLocalMedia().catch(err => {
        console.error('Unable to restore the camera:', err);
        showLiveError('Unable to restore your camera. Turn media off and try again.');
      });
      showLiveError(wasBackground ? 'Background processing stopped. Video sharing was turned off; turn your camera on to try again.' : 'The camera filter stopped. Check your camera and try again.');
      updateLocalMediaControls(!wasBackground && activeSource?.readyState === 'live'
        ? 'Your camera is being shared without a filter.'
        : 'Your camera is off. Turn it on to share video.');
    }, setup.signal, backgroundImage, cameraMirrored);
    if (generation !== cameraFilterGeneration || !cameraStream?.getVideoTracks().includes(source)) {
      if (next) next.stop();
      return;
    }
    if (next?.track.readyState === 'ended') {
      next.stop();
      throw new Error('The camera filter stopped during setup.');
    }
    cameraFilter = next;
    cameraFilterName = name;
    localVideoTrack = next ? next.track : source;
    try {
      await publishLocalMedia();
    } catch (error) {
      try {
        if (generation === cameraFilterGeneration) {
          cameraFilter = previous;
          cameraFilterName = previousName;
          localVideoTrack = previous ? previous.track : source;
          await publishLocalMedia();
        }
      } finally {
        if (next) next.stop();
      }
      throw error;
    }
    if (generation !== cameraFilterGeneration) {
      if (previous) previous.stop();
      return;
    }
    if (previous) previous.stop();
    if (select) select.value = name;
    applyCameraMirror();
    if (name.startsWith('background-')) {
      updateLocalMediaControls('Background is visible to viewers. Edges may be imperfect; do not rely on it to hide private details.');
    }
  } catch (error) {
    if (generation !== cameraFilterGeneration) return;
    console.error('Unable to apply live camera filter:', error);
    if (select) select.value = previousName;
    showLiveError('Unable to change the camera filter. Please try again.');
    if (name.startsWith('background-')) {
      updateLocalMediaControls('The background could not be applied. Your previous video remains visible.');
    }
  } finally {
    if (cameraFilterSetup === setup) {
      cameraFilterSetup = null;
      if (select) select.disabled = false;
    }
  }
}

let guestMuted = false;
let hostMuted = false;
let hostMicrophoneStarting = false;
let hostCameraStarting = false;
let hostMicrophoneStopped = false;
let hostMicrophoneGeneration = 0;
const hostGuestMuted = {};

function reportGuestMuteState() {
  socket.timeout(5000).emit('live_self_mute', { muted: guestMuted }, (error, result) => {
    if (error || !result?.ok) {
      showLiveError(result?.error || 'Could not notify the host about your microphone.');
    }
  });
}

function syncLiveAudioSenderMuteState() {
  if (!localAudioTrack) return;
  const senderEntries = (typeof peerSenders === 'object' && peerSenders)
    ? Object.values(peerSenders)
    : [];
  const senders = senderEntries.map(entry => entry?.audio).filter(Boolean);
  if (!senders.length) return;
  Promise.all(senders.map(sender => Promise.resolve(sender.replaceTrack(localAudioTrack))))
    .catch((error) => {
      console.warn('Could not synchronize live microphone mute state:', error);
    });
}

function toggleSelfMute() {
  if (!localAudioTrack) {
    if (!isGuestRole()) startHostMicrophone();
    return;
  }
  if (isGuestRole()) {
    guestMuted = !guestMuted;
    applyMute();
    reportGuestMuteState();
    const status = document.getElementById('live-media-status');
    if (!guestMuted && status?.textContent === 'The host muted your microphone. You can unmute yourself.') {
      status.textContent = '';
    }
  } else {
    hostMuted = !hostMuted;
    applyMute();
  }
}

async function startHostMicrophone() {
  if (hostMicrophoneStarting || hostCameraStarting || isGuestRole() || localAudioTrack) return;
  if (!navigator.mediaDevices?.getUserMedia) {
    showLiveError('Microphone access is not available in this browser.');
    return;
  }
  hostMicrophoneStarting = true;
  const generation = hostMicrophoneGeneration;
  const sessionId = selectedLiveSessionId;
  applyMute();
  let stream;
  let track;
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: audioDevices.audioConstraints(HD_AUDIO_CONSTRAINTS) });
    track = stream.getAudioTracks()[0];
    if (!track) throw new Error('No microphone track was returned.');
    if (generation !== hostMicrophoneGeneration || sessionId !== selectedLiveSessionId || isGuestRole() || localAudioTrack) {
      stream.getTracks().forEach(item => item.stop());
      return;
    }
    track.enabled = !hostMuted;
    if (cameraStream) cameraStream.addTrack(track);
    else cameraStream = stream;
    localAudioTrack = track;
    await publishLocalMedia();
    hostMicrophoneStopped = false;
    updateLocalMediaControls('');
  } catch (error) {
    stream?.getTracks().forEach(item => item.stop());
    if (track && localAudioTrack === track) {
      localAudioTrack = null;
      cameraStream?.removeTrack(track);
      if (cameraStream && !cameraStream.getTracks().length) cameraStream = null;
      try { await publishLocalMedia(); } catch (rollbackError) {
        console.error('Unable to restore live audio after microphone failure:', rollbackError);
        showLiveError('Could not restore live audio. Rejoin the live session.');
      }
    }
    console.error('Unable to start the live microphone:', error);
    showLiveError('Could not start the microphone. Check its connection and permissions.');
  } finally {
    hostMicrophoneStarting = false;
    applyMute();
  }
}

async function stopHostMicrophone() {
  if (isGuestRole() || hostMicrophoneStarting || hostCameraStarting || !localAudioTrack) return;
  hostMicrophoneStarting = true;
  hostMicrophoneGeneration++;
  hostMicrophoneStopped = true;
  const track = localAudioTrack;
  track.stop();
  localAudioTrack = null;
  cameraStream?.removeTrack(track);
  if (cameraStream && !cameraStream.getTracks().length) cameraStream = null;
  updateLocalMediaControls('');
  try {
    await publishLocalMedia();
  } catch (error) {
    console.error('Unable to update live audio after stopping the microphone:', error);
    showLiveError('The microphone is stopped, but live audio could not be updated. Rejoin the live session.');
  } finally {
    hostMicrophoneStarting = false;
    applyMute();
  }
}

function applyMute() {
  const muted = isGuestRole() ? guestMuted : hostMuted;
  if (localAudioTrack) {
    localAudioTrack.enabled = !muted;
    syncLiveAudioSenderMuteState();
  }
  const muteButton = document.getElementById('live-self-mute-btn');
  if (muteButton) {
    muteButton.hidden = isGuestRole() && !localAudioTrack;
    muteButton.disabled = !isGuestRole() && (hostMicrophoneStarting || hostCameraStarting);
    const micLabel = !localAudioTrack ? 'Start microphone' : muted ? 'Unmute me' : 'Mute me';
    muteButton.innerHTML = '&#127908;';
    muteButton.setAttribute('aria-label', micLabel);
    muteButton.setAttribute('title', micLabel);
    muteButton.classList?.toggle('is-off', !localAudioTrack || muted);
    muteButton.setAttribute('aria-pressed', String(muted));
  }
  const stopButton = document.getElementById('live-stop-microphone-btn');
  if (stopButton) {
    stopButton.hidden = !localAudioTrack;
    stopButton.disabled = hostMicrophoneStarting || hostCameraStarting;
  }
}

function renderHostGuests() {
  const panel = document.getElementById('live-host-guests');
  if (!panel) return;
  panel.replaceChildren(...Object.entries(hostGuestMuted).map(([socketId, info]) => {
    const row = document.createElement('span');
    row.className = 'live-host-guest-controls';
    const button = document.createElement('button');
    button.type = 'button';
    button.className = 'live-media-button';
    button.style.cssText = 'padding:3px 10px';
    button.textContent = `${info.muted ? '\uD83D\uDD07' : '\uD83D\uDD0A'} ${info.name} \u2014 ${info.muted ? 'Muted' : 'Mute'}`;
    button.disabled = info.muted;
    button.addEventListener('click', () => {
      if (button.disabled || info.muted) return;
      button.disabled = true;
      socket.timeout(5000).emit('live_mute_guest', { socketId, muted: true }, (error, result) => {
        if (error || !result?.ok) {
          button.disabled = false;
          showLiveError(result?.error || 'Could not mute the guest. Please try again.');
          return;
        }
        const menu = document.getElementById('live-host-panel');
        if (menu) menu.open = false;
      });
    });
    const remove = document.createElement('button');
    remove.type = 'button';
    remove.className = 'live-media-button live-remove-guest';
    remove.textContent = 'Remove from stage';
    remove.setAttribute('aria-label', `Remove ${info.name} from stage`);
    remove.addEventListener('click', () => {
      if (!window.confirm(`Remove ${info.name} from the stage? They can continue watching.`)) return;
      remove.disabled = true;
      socket.timeout(5000).emit('live_remove_guest', { socketId }, (error, result) => {
        if (error || !result?.ok) {
          remove.disabled = false;
          showLiveError(result?.error || 'Could not remove the guest. Please try again.');
        } else {
          const menu = document.getElementById('live-host-panel');
          if (menu) menu.open = false;
        }
      });
    });
    row.append(button, remove);
    return row;
  }));
}

function ensureVideoTile(peerId, isLocal) {
  const existing = Array.from(document.querySelectorAll('.live-video-frame'))
    .find(frame => frame.dataset.peerId === peerId);
  if (existing) {
    return {
      frame: existing,
      video: existing.querySelector('video'),
      status: existing.querySelector('.live-video-status')
    };
  }

  const grid = document.getElementById('live-video-grid');
  if (!grid) return null;

  const frame = document.createElement('div');
  frame.className = 'live-video-frame';
  frame.dataset.peerId = peerId;
  frame.dataset.mediaSource = remoteImagePeers.has(peerId) ? 'image' : 'camera';
  const video = document.createElement('video');
  video.className = 'live-video-player';
  video.autoplay = true;
  video.playsInline = true;
  video.muted = true;
  video.controls = false;
  const label = document.createElement('span');
  label.className = 'live-video-label';
  label.textContent = isLocal ? 'You' : '';
  label.hidden = !isLocal;
  const status = document.createElement('p');
  status.className = 'live-video-status';
  status.textContent = '';
  status.hidden = true;
  video.addEventListener('playing', () => {
    video.controls = false;
    status.hidden = true;
  });
  const avatar = document.createElement('div');
  avatar.className = 'live-tile-avatar';
  const giftTotal = document.createElement('span');
  giftTotal.className = 'live-video-gift-total';
  giftTotal.hidden = true;
  video.setAttribute('controlslist', 'nofullscreen');
  video.disablePictureInPicture = true;
  frame.append(video, avatar, label, status, giftTotal);
  grid.appendChild(frame);
  renderLiveGiftTotals();
  setTileVisible(frame, isLocal);
  const knownInfo = isLocal || !canShowTile(peerId)
    ? null
    : (peerId === liveHostSocketId && liveHostInfo ? liveHostInfo : tileInfoCache[peerId]);
  if (knownInfo) showStageGuestTile(peerId, knownInfo, false);
  return { frame, video, status };
}

const tileInfoCache = {};
const stageGuestIds = new Set();

function setTileCameraOff(tile, cameraOff) {
  tile.frame.classList.toggle('camera-off', cameraOff);
  tile.video.hidden = cameraOff;
}

// Only the host and guests the host approved get a camera box; everyone else stays in the chat.
function canShowTile(peerId) {
  return peerId === 'self' || peerId === liveHostSocketId || stageGuestIds.has(peerId);
}
let myStageInfo = null;

// Shows a guest on stage right away (name + profile photo) even while their camera is off.
function showStageGuestTile(peerId, info, isLocal) {
  if (!isLocal && peerId !== 'self') tileInfoCache[peerId] = info;
  const tile = ensureVideoTile(peerId, isLocal);
  if (!tile) return;
  if (!isLocal) {
    const track = remoteMediaStreams[peerId]?.getVideoTracks().find(item => item.readyState === 'live');
    if (track) tile.video.srcObject = new MediaStream([track]);
  }
  const { frame, status } = tile;
  frame.dataset.stageGuest = '1';
  const name = info.name || 'Guest';
  const labelEl = frame.querySelector('.live-video-label');
  labelEl.replaceChildren();
  labelEl.hidden = false;
  labelEl.style.cssText = 'display:inline-flex;align-items:center;gap:6px';
  const chip = document.createElement('span');
  chip.style.cssText = 'width:22px;height:22px;border-radius:50%;overflow:hidden;background:#5b38ff;display:inline-flex;align-items:center;justify-content:center;font-size:12px;font-weight:700;flex:none';
  const avatarUrl = info.avatar_url ? (/^https?:/i.test(info.avatar_url) ? info.avatar_url : `${API_ORIGIN}${info.avatar_url}`) : null;
  if (avatarUrl) {
    const chipImg = document.createElement('img');
    chipImg.alt = '';
    chipImg.src = avatarUrl;
    chipImg.style.cssText = 'width:100%;height:100%;object-fit:cover';
    chip.appendChild(chipImg);
  } else {
    chip.textContent = name.trim().charAt(0).toUpperCase() || '?';
  }
  const labelText = document.createElement('span');
  labelText.textContent = isLocal ? `${name} (You)` : name;
  appendLiveWebBadge(labelText, info.platform);
  labelText.title = info.platform === 'web' ? 'W: using the website' : '';
  labelEl.append(chip, labelText);
  const avatar = frame.querySelector('.live-tile-avatar');
  avatar.replaceChildren();
  if (info.avatar_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = /^https?:/i.test(info.avatar_url) ? info.avatar_url : `${API_ORIGIN}${info.avatar_url}`;
    avatar.appendChild(img);
  } else {
    avatar.textContent = name.trim().charAt(0).toUpperCase() || '?';
  }
  const videoActive = tile.video.srcObject?.getVideoTracks().some(t => t.readyState === 'live' && !t.muted)
    && (isLocal || remoteCameraStates.get(peerId) !== false);
  setTileCameraOff(tile, !videoActive);
  if (videoActive && !isLocal) {
    tile.video.play().catch(error => {
      console.error('Unable to play returning guest video:', error);
      tile.video.controls = true;
      status.textContent = 'Video ready — press play to view.';
      status.hidden = false;
    });
  }
  status.hidden = true;
  setTileVisible(frame, true);
}

function removeVideoTile(peerId) {
  const frame = Array.from(document.querySelectorAll('.live-video-frame'))
    .find(tile => tile.dataset.peerId === peerId);
  if (frame) frame.remove();
  updateVideoGridLayout();
}

function showGuestRequest(socketId, name, avatarUrl, platform) {
  const box = document.getElementById('live-guest-requests');
  if (!box) return;
  if (box.querySelector(`[data-socket-id="${socketId}"]`)) return;
  const row = document.createElement('div');
  row.dataset.socketId = socketId;
  row.className = 'live-guest-request';
  if (avatarUrl) {
    const photo = document.createElement('img');
    photo.alt = '';
    photo.src = /^https?:/i.test(avatarUrl) ? avatarUrl : `${API_ORIGIN}${avatarUrl}`;
    photo.className = 'live-guest-request-avatar';
    row.appendChild(photo);
  }
  const text = document.createElement('span');
  text.className = 'live-guest-request-text';
  text.textContent = name;
  appendLiveWebBadge(text, platform);
  text.append(' wants to join your live');
  text.title = `${name}${platform === 'web' ? ' W' : ''} wants to join your live`;
  const decide = (accept) => {
    socket.emit('live_guest_decision', { socketId, accept });
    removeGuestRequest(socketId);
    const panel = document.getElementById('live-host-panel');
    if (panel) panel.open = false;
  };
  const accept = document.createElement('button');
  accept.type = 'button';
  accept.textContent = 'Accept';
  accept.className = 'live-request-accept';
  accept.onclick = () => decide(true);
  const refuse = document.createElement('button');
  refuse.type = 'button';
  refuse.textContent = 'Refuse';
  refuse.className = 'live-request-refuse';
  refuse.onclick = () => decide(false);
  row.append(text, accept, refuse);
  box.appendChild(row);
  const count = document.getElementById('live-request-count');
  if (count) count.textContent = `(${box.children.length})`;
  const panel = document.getElementById('live-host-panel');
  if (panel) panel.open = true;
}

function removeGuestRequest(socketId) {
  const box = document.getElementById('live-guest-requests');
  if (!box) return;
  const row = box.querySelector(`[data-socket-id="${socketId}"]`);
  if (row) row.remove();
  const count = document.getElementById('live-request-count');
  if (count) count.textContent = box.children.length ? `(${box.children.length})` : '';
}

function openLiveGuestInvites(event) {
  event.stopPropagation();
  if (isGuestRole()) return;
  if (!socket?.connected || !activeRoomSessionId) {
    showLiveError('Unable to load viewers. Please try again.');
    return;
  }
  const menu = document.getElementById('live-viewers-menu');
  if (!menu) return;
  menu.dataset.inviteOnly = 'true';
  menu.hidden = false;
  document.getElementById('live-viewers-btn')?.setAttribute('aria-expanded', 'true');
  refreshViewers();
}

function updateVideoGridLayout() {
  const grid = document.getElementById('live-video-grid');
  if (!grid) return;
  const isHostRole = !isGuestRole();
  const frames = Array.from(grid.querySelectorAll('.live-video-frame')).filter(f => !f.hidden);
  const hostFrame = frames.find(f => f.dataset.peerId === liveHostSocketId || (isHostRole && f.dataset.peerId === 'self'))
    || (isHostRole ? null : frames.find(f => f.dataset.peerId !== 'self' && !stageGuestIds.has(f.dataset.peerId)));
  const capacity = { full: 1, two: 2, four: 4, six: 6, 'host-left': 9, 'top-two': 10, 'host-overlay': 9, overflow: 12 };
  const layouts = ['full', 'two', 'four', 'six', 'host-left', 'top-two', 'overflow'];
  const chosen = capacity[grid.dataset.choice] ? grid.dataset.choice : 'full';
  const layout = capacity[chosen] >= frames.length
    ? chosen
    : layouts.find(item => capacity[item] >= frames.length) || 'overflow';
  document.getElementById('live-grid-menu')?.querySelectorAll('[data-layout]').forEach(button => {
    button.setAttribute('aria-pressed', String(button.dataset.layout === layout));
    if (button.dataset.layout === 'full') button.disabled = frames.length > 1;
  });
  const guestCount = Math.max(0, frames.length - (hostFrame ? 1 : 0));
  const guestCols = guestCount <= 2 ? 1 : 2;
  const guestRows = Math.max(1, Math.ceil(guestCount / guestCols));
  const dimensions = {
    full: [1, 1], two: [2, 1], four: [2, 2], six: [3, 2],
    'host-left': [guestRows + guestCols, guestRows],
    'top-two': [4, 2 + Math.ceil(Math.max(0, frames.length - 2) / 4)],
    'host-overlay': [3, 6],
    overflow: [4, 3]
  };
  const [cols, rows] = dimensions[layout];
  grid.dataset.layout = layout;
  grid.style.gridTemplateColumns = `repeat(${cols}, minmax(0, 1fr))`;
  grid.style.gridTemplateRows = `repeat(${rows}, minmax(0, 1fr))`;
  grid.style.gridAutoRows = 'minmax(0, 1fr)';
  grid.style.justifyContent = '';
  grid.style.alignContent = '';
  grid.style.gap = '';
  grid.querySelectorAll('.live-slot-empty').forEach(el => el.remove());
  const stage = grid.closest('.live-stage');
  const overlay = layout === 'host-overlay';
  stage?.classList.toggle('live-multi', layout !== 'full' && !overlay);
  stage?.classList.toggle('live-solo', layout === 'full' || overlay);
  if (layout !== 'full') {
    const cs = getComputedStyle(grid);
    const gap = Math.max(parseFloat(cs.columnGap) || 0, parseFloat(cs.rowGap) || 0);
    const innerWidth = grid.clientWidth - (parseFloat(cs.paddingLeft) || 0) - (parseFloat(cs.paddingRight) || 0);
    const innerHeight = grid.clientHeight - (parseFloat(cs.paddingTop) || 0) - (parseFloat(cs.paddingBottom) || 0);
    const side = Math.floor(overlay
      ? Math.min((innerWidth - gap * 2) / 4.4, (innerHeight - gap * 5) / 5.8)
      : Math.min((innerWidth - gap * (cols - 1)) / cols, (innerHeight - gap * (rows - 1)) / rows));
    if (side > 0) {
      grid.style.gap = `${gap}px`;
      grid.style.gridTemplateColumns = overlay ? `${side}px minmax(0, 1fr) ${side}px` : `repeat(${cols}, ${side}px)`;
      grid.style.gridTemplateRows = overlay ? `minmax(0, 1fr) repeat(4, ${side}px) minmax(0, 1.8fr)` : `repeat(${rows}, ${side}px)`;
      grid.style.gridAutoRows = `${side}px`;
      grid.style.justifyContent = 'center';
      grid.style.alignContent = 'center';
    }
  }
  const ordered = frames.filter(frame => frame !== hostFrame).sort((a, b) => {
    const aId = a.dataset.peerId === 'self' ? socket.id : a.dataset.peerId;
    const bId = b.dataset.peerId === 'self' ? socket.id : b.dataset.peerId;
    return aId < bId ? -1 : aId > bId ? 1 : 0;
  });
  if (hostFrame) ordered.unshift(hostFrame);
  ordered.forEach((frame, index) => {
    let column = index % cols + 1;
    let row = Math.floor(index / cols) + 1;
    let columnSpan = 1;
    let rowSpan = 1;
    if (overlay) {
      if (frame === hostFrame) {
        column = 1; row = 1; columnSpan = 3; rowSpan = 6;
      } else {
        const guestIndex = hostFrame ? index - 1 : index;
        column = guestIndex < 4 ? 1 : 3; row = 2 + guestIndex % 4;
      }
    } else if (layout === 'host-left') {
      if (frame === hostFrame) {
        column = 1; row = 1; columnSpan = guestRows; rowSpan = guestRows;
      } else {
        const guestIndex = hostFrame ? index - 1 : index;
        column = 1 + guestRows + guestIndex % guestCols; row = 1 + Math.floor(guestIndex / guestCols);
      }
    } else if (layout === 'top-two') {
      if (index < 2) {
        column = 1 + index * 2; row = 1; columnSpan = 2; rowSpan = 2;
      } else {
        column = 1 + (index - 2) % 4; row = 3 + Math.floor((index - 2) / 4);
      }
    }
    frame.style.gridColumn = `${column} / span ${columnSpan}`;
    frame.style.gridRow = `${row} / span ${rowSpan}`;
    frame.style.order = '';
    frame.style.zIndex = overlay ? (frame === hostFrame ? '0' : '1') : '';
    frame.dataset.layoutHost = frame === hostFrame ? '1' : '0';
    frame.style.width = '100%';
    frame.style.height = '100%';
    frame.style.aspectRatio = layout === 'full' || (overlay && frame === hostFrame) ? 'auto' : '1 / 1';
    frame.classList.remove('live-tile-off');
  });
  if (overlay) {
    for (let index = guestCount; index < 8; index++) {
      const slot = document.createElement(isHostRole ? 'button' : 'div');
      slot.className = 'live-slot-empty';
      slot.style.gridColumn = index < 4 ? '1' : '3';
      slot.style.gridRow = String(2 + index % 4);
      if (isHostRole) {
        slot.type = 'button';
        slot.innerHTML = '<span aria-hidden="true">+</span><span>Invite</span>';
        slot.addEventListener('click', openLiveGuestInvites);
      } else {
        slot.innerHTML = '<span aria-hidden="true">+</span>';
        slot.setAttribute('aria-hidden', 'true');
      }
      grid.appendChild(slot);
    }
  }
  const emptyState = document.getElementById('live-video-empty');
  if (emptyState) emptyState.hidden = frames.length > 0;
}

function setTileVisible(frame, visible) {
  if (!frame) return;
  frame.hidden = !visible;
  frame.style.display = visible ? '' : 'none';
  updateVideoGridLayout();
}

function registerLiveListeners() {
  socket.off('live_room_disconnected');
  socket.on('live_room_disconnected', ({ sessionId }) => {
    if (selectedLiveSessionId !== sessionId) return;
    activeRoomSessionId = null;
    closeAllPeerConnections();
    const input = document.getElementById('live-chat-input');
    if (input) input.disabled = true;
    setLiveChatStatus('Reconnecting to live...', false);
  });
  socket.off('live_room_reconnected');
  socket.on('live_room_reconnected', ({ sessionId }) => {
    if (selectedLiveSessionId !== sessionId) return;
    activeRoomSessionId = sessionId;
    const input = document.getElementById('live-chat-input');
    if (input) input.disabled = false;
    setLiveChatStatus('Connected', true);
    refreshViewers();
  });

  socket.off('live_chat_message');
  socket.on('live_chat_message', renderChatMessage);

  socket.off('live_gift_sent');
  socket.on('live_gift_sent', (event) => {
    renderLiveGiftMessage(event);
    showLiveGiftCelebration(event);
  });

  socket.off('live_gift_totals');
  socket.on('live_gift_totals', totals => {
    liveGiftTotals = totals.filter(item => item && (item.userId || item.socketId)
      && Number.isSafeInteger(item.points) && item.points > 0);
    renderLiveGiftTotals();
  });

  socket.off('live_gift_wallet');
  socket.on('live_gift_wallet', (wallet) => {
    liveGiftWallet = {
      balance: Number(wallet?.balance) || 0,
      spent: Number(wallet?.spent) || 0,
      received: Number(wallet?.received) || 0,
      level: Number(wallet?.level) || 1
    };
    renderLiveGiftWallet();
  });

  socket.off('live_gift_rankings');
  socket.on('live_gift_rankings', (rankings) => {
    liveGiftRankings = {
      gifters: Array.isArray(rankings?.gifters) ? rankings.gifters : [],
      receivers: Array.isArray(rankings?.receivers) ? rankings.receivers : []
    };
    renderLiveGiftRankings();
  });

  socket.off('live_chat_error');
  socket.on('live_chat_error', ({ error }) => showLiveError(error));

  socket.off('live_stream_ended');
  socket.on('live_stream_ended', () => {
    activeRoomSessionId = null;
    selectedLiveSessionId = null;
    closeAllPeerConnections();
    stopLocalMedia();
    const input = document.getElementById('live-chat-input');
    if (input) input.disabled = true;
    document.querySelectorAll('.live-media-button:not(#live-guest-exit-btn), #live-image-file').forEach(control => {
      control.disabled = true;
    });
    setLiveChatStatus('The host ended the livestream.', false);
    showLiveError('The host ended the livestream.');
    refreshLiveStreams();
    if (activeBroadcastSessionId) {
      activeBroadcastSessionId = null;
      window.location.href = '../index.html';
    } else {
      setTimeout(() => { window.location.href = '../index.html'; }, 1500);
    }
  });

  socket.off('live_session_replaced');
  socket.on('live_session_replaced', () => {
    activeRoomSessionId = null;
    selectedLiveSessionId = null;
    activeBroadcastSessionId = null;
    closeAllPeerConnections();
    stopLocalMedia(false).catch(error => console.error('Unable to stop live media after switching devices:', error));
    window.location.href = '../index.html';
  });

  socket.off('live_guest_request');
  socket.on('live_guest_request', ({ socketId, name, avatar_url, platform }) => showGuestRequest(socketId, name, avatar_url, platform));

  socket.off('live_stage_guest');
  socket.on('live_stage_guest', ({ socketId, name }) => {
    hostGuestMuted[socketId] = { name, muted: false };
    renderHostGuests();
  });
  socket.off('live_remove_from_stage');
  socket.on('live_remove_from_stage', () => {
    if (!isGuestRole()) return;
    myStageInfo = null;
    stageGuestIds.delete(socket.id);
    updateLiveGiftRecipients(latestLiveViewers);
    stopLocalMedia(false).catch(error => {
      console.error('Unable to stop media after stage removal:', error);
      showLiveError('You were removed from the stage, but media could not be updated. Rejoin the live.');
    });
    showLiveError('The host removed you from the stage. You can continue watching.');
  });
  socket.off('live_stage_guest_left');
  socket.on('live_stage_guest_left', ({ socketId }) => {
    delete hostGuestMuted[socketId];
    renderHostGuests();
    stageGuestIds.delete(socketId);
    updateLiveGiftRecipients(latestLiveViewers);
    delete tileInfoCache[socketId];
    if (socketId === socket.id) {
      myStageInfo = null;
      if (isGuestRole() && guestOnStage) {
        stopLocalMedia(false).catch(error => {
          console.error('Unable to stop media after stage removal:', error);
          showLiveError('You were removed from the stage, but media could not be updated. Rejoin the live.');
        });
        showLiveError('The host removed you from the stage. You can continue watching.');
      }
      if (!localVideoTrack) removeVideoTile('self');
      return;
    }
    const frame = Array.from(document.querySelectorAll('.live-video-frame')).find(f => f.dataset.peerId === socketId);
    if (frame?.dataset.stageGuest) removeVideoTile(socketId);
  });
  socket.off('live_member_joined');
  socket.on('live_member_joined', ({ name, socketId, platform, level }) => renderSystemChatMessage(`\u2728 ${name || 'A viewer'}${platform === 'web' ? ' W' : ''} joined the live`, socketId, name, platform, level));

  socket.off('live_host_invite');
  socket.on('live_host_invite', ({ name }) => {
    if (!isGuestRole() || guestOnStage || guestRequestPending) return;
    if (window.confirm(`${name || 'The host'} invited you to join the live. Accept?`)) {
      enableLocalCamera(true).catch(error => {
        console.error('Unable to accept live invitation:', error);
        showLiveError('Unable to join the live. Please try again.');
      });
    }
  });

  socket.off('live_camera_state');
  socket.on('live_camera_state', ({ socketId, enabled, image }) => {
    if (socketId === socket.id) return;
    remoteCameraStates.set(socketId, enabled);
    if (enabled && image) remoteImagePeers.add(socketId);
    else remoteImagePeers.delete(socketId);
    if (!canShowTile(socketId)) return;
    const tile = ensureVideoTile(socketId, false);
    if (!tile) return;
    tile.frame.dataset.mediaSource = remoteImagePeers.has(socketId) ? 'image' : 'camera';
    if (!enabled) {
      setTileCameraOff(tile, true);
    } else if (tile.video.srcObject?.getVideoTracks().some(track => track.readyState === 'live' && !track.muted)) {
      setTileCameraOff(tile, false);
    }
  });

  socket.off('live_guest_joined');
  socket.on('live_guest_joined', () => {});
  socket.off('live_stage_guest_info');
  socket.on('live_stage_guest_info', info => {
    stageGuestIds.add(info.socketId);
    updateLiveGiftRecipients(latestLiveViewers);
    if (info.socketId === socket.id) {
      myStageInfo = info;
      showStageGuestTile('self', info, true);
    } else {
      showStageGuestTile(info.socketId, info, false);
    }
  });
  socket.off('live_mute_state');
  socket.on('live_mute_state', ({ socketId, muted }) => {
    if (hostGuestMuted[socketId]) {
      hostGuestMuted[socketId].muted = muted;
      renderHostGuests();
    }
  });
  socket.off('live_force_mute');
  socket.on('live_force_mute', ({ muted }) => {
    if (!isGuestRole() || muted !== true) return;
    guestMuted = true;
    applyMute();
    reportGuestMuteState();
    const status = document.getElementById('live-media-status');
    if (status) status.textContent = 'The host muted your microphone. You can unmute yourself.';
  });
  socket.off('live_guest_request_cancel');
  socket.on('live_guest_request_cancel', ({ socketId }) => removeGuestRequest(socketId));

  socket.off('live_guest_count');

  socket.off('live_layout');
  socket.on('live_layout', ({ layout, hostSocketId, hostPlatform }) => applyLiveLayout(layout, hostSocketId, hostPlatform));
  socket.off('live_viewers_changed');
  socket.on('live_viewers_changed', scheduleViewersRefresh);

  socket.off('viewer_left');
  socket.on('viewer_left', ({ socketId }) => closePeerConnection(socketId));

  socket.off('live_chat_style');
  socket.on('live_chat_style', applyChatStyle);

  socket.off('viewer_joined');
  socket.on('viewer_joined', async ({ socketId }) => {
    socket.emit('live_camera_state', { enabled: Boolean(localVideoTrack), image: Boolean(localVideoTrack && imageStream), targetSocketId: socketId });
    if (!socketId || peerConnections[socketId]) return;
    try {
      ensureVideoTile(socketId, false);
      createPeerConnection(socketId);
      await syncPeerSenders(socketId);
      await requestPeerNegotiation(socketId);
    } catch (err) {
      console.error('Unable to offer live video:', err);
      showLiveError('Unable to connect the camera to a viewer.');
    }
  });

  socket.off('webrtc_offer');
  socket.on('webrtc_offer', async ({ offer, senderSocketId }) => {
    try {
      ensureVideoTile(senderSocketId, false);
      const pc = peerConnections[senderSocketId] || createPeerConnection(senderSocketId, false);
      const state = peerNegotiationState[senderSocketId];
      const readyForOffer = !state.makingOffer &&
        (pc.signalingState === 'stable' || state.isSettingRemoteAnswerPending);
      const offerCollision = offer.type === 'offer' && !readyForOffer;
      state.ignoreOffer = !state.polite && offerCollision;
      if (state.ignoreOffer) return;

      if (offerCollision) {
        await pc.setLocalDescription({ type: 'rollback' });
      }
      await syncPeerSenders(senderSocketId);
      await setRemoteDescriptionAndFlush(pc, senderSocketId, new RTCSessionDescription(offer));
      if (offer.type === 'offer') {
        bindPeerSenders(senderSocketId, pc);
        pc.getTransceivers().forEach((transceiver) => {
          if (transceiver.direction === 'recvonly' || transceiver.direction === 'inactive') {
            transceiver.direction = 'sendrecv';
          }
        });
        await syncPeerSenders(senderSocketId);
        const answer = await pc.createAnswer();
        await pc.setLocalDescription(answer);
        socket.emit('webrtc_answer', {
          targetSocketId: senderSocketId,
          answer: pc.localDescription
        });
      }
      if (pendingNegotiations[senderSocketId]) {
        delete pendingNegotiations[senderSocketId];
        await requestPeerNegotiation(senderSocketId);
      }
    } catch (err) {
      console.error('Unable to answer live video offer:', err);
      showLiveError('Unable to connect to the livestream video.');
    }
  });

  socket.off('webrtc_answer');
  socket.on('webrtc_answer', async ({ answer, senderSocketId }) => {
    const pc = peerConnections[senderSocketId];
    if (pc) {
      try {
        const state = peerNegotiationState[senderSocketId];
        state.isSettingRemoteAnswerPending = true;
        await setRemoteDescriptionAndFlush(pc, senderSocketId, new RTCSessionDescription(answer));
        state.isSettingRemoteAnswerPending = false;
        if (pendingNegotiations[senderSocketId]) {
          delete pendingNegotiations[senderSocketId];
          await requestPeerNegotiation(senderSocketId);
        }
      } catch (err) {
        peerNegotiationState[senderSocketId].isSettingRemoteAnswerPending = false;
        console.error('Unable to apply live video answer:', err);
        showLiveError('Unable to connect the camera to a viewer.');
      }
    }
  });

  socket.off('ice_candidate');
  socket.on('ice_candidate', async ({ candidate, senderSocketId }) => {
    const pc = peerConnections[senderSocketId];
    if (!pc || !pc.remoteDescription) {
      if (!pendingIceCandidates[senderSocketId]) pendingIceCandidates[senderSocketId] = [];
      pendingIceCandidates[senderSocketId].push(candidate);
      return;
    }

    try {
      await pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.error('Unable to add live video ICE candidate:', err);
    }
  });
}

async function setRemoteDescriptionAndFlush(pc, socketId, description) {
  await pc.setRemoteDescription(description);
  const candidates = pendingIceCandidates[socketId] || [];
  delete pendingIceCandidates[socketId];
  for (const candidate of candidates) {
    await pc.addIceCandidate(new RTCIceCandidate(candidate));
  }
}

function inviteLiveViewer(socketId, name) {
  if (!socketId || isGuestRole() || !socket?.connected) return;
  socket.timeout(5000).emit('live_invite_guest', { socketId }, (error, result) => {
    if (error || !result?.ok) {
      showLiveError(result?.error || 'Could not send the invitation. Please try again.');
      return;
    }
    renderSystemChatMessage(`Invitation sent to ${name || 'viewer'}.`);
  });
}

function renderSystemChatMessage(text, socketId, name, platform, level) {
  const chatBox = document.getElementById('live-chat-messages');
  if (!chatBox) return;
  const div = document.createElement('div');
  div.className = 'live-chat-message live-chat-system';
  if (socketId) {
    const canInvite = !isGuestRole() && socketId !== socket?.id;
    const user = document.createElement(canInvite ? 'button' : 'span');
    user.textContent = name || 'A viewer';
    const levelBadge = createLiveLevelBadge(level);
    if (levelBadge) user.appendChild(levelBadge);
    appendLiveWebBadge(user, platform);
    if (canInvite) {
      user.type = 'button';
      user.className = 'live-chat-invite';
      user.setAttribute('aria-label', `Invite ${name || 'viewer'} to join`);
      user.addEventListener('click', () => inviteLiveViewer(socketId, name));
    }
    div.append('\u2728 ', user, ' joined the live');
  } else {
    div.textContent = text;
  }
  chatBox.appendChild(div);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function renderChatMessage(msg) {
  const chatBox = document.getElementById('live-chat-messages');
  if (!chatBox) return;
  const div = document.createElement('div');
  div.className = 'live-chat-message';
  const name = msg.username || 'Guest';
  const avatar = document.createElement('span');
  avatar.className = 'live-chat-avatar';
  const showInitial = () => {
    avatar.replaceChildren();
    avatar.textContent = name.charAt(0).toUpperCase();
  };
  if (msg.avatar_url) {
    const img = document.createElement('img');
    img.alt = '';
    img.src = /^https?:/i.test(msg.avatar_url) ? msg.avatar_url : `${API_ORIGIN}${msg.avatar_url}`;
    img.addEventListener('error', showInitial);
    avatar.appendChild(img);
  } else {
    showInitial();
  }
  const canInvite = msg.socketId && !isGuestRole() && msg.socketId !== socket?.id;
  const username = document.createElement(canInvite ? 'button' : 'span');
  username.className = 'live-chat-user';
  username.textContent = name;
  const levelBadge = createLiveLevelBadge(msg.level);
  if (levelBadge) username.appendChild(levelBadge);
  appendLiveWebBadge(username, msg.platform);
  username.title = msg.platform === 'web' ? 'W: using the website' : '';
  if (canInvite) {
    username.type = 'button';
    username.classList.add('live-chat-invite');
    username.setAttribute('aria-label', `Invite ${name} to join`);
    username.addEventListener('click', () => inviteLiveViewer(msg.socketId, name));
  }
  const content = document.createElement('span');
  content.className = 'live-chat-content';
  content.textContent = msg.content;
  div.append(avatar, username, content);
  chatBox.appendChild(div);
  chatBox.scrollTop = chatBox.scrollHeight;
}

function attachChatStyleControls(sessionId) {
  const backgroundInput = document.getElementById('chat-background-color');
  const fontColorInput = document.getElementById('chat-font-color');
  const fontSizeInput = document.getElementById('chat-font-size');
  const fontSizeOutput = document.getElementById('chat-font-size-value');
  if (!backgroundInput || !fontColorInput || !fontSizeInput || !fontSizeOutput) return;

  const updateStyle = () => {
    const style = {
      backgroundColor: backgroundInput.value,
      fontColor: fontColorInput.value,
      fontSize: Number(fontSizeInput.value)
    };
    fontSizeOutput.value = `${style.fontSize}px`;
    applyChatStyle(style);
    socket.emit('update_live_chat_style', { sessionId, ...style });
  };

  backgroundInput.addEventListener('input', updateStyle);
  fontColorInput.addEventListener('input', updateStyle);
  fontSizeInput.addEventListener('input', updateStyle);
}

function applyChatStyle(style) {
  const chatBox = document.getElementById('live-chat-messages');
  const fontSizeInput = document.getElementById('chat-font-size');
  const fontSizeOutput = document.getElementById('chat-font-size-value');
  if (!chatBox) return;

  if (/^#[0-9a-f]{6}$/i.test(style.backgroundColor)) {
    chatBox.style.setProperty('--live-chat-background', style.backgroundColor);
  }
  if (/^#[0-9a-f]{6}$/i.test(style.fontColor)) {
    chatBox.style.setProperty('--live-chat-font-color', style.fontColor);
  }
  const fontSize = Number(style.fontSize);
  if (Number.isInteger(fontSize) && fontSize >= 12 && fontSize <= 24) {
    chatBox.style.setProperty('--live-chat-font-size', `${fontSize}px`);
    if (fontSizeInput) fontSizeInput.value = String(fontSize);
    if (fontSizeOutput) fontSizeOutput.value = `${fontSize}px`;
  }

  const backgroundInput = document.getElementById('chat-background-color');
  const fontColorInput = document.getElementById('chat-font-color');
  if (backgroundInput && /^#[0-9a-f]{6}$/i.test(style.backgroundColor)) {
    backgroundInput.value = style.backgroundColor;
  }
  if (fontColorInput && /^#[0-9a-f]{6}$/i.test(style.fontColor)) {
    fontColorInput.value = style.fontColor;
  }
}

function createPeerConnection(socketId, addSendTransceivers = true) {
  if (peerConnections[socketId]) return peerConnections[socketId];
  const pc = new RTCPeerConnection(rtcConfig);
  peerConnections[socketId] = pc;
  peerNegotiationState[socketId] = {
    makingOffer: false,
    ignoreOffer: false,
    isSettingRemoteAnswerPending: false,
    polite: socket.id.localeCompare(socketId) > 0
  };
  peerSenders[socketId] = {};
  if (addSendTransceivers) {
    const videoTransceiver = pc.addTransceiver('video', { direction: 'sendrecv' });
    const audioTransceiver = pc.addTransceiver('audio', { direction: 'sendrecv' });
    peerSenders[socketId] = {
      video: videoTransceiver.sender,
      audio: audioTransceiver.sender
    };
  }
  remoteMediaStreams[socketId] = new MediaStream();

  pc.onicecandidate = (event) => {
    if (event.candidate) {
      socket.emit('ice_candidate', { targetSocketId: socketId, candidate: event.candidate });
    }
  };

  pc.ontrack = (event) => {
    const remoteStream = remoteMediaStreams[socketId];
    if (!remoteStream) return;
    if (!remoteStream.getTracks().includes(event.track)) remoteStream.addTrack(event.track);
    if (event.track.kind === 'audio') {
      let audio = remoteAudioElements[socketId];
      if (!audio) {
        audio = document.createElement('audio');
        audio.autoplay = true;
        audio.playsInline = true;
        audio.hidden = true;
        document.body.append(audio);
        remoteAudioElements[socketId] = audio;
      }
      audio.srcObject = new MediaStream([event.track]);
      audioDevices.applyOutput(audio).then(() => {
        if (remoteAudioElements[socketId] === audio) return audio.play();
      }).catch(err => {
        console.error('Unable to play participant audio:', err);
        showLiveError('Unable to play live audio. Check your browser audio permissions.');
      });
      return;
    }
    if (event.track.kind !== 'video') return;

    const initialTile = ensureVideoTile(socketId, false);
    if (initialTile) initialTile.video.srcObject = new MediaStream([event.track]);
    const showVideo = () => {
      if (!canShowTile(socketId) || remoteCameraStates.get(socketId) === false) return;
      const tile = ensureVideoTile(socketId, false);
      if (!tile) return;
      tile.video.srcObject = new MediaStream([event.track]);
      tile.status.hidden = true;
      setTileCameraOff(tile, false);
      setTileVisible(tile.frame, true);
      tile.video.play().catch((err) => {
        console.error('Unable to play participant video:', err);
        tile.video.controls = true;
        tile.status.textContent = 'Video ready — press play to view.';
        tile.status.hidden = false;
      });
    };
    event.track.onunmute = showVideo;
    event.track.onmute = () => {
      const frame = Array.from(document.querySelectorAll('.live-video-frame'))
        .find(item => item.dataset.peerId === socketId);
      if (!frame) return;
      const tile = { frame, video: frame.querySelector('video') };
      if (tile.frame.dataset.stageGuest) {
        setTileCameraOff(tile, true);
        return;
      }
      setTileVisible(tile.frame, false);
    };
    event.track.onended = event.track.onmute;
    if (!event.track.muted) {
      showVideo();
    }
  };

  return pc;
}

async function requestPeerNegotiation(socketId) {
  const pc = peerConnections[socketId];
  const state = peerNegotiationState[socketId];
  if (!pc || !state || !socket.connected) return;
  if (!peerSenders[socketId]?.video) {
    pendingNegotiations[socketId] = true;
    return;
  }
  if (state.makingOffer || pc.signalingState !== 'stable') {
    pendingNegotiations[socketId] = true;
    return;
  }

  state.makingOffer = true;
  try {
    const offer = await pc.createOffer();
    if (pc.signalingState !== 'stable') {
      pendingNegotiations[socketId] = true;
      return;
    }
    await pc.setLocalDescription(offer);
    socket.emit('webrtc_offer', {
      targetSocketId: socketId,
      offer: pc.localDescription
    });
  } finally {
    state.makingOffer = false;
  }
}

// The upload budget is shared between everyone watching, so quality scales down smoothly as the audience grows.
const UPLOAD_BUDGET_KBPS = 9000;
const MAX_VIDEO_KBPS = 3500;
const MIN_VIDEO_KBPS = 350;

async function tuneSenderQuality() {
  const active = Object.values(peerSenders).filter(senders => senders.video && localVideoTrack);
  if (!active.length) return;
  const perViewer = Math.max(MIN_VIDEO_KBPS, Math.min(MAX_VIDEO_KBPS, Math.floor(UPLOAD_BUDGET_KBPS / active.length)));
  const scaleDown = perViewer >= 2000 ? 1 : perViewer >= 1000 ? 1.5 : perViewer >= 600 ? 2 : 3;
  if ('contentHint' in localVideoTrack) localVideoTrack.contentHint = 'motion';
  await Promise.all(active.map(async ({ video }) => {
    try {
      const params = video.getParameters();
      if (!params.encodings || !params.encodings.length) params.encodings = [{}];
      params.encodings[0].maxBitrate = perViewer * 1000;
      params.encodings[0].maxFramerate = perViewer >= 600 ? 30 : 24;
      params.encodings[0].scaleResolutionDownBy = scaleDown;
      params.encodings[0].networkPriority = 'high';
      params.degradationPreference = 'balanced';
      await video.setParameters(params);
    } catch (err) {
      console.warn('Could not tune video quality:', err.message);
    }
  }));
}

async function syncPeerSenders(socketId) {
  const senders = peerSenders[socketId];
  if (!senders) return;
  await Promise.all([
    senders.video ? senders.video.replaceTrack(localVideoTrack) : Promise.resolve(),
    senders.audio ? senders.audio.replaceTrack(localAudioTrack) : Promise.resolve()
  ]);
  await tuneSenderQuality();
}

function bindPeerSenders(socketId, pc) {
  const transceivers = pc.getTransceivers();
  peerSenders[socketId] = {
    video: transceivers.find(transceiver =>
      transceiver.receiver.track.kind === 'video' && transceiver.mid !== null
    )?.sender,
    audio: transceivers.find(transceiver =>
      transceiver.receiver.track.kind === 'audio' && transceiver.mid !== null
    )?.sender
  };
}

function closePeerConnection(socketId) {
  remoteCameraStates.delete(socketId);
  remoteImagePeers.delete(socketId);
  const connection = peerConnections[socketId];
  if (connection) connection.close();
  delete peerConnections[socketId];
  delete peerSenders[socketId];
  delete peerNegotiationState[socketId];
  delete pendingNegotiations[socketId];
  delete pendingIceCandidates[socketId];
  delete remoteMediaStreams[socketId];
  if (remoteAudioElements[socketId]) {
    remoteAudioElements[socketId].srcObject = null;
    remoteAudioElements[socketId].remove();
    delete remoteAudioElements[socketId];
  }
  removeVideoTile(socketId);
  tuneSenderQuality().catch(() => {});
}

function closeAllPeerConnections() {
  audioDevices.close();
  Object.keys(peerConnections).forEach(closePeerConnection);
  remoteImagePeers.clear();
}

function stopHostHeartbeatFallback() {
  if (liveHostHeartbeatTimer) {
    clearInterval(liveHostHeartbeatTimer);
    liveHostHeartbeatTimer = null;
  }
}

function startHostHeartbeatFallback(sessionId) {
  stopHostHeartbeatFallback();
  const liveSessionId = String(sessionId || '');
  if (!liveSessionId) return;
  const sendHeartbeat = () => {
    if (!activeBroadcastSessionId || String(activeBroadcastSessionId) !== liveSessionId) return;
    const viewerCountText = document.getElementById('live-viewers-total')?.textContent || '0';
    const viewerCount = Number.parseInt(viewerCountText, 10);
    apiRequest(`/live/${encodeURIComponent(liveSessionId)}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ viewer_count: Number.isFinite(viewerCount) ? Math.max(0, viewerCount) : 0 })
    }).catch(() => {});
  };
  sendHeartbeat();
  liveHostHeartbeatTimer = setInterval(sendHeartbeat, 20000);
}

let broadcastStartPending = false;
export async function startBroadcasting(title, category, visibility = 'public', audienceIds = []) {
  if (activeBroadcastSessionId || broadcastStartPending) return;
  if (!localStorage.getItem('vynzo_token')) {
    alert('Please log in to your Vynzo account before starting a livestream.');
    return;
  }

  broadcastStartPending = true;
  try {
    const res = await apiRequest('/live/start', {
      method: 'POST',
      body: JSON.stringify({ title, category, visibility, audience_ids: audienceIds, live_protocol: 2 })
    });

    const sessionId = String(res.session.id || '');
    if (!sessionId) throw new Error('Invalid livestream session. Please try again.');
    resetLiveGiftTotalsForSession(sessionId);
    activeBroadcastSessionId = sessionId;
    broadcastStartedAt = Date.now();
    const mainView = document.getElementById('live-main-view');
    const currentUser = JSON.parse(localStorage.getItem('vynzo_user') || '{}');
    mainView.innerHTML = createLiveStage(
      'Say something in live chat...',
      true,
      currentUser.username,
      title,
      { id: currentUser.id, name: currentUser.display_name || currentUser.username, avatar: currentUser.avatar_url }
    );
    attachLiveHeader(true);
    liveHostInfo = { name: currentUser.display_name || currentUser.username || 'Host', avatar_url: currentUser.avatar_url || null };
    liveHostSocketId = null;
    attachLiveChatForm(sessionId);
    registerLiveListeners();
    attachLiveMediaControls();
    attachChatStyleControls(sessionId);
    ensureHostPlaceholder();
    startHostHeartbeatFallback(sessionId);
    joinLiveRoom(sessionId);
    refreshLiveStreams();
    stopLiveFrameGuard = startLiveFrameGuard(
      () => activeBroadcastSessionId,
      () => {
        const video = document.querySelector('.live-video-frame[data-peer-id="self"] .live-video-player');
        return video?.srcObject?.getVideoTracks?.().includes(localVideoTrack) ? video : null;
      },
      () => {
        exitBroadcasting();
        alert('Your live stream was ended because it appears to violate the Vynzo community guidelines.');
      }
    );

    const broadcastButton = document.getElementById('start-broadcast-btn');
    broadcastButton.textContent = 'Exit Live';
    broadcastButton.style.display = 'none';
    broadcastButton.setAttribute('aria-label', 'Exit live and return home');
  } catch (err) {
    alert('Failed to start broadcast: ' + err.message);
  } finally {
    broadcastStartPending = false;
  }
}

export async function exitBroadcasting() {
  if (!activeBroadcastSessionId) return;

  const sessionId = activeBroadcastSessionId;
  stopHostHeartbeatFallback();
  if (stopLiveFrameGuard) stopLiveFrameGuard();
  const broadcastButton = document.getElementById('start-broadcast-btn');
  broadcastButton.disabled = true;

  try {
    await apiRequest(`/live/${encodeURIComponent(sessionId)}/end`, { method: 'POST' });
  } catch (err) {
    broadcastButton.disabled = false;
    alert('Failed to end broadcast: ' + err.message);
    return;
  }

  if (socket) socket.emit('leave_live_room', sessionId);
  activeRoomSessionId = null;
  selectedLiveSessionId = null;
  closeAllPeerConnections();
  await stopLocalMedia();
  activeBroadcastSessionId = null;
  await refreshLiveStreams();
  window.location.href = '../index.html';
}

function escapeHtml(str) {
  return str.replace(/[&<>'"]/g, 
    tag => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', "'": '&#39;', '"': '&quot;' }[tag] || tag)
  );
}
window.addEventListener('resize', () => updateVideoGridLayout());
