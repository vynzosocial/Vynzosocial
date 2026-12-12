// Socket.IO-compatible realtime layer built on Supabase Realtime (broadcast + presence).
// It replaces the removed Render backend for live rooms, calls and instant message pings.
import { supabase } from './supabase-client.js';
import { apiRequest } from './api.js?v=sb6';
import { createOfflineSocket } from './config.js?v=sb4';
import { LIVE_DAILY_FREE_POINTS, getLiveGiftById, pointsToLevel } from './live-gifts.js?v=2';

const MAX_LIVE_GUESTS = 11;
const LAYOUTS = ['full', 'two', 'four', 'six', 'host-left', 'top-two', 'host-overlay'];
const CALL_RING_MS = 45000;
const HOST_GRACE_MS = 30000;
const LIVE_GIFT_WALLET_STORAGE_KEY = 'vynzo_live_gift_wallets_v1';

const uid = () => (crypto.randomUUID ? crypto.randomUUID() : `${Date.now()}-${Math.random().toString(16).slice(2)}`);
const currentUser = () => {
  try { return JSON.parse(localStorage.getItem('vynzo_user') || '{}'); } catch { return {}; }
};
const displayName = user => user.display_name || user.username || 'Guest';
const clientPlatform = () => globalThis.Capacitor?.isNativePlatform?.() ? 'app' : 'web';
const normalizeLevel = level => {
  if (!Number.isFinite(level)) return null;
  const parsed = Math.floor(level);
  return parsed > 0 ? parsed : null;
};

function readGiftWalletStore() {
  const raw = localStorage.getItem(LIVE_GIFT_WALLET_STORAGE_KEY);
  if (!raw) return {};
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (error) {
    throw new Error('The saved gift balance could not be read. Contact support before migrating it.', { cause: error });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('The saved gift balance is invalid. Contact support before migrating it.');
  }
  return parsed;
}

async function loadSharedGiftWallet(userId) {
  const legacy = readGiftWalletStore()[`user:${userId}`] || null;
  const { data, error } = await supabase.rpc('live_gift_wallet', { p_legacy: legacy });
  if (error) throw new Error(error.message || 'Unable to load gift balance.');
  return data;
}

// Private channels are authorised by RLS, so the socket must carry the user's JWT before joining.
async function ensureRealtimeAuth() {
  const { data } = await supabase.auth.getSession();
  const sessionToken = data?.session?.access_token;
  const fallbackToken = hub.authToken || localStorage.getItem('vynzo_token') || null;
  const token = sessionToken || fallbackToken;
  if (!token) throw new Error('Please log in again to use live features.');
  await supabase.realtime.setAuth(token);
}

async function resolveCurrentUser() {
  const cached = currentUser();
  if (cached?.id) return cached;
  const { data } = await supabase.auth.getUser();
  const userId = data?.user?.id;
  if (!userId) throw new Error('Log in to use realtime features.');
  return {
    ...cached,
    id: userId,
    username: cached?.username || data.user.user_metadata?.username || data.user.email?.split('@')[0] || 'member',
    display_name: cached?.display_name || data.user.user_metadata?.display_name || cached?.username || data.user.email?.split('@')[0] || 'Member',
    avatar_url: cached?.avatar_url || data.user.user_metadata?.avatar_url || null
  };
}

function subscribe(channel, onStatus) {
  return new Promise((resolve, reject) => {
    let settled = false;
    channel.subscribe(status => {
      if (settled) {
        if (onStatus) onStatus(status);
        return;
      }
      if (status === 'SUBSCRIBED') { settled = true; resolve(channel); }
      if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        settled = true;
        reject(new Error(`Realtime ${status.toLowerCase()}`));
      }
    });
  });
}

// One shared connection per page for per-user events (calls and message pings).
const hub = {
  instances: new Set(),
  userId: null,
  authToken: null,
  socketId: uid(),
  inbox: null,
  online: null,
  outbound: new Map(),
  calls: new Map(),
  groupCallsReady: false,
  groupCallsTrackDirty: false,
  starting: null
};

export async function setGroupCallsReady(ready) {
  const value = Boolean(ready);
  if (hub.groupCallsReady === value && !hub.groupCallsTrackDirty) return;
  if (hub.groupCallsReady !== value) hub.groupCallsTrackDirty = true;
  hub.groupCallsReady = value;
  if (hub.online && hub.userId) {
    const result = await hub.online.track({ user_id: hub.userId, at: Date.now(), group_calls: value });
    if (result !== 'ok') throw new Error(`Could not update call presence: ${result}`);
    if (hub.groupCallsReady === value) hub.groupCallsTrackDirty = false;
  }
}

export function supportsGroupCalls(userId) {
  const entries = hub.online?.presenceState()[userId] || [];
  return hub.groupCallsReady && entries.some(entry => entry.group_calls === true);
}

export function coordinatorReady() {
  return hub.groupCallsReady;
}

function dispatchAll(event, data) {
  hub.instances.forEach(instance => instance.dispatch(event, data));
}

async function outboundChannel(userId) {
  if (!hub.outbound.has(userId)) {
    hub.outbound.set(userId, ensureRealtimeAuth().then(() => subscribe(
      supabase.channel(`user:${userId}`, { config: { private: true } })
    )).catch(err => {
      hub.outbound.delete(userId);
      throw err;
    }));
  }
  return hub.outbound.get(userId);
}

async function sendToUser(userId, event, data) {
  if (userId === hub.userId && hub.inbox) {
    await hub.inbox.send({ type: 'broadcast', event: 'sig', payload: { event, data, from: hub.socketId, userId: hub.userId } });
    return;
  }
  const channel = await outboundChannel(userId);
  await channel.send({ type: 'broadcast', event: 'sig', payload: { event, data, from: hub.socketId, userId: hub.userId } });
}

function endCallLocally(callId, reason) {
  const call = hub.calls.get(callId);
  if (!call) return;
  clearTimeout(call.timer);
  hub.calls.delete(callId);
  dispatchAll('call_ended', { callId, reason });
}

function onUserSignal({ event, data, from, userId }) {
  if (from === hub.socketId) return;
  switch (event) {
    case 'call_invite': {
      if (hub.calls.has(data.callId)) return;
      const call = { peerId: userId, role: 'callee', accepted: false, timer: null };
      call.timer = setTimeout(() => {
        if (!call.accepted) endCallLocally(data.callId, 'missed');
      }, CALL_RING_MS);
      hub.calls.set(data.callId, call);
      dispatchAll('call_incoming', data);
      break;
    }
    case 'call_accept': {
      const call = hub.calls.get(data.callId);
      if (!call || call.role !== 'caller') return;
      call.accepted = true;
      clearTimeout(call.timer);
      dispatchAll('call_accepted', { callId: data.callId, platform: data.platform });
      break;
    }
    case 'call_end':
      endCallLocally(data.callId, data.reason || 'ended');
      break;
    case 'call_signal':
      if (hub.calls.get(data.callId)?.accepted) dispatchAll('call_signal', data);
      break;
    case 'conversation_changed':
      dispatchAll('conversation_changed', data);
      break;
    default:
  }
}

async function startHub() {
  const user = await resolveCurrentUser();
  if (!supabase || !user.id) throw new Error('Log in to use realtime features.');
  if (hub.starting) return hub.starting;
  hub.userId = user.id;
  hub.starting = (async () => {
    await ensureRealtimeAuth();
    const inbox = supabase.channel(`user:${user.id}`, { config: { broadcast: { self: false }, private: true } });
    inbox.on('broadcast', { event: 'sig' }, ({ payload }) => onUserSignal(payload));
    const online = supabase.channel('vynzo:online', { config: { presence: { key: user.id }, private: true } });
    await subscribe(inbox);
    await subscribe(online);
    const trackedGroupCalls = hub.groupCallsReady;
    await online.track({ user_id: user.id, at: Date.now(), group_calls: trackedGroupCalls });
    hub.inbox = inbox;
    hub.online = online;
    if (trackedGroupCalls !== hub.groupCallsReady) {
      await online.track({ user_id: user.id, at: Date.now(), group_calls: hub.groupCallsReady });
    }
    hub.groupCallsTrackDirty = false;
    hub.outbound.set(user.id, Promise.resolve(inbox));
  })().catch(err => {
    hub.starting = null;
    throw err;
  });
  return hub.starting;
}

window.addEventListener('pagehide', () => {
  for (const [callId, call] of hub.calls) {
    const reason = !call.accepted && call.role === 'callee' ? 'declined' : 'ended';
    sendToUser(call.peerId, 'call_end', { callId, reason }).catch(() => {});
  }
});

function isUserOnline(userId) {
  return Boolean(hub.online && hub.online.presenceState()[userId]);
}

export function createRealtimeSocket(options = {}) {
  if (!supabase) return createOfflineSocket();

  const tokenFromOptions = typeof options?.auth?.token === 'string' ? options.auth.token : '';
  if (tokenFromOptions) hub.authToken = tokenFromOptions;

  const handlers = new Map();
  const commands = {};
  let room = null;
  let started = false;

  const socket = {
    connected: false,
    active: false,
    id: hub.socketId,
    on(event, fn) {
      if (!handlers.has(event)) handlers.set(event, new Set());
      handlers.get(event).add(fn);
      return socket;
    },
    off(event, fn) {
      if (!fn) handlers.delete(event);
      else handlers.get(event)?.delete(fn);
      return socket;
    },
    once(event, fn) {
      const wrapper = data => { socket.off(event, wrapper); fn(data); };
      return socket.on(event, wrapper);
    },
    removeAllListeners() { handlers.clear(); return socket; },
    emit(event, ...args) {
      const ack = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
      const command = commands[event];
      if (!command) return socket;
      Promise.resolve(command(args[0], ack)).catch(err => {
        console.error(`Realtime "${event}" failed:`, err);
        ack({ ok: false, error: err.message || 'Realtime action failed.' });
      });
      return socket;
    },
    timeout(ms) {
      return {
        emit(event, ...args) {
          const callback = typeof args[args.length - 1] === 'function' ? args.pop() : () => {};
          let done = false;
          const timer = setTimeout(() => {
            if (done) return;
            done = true;
            callback(new Error('Realtime request timed out'));
          }, ms);
          socket.emit(event, ...args, response => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            callback(null, response);
          });
        }
      };
    },
    connect() {
      if (started) return socket;
      hub.authToken = hub.authToken || localStorage.getItem('vynzo_token') || null;
      started = true;
      socket.active = true;
      startHub()
        .then(() => {
          socket.connected = true;
          dispatch('connect');
        })
        .catch(err => {
          started = false;
          socket.active = false;
          dispatch('connect_error', err);
        });
      return socket;
    },
    disconnect() {
      leaveRoom().catch(() => {});
      socket.connected = false;
      socket.active = false;
      started = false;
      hub.instances.delete(instance);
      dispatch('disconnect');
      return socket;
    }
  };

  function dispatch(event, data) {
    handlers.get(event)?.forEach(fn => {
      try { fn(data); } catch (err) { console.error(`Realtime handler "${event}" failed:`, err); }
    });
  }
  const instance = { dispatch };
  hub.instances.add(instance);

  // ---- messages and calls ----
  commands.notify_peer = ({ userId, conversation_id: conversationId }) => {
    if (!userId) return;
    sendToUser(userId, 'conversation_changed', { conversation_id: conversationId }).catch(() => {});
  };

  commands.join_conversation = (_id, ack) => ack({ ok: true });

  commands.call_invite = async ({ conversationId, video, calleeId }, ack) => {
    const me = await resolveCurrentUser();
    if (!me.id) return ack({ ok: false, error: 'Please log in to make calls.' });
    if (!calleeId) return ack({ ok: false, error: 'Calls are only available in one-to-one chats.' });
    await startHub();
    if ([...hub.calls.values()].length) return ack({ ok: false, error: 'You are already in a call.' });
    if (!isUserOnline(calleeId)) return ack({ ok: false, error: 'This person is offline right now.' });

    const callId = uid();
    const call = { peerId: calleeId, role: 'caller', accepted: false, timer: null };
    call.timer = setTimeout(() => {
      if (call.accepted) return;
      sendToUser(calleeId, 'call_end', { callId, reason: 'missed' }).catch(() => {});
      endCallLocally(callId, 'no_answer');
    }, CALL_RING_MS);
    hub.calls.set(callId, call);
    await sendToUser(calleeId, 'call_invite', {
      callId,
      conversationId,
      video: Boolean(video),
      from: { id: me.id, username: me.username, display_name: me.display_name, avatar_url: me.avatar_url, platform: clientPlatform() }
    });
    ack({ ok: true, callId });
  };

  commands.call_accept = ({ callId }) => {
    const call = hub.calls.get(callId);
    if (!call || call.role !== 'callee' || call.accepted) return;
    call.accepted = true;
    clearTimeout(call.timer);
    sendToUser(call.peerId, 'call_accept', { callId, platform: clientPlatform() }).catch(() => {});
    sendToUser(hub.userId, 'call_end', { callId, reason: 'answered_elsewhere' }).catch(() => {});
  };

  commands.call_end = ({ callId }) => {
    const call = hub.calls.get(callId);
    if (!call) return;
    const reason = !call.accepted && call.role === 'callee' ? 'declined' : 'ended';
    sendToUser(call.peerId, 'call_end', { callId, reason }).catch(() => {});
    sendToUser(hub.userId, 'call_end', { callId, reason: 'ended' }).catch(() => {});
    clearTimeout(call.timer);
    hub.calls.delete(callId);
  };

  commands.call_signal = ({ callId, signal }) => {
    const call = hub.calls.get(callId);
    if (!call || !call.accepted) return;
    sendToUser(call.peerId, 'call_signal', { callId, signal }).catch(() => {});
  };

  // ---- live rooms ----
  const hostSocketId = () => {
    if (!room) return null;
    const state = room.channel.presenceState();
    for (const [key, metas] of Object.entries(state)) {
      if (metas.some(meta => meta.isHost)) return key;
    }
    return null;
  };
  const hostPlatform = () => room?.channel.presenceState()[hostSocketId()]?.[0]?.platform;

  const sendRoom = (event, data, to) => room?.channel.send({
    type: 'broadcast',
    event: 'sig',
    payload: { event, data, from: socket.id, to: to || null }
  });

  const stopGuestRequestRetry = () => {
    if (!room) return;
    clearInterval(room.guestRequestRetry);
    room.guestRequestRetry = null;
    room.guestRequestId = null;
  };

  const syncGiftStage = activeRoom => {
    const guestIds = [...new Set([...activeRoom.guests.values()].map(guest => guest.userId).filter(Boolean))];
    const sync = activeRoom.stageSync.then(async () => {
      const { error } = await supabase.rpc('sync_live_gift_stage', {
        p_session_id: activeRoom.sessionId,
        p_guest_ids: guestIds
      });
      if (error) throw new Error(error.message || 'Unable to update gift eligibility.');
      return 'ok';
    });
    activeRoom.stageSync = sync.catch(() => {});
    return sync;
  };

  const removeStageGuest = async socketId => {
    if (!room) return;
    room.invites.delete(socketId);
    const sends = [];
    if (room.pending.delete(socketId)) sends.push(sendRoom('live_guest_request_cancel', { socketId }));
    if (room.guests.delete(socketId)) {
      sends.push(syncGiftStage(room));
      sends.push(sendRoom('live_guest_count', { count: room.guests.size, max: MAX_LIVE_GUESTS }));
      sends.push(sendRoom('live_stage_guest_left', { socketId }));
      dispatch('live_stage_guest_left', { socketId });
    }
    const results = await Promise.all(sends);
    if (results.some(result => result !== 'ok')) throw new Error('Unable to notify all viewers about the stage change.');
  };

  const reportViewerCount = () => {
    if (!room || !room.isHost) return;
    const viewers = Math.max(0, Object.keys(room.channel.presenceState()).length - 1);
    apiRequest(`/live/${encodeURIComponent(room.sessionId)}/heartbeat`, {
      method: 'POST',
      body: JSON.stringify({ viewer_count: viewers })
    }).catch(() => {});
  };

  const emptyRanking = () => ({ gifters: {}, receivers: {} });

  const giftSnapshot = () => {
    if (!room?.gifts) return { gifters: [], receivers: [] };
    const toList = (source, field) => Object.values(source)
      .sort((a, b) => b.points - a.points || a.name.localeCompare(b.name))
      .slice(0, 10)
      .map(item => ({
        [field]: item.name,
        userId: item.userId || null,
        points: item.points,
        level: pointsToLevel(item.points)
      }));
    return {
      gifters: toList(room.gifts.gifters, 'gifterName'),
      receivers: toList(room.gifts.receivers, 'receiverName')
    };
  };

  const refreshGiftTotals = async activeRoom => {
    const revision = ++activeRoom.giftTotalsRevision;
    const { data, error } = await supabase.rpc('live_gift_totals', { p_session_id: activeRoom.sessionId });
    if (error) throw new Error(error.message || 'Unable to load gift totals.');
    if (room === activeRoom && revision === activeRoom.giftTotalsRevision) dispatch('live_gift_totals', data);
  };

  const applyGiftToRanking = payload => {
    if (!room?.gifts || !payload?.points) return;
    const points = Math.max(0, Math.floor(payload.points));
    if (!points) return;
    if (payload.senderSocketId && payload.senderName) {
      const current = room.gifts.gifters[payload.senderSocketId] || {
        userId: payload.senderUserId || null,
        name: payload.senderName,
        points: 0
      };
      current.name = payload.senderName;
      current.userId = payload.senderUserId || current.userId || null;
      current.points += points;
      room.gifts.gifters[payload.senderSocketId] = current;
    }
    if (payload.receiverSocketId && payload.receiverName) {
      const current = room.gifts.receivers[payload.receiverSocketId] || {
        userId: payload.receiverUserId || null,
        name: payload.receiverName,
        points: 0
      };
      current.name = payload.receiverName;
      current.userId = payload.receiverUserId || current.userId || null;
      current.points += points;
      room.gifts.receivers[payload.receiverSocketId] = current;
    }
  };

  function resolveReplacementSignals() {
    if (!room) return;
    const activeRoom = room;
    const userId = currentUser().id;
    const state = activeRoom.channel.presenceState();
    for (const [from, claimedUserId] of activeRoom.replacementSignals) {
      const sender = state[from];
      if (!sender) continue;
      activeRoom.replacementSignals.delete(from);
      if (userId && claimedUserId === userId && sender.some(meta => meta.userId === userId)) {
        const leaving = leaveRoom({ notifyEnded: false });
        dispatch('live_session_replaced');
        leaving.catch(error => {
          console.error('Unable to leave the livestream after switching devices:', error);
        });
        return;
      }
    }
  }

  function onRoomSignal(payload) {
    if (!room || (payload.to && payload.to !== socket.id)) return;
    const { event, from } = payload;
    let { data } = payload;
    if (event === 'live_session_replaced') {
      const userId = currentUser().id;
      if (!userId || !from || from === socket.id || payload.to !== socket.id || data?.userId !== userId) return;
      room.replacementSignals.set(from, data.userId);
      resolveReplacementSignals();
      return;
    }
    if (event === 'cmd_guest_request') {
      if (!room.isHost) return;
      if (!from || data.socketId !== from || !room.channel.presenceState()[from]) return;
      const approved = room.guests.get(from);
      if (room.approvingGuests.has(from)) {
        sendRoom('live_guest_request_received', { requestId: data.requestId }, from);
        return;
      }
      if (approved && typeof data.requestId === 'string' && data.requestId && approved.requestId === data.requestId) {
        sendRoom('live_guest_approved', { info: approved, requestId: data.requestId }, from)
          .then(result => {
            if (result !== 'ok') console.error('Unable to resend guest approval:', result);
          }).catch(error => console.error('Unable to resend guest approval:', error));
        return;
      }
      const guestUserId = room.channel.presenceState()[from]?.[0]?.userId;
      if (guestUserId && (
        [...room.guests.values()].some(guest => guest.userId === guestUserId)
        || [...room.pending.entries()].some(([socketId, request]) => socketId !== from && request.userId === guestUserId)
      )) {
        sendRoom('live_guest_denied', { reason: 'This account is already joining the live as a guest on another device.' }, from);
        return;
      }
      if (room.pending.has(from)) {
        sendRoom('live_guest_request_received', { requestId: data.requestId }, from);
        return;
      }
      if (room.guests.size >= MAX_LIVE_GUESTS) {
        sendRoom('live_guest_denied', { reason: `The stage is full (${MAX_LIVE_GUESTS} guests maximum).` }, data.socketId);
        return;
      }
      data = { ...data, userId: guestUserId, platform: room.channel.presenceState()[from]?.[0]?.platform };
      room.pending.set(data.socketId, data);
      sendRoom('live_guest_request_received', { requestId: data.requestId }, from);
      if (data.acceptInvite && room.invites.delete(from)) {
        commands.live_guest_decision({ socketId: from, accept: true });
        return;
      }
      dispatch('live_guest_request', data);
      return;
    }
    if (['live_guest_request_received', 'live_guest_approved', 'live_guest_denied'].includes(event)) {
      if (room.isHost || from !== hostSocketId() || payload.to !== socket.id) return;
      if (event === 'live_guest_request_received' && data?.requestId !== room.guestRequestId) return;
      if (event === 'live_guest_approved' && data?.requestId && data.requestId !== room.guestRequestId) return;
      if (event !== 'live_guest_request_received') stopGuestRequestRetry();
      if (event !== 'live_guest_request_received') dispatch(event, data);
      return;
    }
    if (event === 'live_host_invite') {
      if (room.isHost || from !== hostSocketId()) return;
      dispatch(event, data);
      return;
    }
    if (event === 'live_remove_from_stage') {
      if (room.isHost || from !== hostSocketId() || payload.to !== socket.id) return;
      stopGuestRequestRetry();
      dispatch(event, data);
      return;
    }
    if (event === 'live_force_mute') {
      if (room.isHost || from !== hostSocketId() || payload.to !== socket.id || data?.muted !== true) return;
      dispatch(event, { muted: true });
      return;
    }
    if (event === 'live_mute_state') {
      if (!room.isHost || payload.to !== socket.id || !room.guests.has(from)
        || data?.socketId !== from || typeof data?.muted !== 'boolean') return;
      dispatch(event, { socketId: from, muted: data.muted });
      return;
    }
    if (event === 'live_stage_guest_left') {
      if (from !== hostSocketId()) return;
      if (room.isHost) return;
      room.guests.delete(data?.socketId);
      if (data?.socketId === socket.id) stopGuestRequestRetry();
      dispatch(event, data);
      return;
    }
    if (event === 'live_stage_guest_info') {
      if (from !== hostSocketId() || !data?.socketId) return;
      if (room.isHost) return;
      room.guests.set(data.socketId, data);
      dispatch(event, data);
      return;
    }
    if (event === 'live_camera_state') {
      if (!room.channel.presenceState()[from] || typeof data?.enabled !== 'boolean') return;
      dispatch(event, { socketId: from, enabled: data.enabled, image: data.enabled && data.image === true });
      return;
    }
    if (event === 'live_chat_message') {
      if (!room.channel.presenceState()[from]) return;
      const meta = room.channel.presenceState()[from]?.[0] || {};
      dispatch(event, {
        ...data,
        socketId: from,
        userId: meta.userId || null,
        platform: meta.platform,
        level: normalizeLevel(meta.liveLevel)
      });
      return;
    }
    if (event === 'live_gift_sent') {
      if (!room.channel.presenceState()[from]) return;
      const activeRoom = room;
      const senderMeta = room.channel.presenceState()[from]?.[0] || {};
      if (!data?.id || activeRoom.seenGifts.has(data.id)) return;
      const validationKey = `${data.id}:${senderMeta.userId}`;
      if (activeRoom.giftValidations.has(validationKey)) return;
      activeRoom.giftValidations.add(validationKey);
      supabase.rpc('live_gift_event', { p_session_id: activeRoom.sessionId, p_id: data.id })
        .then(({ data: giftEvent, error }) => {
          if (error) throw new Error(error.message || 'Unable to verify gift.');
          if (room !== activeRoom || giftEvent.senderUserId !== senderMeta.userId
            || activeRoom.seenGifts.has(data.id)) return;
          const gift = getLiveGiftById(giftEvent.giftId);
          if (!gift || gift.points !== giftEvent.points) throw new Error('Gift details do not match the catalog.');
          activeRoom.seenGifts.add(data.id);
          const receiverSocketId = data.receiverSocketId;
          const receiverMeta = receiverSocketId ? activeRoom.channel.presenceState()[receiverSocketId]?.[0] : null;
          const payloadData = {
            giftId: gift.id, giftName: gift.name, points: gift.points, animated: gift.animated,
            created_at: giftEvent.created_at, senderSocketId: from,
            senderUserId: giftEvent.senderUserId, senderName: senderMeta.name || 'Guest',
            senderPlatform: senderMeta.platform, receiverSocketId,
            receiverUserId: giftEvent.receiverUserId,
            receiverName: receiverMeta?.userId === giftEvent.receiverUserId ? receiverMeta.name : (data.receiverName || 'Viewer'),
            receiverPlatform: receiverMeta?.platform || null
          };
          applyGiftToRanking(payloadData);
          dispatch('live_gift_sent', payloadData);
          dispatch('live_gift_rankings', giftSnapshot());
          refreshGiftTotals(activeRoom).catch(error => {
            console.error('Unable to refresh gift totals:', error);
            dispatch('live_chat_error', { error: 'Unable to refresh gift totals. Please reconnect.' });
          });
        }).catch(error => {
          console.error('Unable to display live gift:', error);
          dispatch('live_chat_error', { error: 'Unable to verify a live gift. Please reconnect.' });
        }).finally(() => activeRoom.giftValidations.delete(validationKey));
      return;
    }
    if (event === 'cmd_guest_leave') {
      if (room.isHost && from && data?.socketId === from) {
        removeStageGuest(from).catch(error => console.error('Unable to remove the stage guest:', error));
      }
      return;
    }
    if (event === 'live_chat_style') room.style = data;
    if (event === 'live_layout') {
      if (from !== hostSocketId() || !LAYOUTS.includes(data?.layout)) return;
      room.layout = data.layout;
      dispatch(event, { layout: data.layout, hostSocketId: from, hostPlatform: hostPlatform() });
      return;
    }
    if (event === 'live_stream_ended') {
      stopGuestRequestRetry();
      dispatch(event, data);
      return;
    }
    if (from === socket.id && ['webrtc_offer', 'webrtc_answer', 'ice_candidate'].includes(event)) return;
    dispatch(event, data);
  }

  function onPresenceJoin(key, metas) {
    if (!room || key === socket.id) return;
    const meta = metas[metas.length - 1] || {};
    dispatch('live_viewers_changed');
    if (meta.joinOrder > room.joinOrder) {
      dispatch('viewer_joined', { socketId: key });
    }
    const alreadyAnnouncedUser = meta.userId && room.announcedUsers.has(meta.userId);
    if (!meta.isHost && (room.isHost || room.presenceReady)
      && !room.announcedViewers.has(key) && !alreadyAnnouncedUser) {
      room.announcedViewers.add(key);
      if (meta.userId) room.announcedUsers.add(meta.userId);
      dispatch('live_member_joined', { name: meta.name, socketId: key, platform: meta.platform, level: normalizeLevel(meta.liveLevel) });
    }
    if (meta.isHost && room.hostTimer) {
      clearTimeout(room.hostTimer);
      room.hostTimer = null;
    }
    if (room.isHost) {
      if (room.style) sendRoom('live_chat_style', room.style, key);
      sendRoom('live_layout', { layout: room.layout, hostSocketId: socket.id, hostPlatform: clientPlatform() }, key);
      room.guests.forEach(info => {
        if (!room.approvingGuests.has(info.socketId)) sendRoom('live_stage_guest_info', info, key);
      });
      sendRoom('live_guest_count', { count: room.guests.size, max: MAX_LIVE_GUESTS }, key);
      reportViewerCount();
    }
  }

  function onPresenceLeave(key, metas, currentPresences) {
    if (!room || key === socket.id) return;
    if (currentPresences.length) {
      dispatch('live_viewers_changed');
      return;
    }
    room.announcedViewers.delete(key);
    metas.forEach(meta => {
      if (meta.userId && !Object.entries(room.channel.presenceState()).some(([presentKey, presences]) =>
        presentKey !== key && presences.some(presence => presence.userId === meta.userId))) {
        room.announcedUsers.delete(meta.userId);
      }
    });
    dispatch('viewer_left', { socketId: key });
    dispatch('live_viewers_changed');
    if (room.isHost) {
      removeStageGuest(key).catch(error => console.error('Unable to remove the stage guest:', error));
      reportViewerCount();
    }
    const leftHost = metas.some(meta => meta.isHost);
    if (leftHost && !room.isHost && !hostSocketId()) {
      clearTimeout(room.hostTimer);
      const sessionId = room.sessionId;
      room.hostTimer = setTimeout(() => {
        if (room && room.sessionId === sessionId && !hostSocketId()) dispatch('live_stream_ended', {});
      }, HOST_GRACE_MS);
    }
  }

  function initializePresenceAnnouncements(next) {
    if (room !== next || next.presenceReady) return;
    if (!next.isHost) {
      for (const [key, presences] of Object.entries(next.channel.presenceState())) {
        if (key === socket.id) continue;
        const meta = presences[presences.length - 1];
        if (!meta || meta.isHost) continue;
        next.announcedViewers.add(key);
        if (meta.userId) next.announcedUsers.add(meta.userId);
      }
    }
    next.presenceReady = true;
  }

  async function leaveRoom({ notifyEnded = true } = {}) {
    if (!room) return;
    const closing = room;
    stopGuestRequestRetry();
    if (notifyEnded && closing.isHost) await sendRoom('live_stream_ended', {})?.catch?.(() => {});
    clearTimeout(closing.hostTimer);
    clearInterval(closing.heartbeat);
    room = null;
    try { await closing.channel.untrack(); } catch { /* channel already closed */ }
    try { await supabase.removeChannel(closing.channel); } catch { /* channel already closed */ }
  }

  commands.join_live_room = async (payload, ack) => {
    const parsed = typeof payload === 'string'
      ? { sessionId: payload, isHostHint: false }
      : (payload && typeof payload === 'object' ? payload : null);
    const sessionId = typeof parsed?.sessionId === 'string' ? parsed.sessionId.trim() : '';
    const isHostHint = parsed?.isHostHint === true;
    if (!sessionId) return ack({ ok: false, error: 'Invalid livestream.' });
    if (room && room.sessionId === sessionId) {
      return ack({ ok: true, messages: [], layout: room.layout, hostSocketId: hostSocketId(), hostPlatform: hostPlatform() });
    }
    await leaveRoom();
    await startHub();

    let stream = null;
    try {
      const data = await apiRequest('/live');
      stream = (data.liveStreams || []).find(item => String(item.id) === sessionId);
    } catch (err) {
      return ack({ ok: false, error: err.message || 'Unable to load this livestream.' });
    }
    const me = currentUser();
    let wallet;
    try {
      wallet = await loadSharedGiftWallet(me.id);
    } catch (error) {
      return ack({ ok: false, error: error.message || 'Unable to load gift balance.' });
    }
    let isHost = false;
    if (stream) {
      isHost = String(me.id || '') !== '' && String(me.id) === String(stream.host_id || '');
    } else if (isHostHint && me.id) {
      stream = { id: sessionId, host_id: me.id };
      isHost = true;
    } else {
      return ack({ ok: false, error: 'This livestream is no longer active.' });
    }
    const joinOrder = Date.now() * 1000 + Math.floor(Math.random() * 1000);
    const channel = supabase.channel(`live-v2:${sessionId}`, {
      config: { broadcast: { self: true }, presence: { key: socket.id }, private: true }
    });
    const next = {
      sessionId,
      channel,
      isHost,
      joinOrder,
      layout: 'full',
      style: null,
      pending: new Map(),
      guests: new Map(),
      approvingGuests: new Set(),
      stageSync: Promise.resolve(),
      invites: new Set(),
      announcedViewers: new Set(),
      announcedUsers: new Set(),
      presenceReady: false,
      replacementSignals: new Map(),
      guestRequestRetry: null,
      guestRequestId: null,
      hostTimer: null,
      heartbeat: null,
      gifts: emptyRanking(),
      seenGifts: new Set(),
      giftValidations: new Set(),
      giftTotalsRevision: 0
    };
    room = next;

    channel.on('broadcast', { event: 'sig' }, ({ payload }) => onRoomSignal(payload));
    channel.on('presence', { event: 'join' }, ({ key, newPresences }) => onPresenceJoin(key, newPresences || []));
    channel.on('presence', { event: 'leave' }, ({ key, leftPresences, currentPresences }) => onPresenceLeave(key, leftPresences || [], currentPresences || []));
    channel.on('presence', { event: 'sync' }, () => {
      if (room !== next) return;
      initializePresenceAnnouncements(next);
      resolveReplacementSignals();
    });

    const presence = {
      userId: me.id,
      name: displayName(me),
      avatar_url: me.avatar_url || null,
      platform: clientPlatform(),
      joinOrder,
      isHost,
      liveLevel: pointsToLevel(wallet.spent)
    };
    let disconnected = false;
    let connectionGeneration = 0;
    try {
      await ensureRealtimeAuth();
      await subscribe(channel, status => {
        if (room !== next) return;
        if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          connectionGeneration++;
          if (!disconnected) {
            disconnected = true;
            dispatch('live_room_disconnected', { sessionId });
          }
        } else if (status === 'SUBSCRIBED' && disconnected) {
          const generation = connectionGeneration;
          channel.track(presence).then(result => {
            if (result !== 'ok') throw new Error(`Realtime presence update failed: ${result}`);
            if (room !== next || !disconnected || generation !== connectionGeneration) return;
            disconnected = false;
            dispatch('live_room_reconnected', { sessionId });
            if (isHost) {
              reportViewerCount();
              syncGiftStage(next).catch(error => {
                console.error('Unable to restore gift eligibility:', error);
                dispatch('live_chat_error', { error: 'Unable to restore gift eligibility. Please reconnect.' });
              });
            }
            refreshGiftTotals(next).catch(error => {
              console.error('Unable to restore gift totals:', error);
              dispatch('live_chat_error', { error: 'Unable to restore gift totals. Please reconnect.' });
            });
          }).catch(error => {
            console.error('Unable to restore live presence:', error);
            if (room === next && generation === connectionGeneration) {
              dispatch('live_chat_error', { error: 'Unable to reconnect to this livestream. Please reload and try again.' });
            }
          });
        }
      });
      const tracked = await channel.track(presence);
      if (tracked !== 'ok') throw new Error(`Realtime presence update failed: ${tracked}`);
    } catch (err) {
      if (room === next) room = null;
      await supabase.removeChannel(channel);
      return ack({ ok: false, error: err.message || 'Unable to join this livestream.' });
    }

    // Give existing members a moment to appear in presence before answering.
    await new Promise(resolve => setTimeout(resolve, 700));
    if (room !== next) return ack({ ok: false, error: 'Left the livestream.' });
    if (disconnected) {
      await leaveRoom({ notifyEnded: false });
      return ack({ ok: false, error: 'Live connection was interrupted. Please try again.' });
    }
    initializePresenceAnnouncements(next);

    for (let attempt = 0; attempt < 10; attempt++) {
      if (room !== next) return ack({ ok: false, error: 'Left the livestream.' });
      const otherDevices = Object.entries(channel.presenceState())
        .filter(([key, presences]) => key !== socket.id
          && presences.some(presence => presence.userId === me.id));
      if (!otherDevices.length) break;
      const results = await Promise.all(otherDevices.map(([key]) =>
        sendRoom('live_session_replaced', { userId: me.id }, key)));
      if (results.some(result => result !== 'ok') || attempt === 9) {
        await leaveRoom({ notifyEnded: false });
        return ack({ ok: false, error: 'Could not disconnect your other device. Please close the live there and try again.' });
      }
      await new Promise(resolve => setTimeout(resolve, 500));
    }

    if (isHost) {
      try {
        await syncGiftStage(next);
      } catch (error) {
        await leaveRoom({ notifyEnded: false });
        return ack({ ok: false, error: error.message || 'Unable to initialize gift eligibility.' });
      }
      if (room !== next) return ack({ ok: false, error: 'Left the livestream.' });
      next.heartbeat = setInterval(() => {
        if (room !== next || disconnected) return;
        reportViewerCount();
        syncGiftStage(next).catch(error => {
          console.error('Unable to refresh gift eligibility:', error);
          dispatch('live_chat_error', { error: 'Unable to refresh gift eligibility. Please reconnect.' });
        });
      }, 20000);
      reportViewerCount();
      sendRoom('live_layout', { layout: next.layout, hostSocketId: socket.id, hostPlatform: clientPlatform() });
    }
    dispatch('live_gift_wallet', {
      balance: wallet.balance,
      spent: wallet.spent,
      received: wallet.received,
      level: pointsToLevel(wallet.spent),
      dailyCredit: LIVE_DAILY_FREE_POINTS,
      dailyCreditDate: wallet.dailyCreditDate
    });
    dispatch('live_gift_rankings', giftSnapshot());
    try {
      await refreshGiftTotals(next);
    } catch (error) {
      await leaveRoom({ notifyEnded: false });
      return ack({ ok: false, error: error.message || 'Unable to load gift totals.' });
    }
    dispatch('live_viewers_changed');
    ack({ ok: true, messages: [], layout: next.layout, hostSocketId: hostSocketId(), hostPlatform: hostPlatform() });
  };

  commands.leave_live_room = async (sessionId, ack = () => {}) => {
    if (room && room.sessionId === sessionId) await leaveRoom();
    ack({ ok: true });
  };

  commands.live_viewers = (_unused, ack) => {
    if (!room) return ack({ ok: false, viewers: [], total: 0 });
    const state = room.channel.presenceState();
    const seen = new Map();
    let total = 0;
    Object.entries(state).forEach(([socketId, metas]) => {
      total += 1;
      const meta = metas[0];
      if (meta?.userId && !seen.has(meta.userId)) {
        seen.set(meta.userId, {
          id: meta.userId,
          socketId,
          username: meta.name,
          display_name: meta.name,
          avatar_url: meta.avatar_url,
          platform: meta.platform,
          level: normalizeLevel(meta.liveLevel)
        });
      } else if (meta?.userId && meta.platform === 'web' && seen.has(meta.userId)) {
        const existing = seen.get(meta.userId);
        existing.platform = 'web';
        if (!existing.level) existing.level = normalizeLevel(meta.liveLevel);
      }
    });
    ack({ ok: true, viewers: [...seen.values()], total });
  };

  commands.live_chat_message = async (data, ack) => {
    const { sessionId, content, username } = data || {};
    if (!room || room.sessionId !== sessionId) {
      return ack({ ok: false, error: 'Join this live chat before sending messages.' });
    }
    const text = typeof content === 'string' ? content.trim() : '';
    if (!text || text.length > 500) return ack({ ok: false, error: 'Messages must be between 1 and 500 characters.' });
    const me = currentUser();
    await sendRoom('live_chat_message', {
      id: uid(),
      content: text,
      created_at: new Date().toISOString(),
      username: me.id ? displayName(me) : (String(username || '').trim().slice(0, 24) || 'Guest'),
      avatar_url: me.avatar_url || null
    });
    ack({ ok: true });
  };

  commands.live_send_gift = async (data, ack) => {
    const { sessionId, receiverSocketId, giftId } = data || {};
    if (!room || room.sessionId !== sessionId) {
      return ack({ ok: false, error: 'Join this livestream before sending gifts.' });
    }
    const gift = getLiveGiftById(giftId);
    if (!gift) return ack({ ok: false, error: 'Invalid gift selection.' });
    if (!receiverSocketId || !room.channel.presenceState()[receiverSocketId]) {
      return ack({ ok: false, error: 'Choose an active viewer to receive your gift.' });
    }

    const me = currentUser();
    const receiverMeta = room.channel.presenceState()[receiverSocketId]?.[0] || {};
    if (receiverSocketId === socket.id || (me.id && receiverMeta.userId && me.id === receiverMeta.userId)) {
      return ack({ ok: false, error: "You can't send gifts to yourself." });
    }

    if (!receiverMeta.userId) return ack({ ok: false, error: 'The recipient must be signed in to receive gifts.' });
    const activeRoom = room;
    const pendingKey = `vynzo_live_gift_pending:${me.id}:${sessionId}`;
    const pendingRaw = localStorage.getItem(pendingKey);
    let pending = pendingRaw ? JSON.parse(pendingRaw) : null;
    if (pending && (pending.receiverUserId !== receiverMeta.userId || pending.giftId !== giftId)) {
      return ack({ ok: false, error: 'Retry the previous gift first; its delivery could not be confirmed.' });
    }
    if (!pending) {
      if (!crypto.randomUUID) return ack({ ok: false, error: 'This browser cannot safely send gifts.' });
      pending = { id: crypto.randomUUID(), receiverUserId: receiverMeta.userId, giftId };
    }
    const wasUncertain = pending.uncertain === true;
    pending.uncertain = true;
    localStorage.setItem(pendingKey, JSON.stringify(pending));
    let response;
    try {
      response = await supabase.rpc('send_live_gift', {
        p_id: pending.id, p_session_id: sessionId, p_receiver_id: pending.receiverUserId, p_gift_id: giftId
      });
    } catch (error) {
      console.error('Unable to confirm gift delivery:', error);
      return ack({ ok: false, error: 'Gift delivery could not be confirmed. Retry the same gift.' });
    }
    const { data: wallet, error } = response;
    if (error) {
      if (!wasUncertain && (error.code === 'P0001' || error.code === '23503' || error.code === '23514')) {
        localStorage.removeItem(pendingKey);
        return ack({ ok: false, error: error.message || 'Unable to send gift.' });
      }
      if (wasUncertain && error.message === 'Livestream unavailable') {
        return ack({ ok: false, error: 'Gift delivery could not be confirmed because the stream ended. Contact support before sending again.' });
      }
      return ack({ ok: false, error: 'Gift delivery could not be confirmed. Retry the same gift.' });
    }
    if (!wallet || !Number.isSafeInteger(wallet.balance) || !Number.isSafeInteger(wallet.spent)
      || !Number.isSafeInteger(wallet.received)) {
      return ack({ ok: false, error: 'Gift delivery could not be confirmed. Retry the same gift.' });
    }
    localStorage.removeItem(pendingKey);
    const level = pointsToLevel(wallet.spent);
    dispatch('live_gift_wallet', {
      balance: wallet.balance, spent: wallet.spent, received: wallet.received,
      level, dailyCredit: LIVE_DAILY_FREE_POINTS, dailyCreditDate: wallet.dailyCreditDate
    });
    if (room !== activeRoom) {
      return ack({ ok: true, balance: wallet.balance, level });
    }

    const payload = {
      id: pending.id,
      receiverSocketId,
      receiverName: receiverMeta.name || 'Viewer'
    };

    try {
      const result = await sendRoom('live_gift_sent', payload);
      if (result !== 'ok') throw new Error(String(result));
    } catch (error) {
      console.error('Unable to broadcast sent gift:', error);
      return ack({ ok: false, error: 'The gift was sent, but its live notification failed. Do not send it again.' });
    }

    const currentPresence = room.channel.presenceState()[socket.id]?.[0] || {};
    room.channel.track({
      userId: currentPresence.userId ?? me.id,
      name: currentPresence.name || displayName(me),
      avatar_url: currentPresence.avatar_url ?? me.avatar_url ?? null,
      platform: currentPresence.platform || clientPlatform(),
      joinOrder: currentPresence.joinOrder || room.joinOrder,
      isHost: typeof currentPresence.isHost === 'boolean' ? currentPresence.isHost : room.isHost,
      liveLevel: level
    }).catch(() => {});

    ack({ ok: true, balance: wallet.balance, level });
  };

  commands.update_live_chat_style = ({ sessionId, backgroundColor, fontColor, fontSize } = {}) => {
    const valid = /^#[0-9a-f]{6}$/i;
    if (!room || !room.isHost || room.sessionId !== sessionId || !valid.test(backgroundColor || '')
      || !valid.test(fontColor || '') || !Number.isInteger(fontSize) || fontSize < 12 || fontSize > 24) {
      dispatch('live_chat_error', { error: 'Only the host can change chat appearance.' });
      return;
    }
    sendRoom('live_chat_style', { backgroundColor, fontColor, fontSize });
  };

  commands.live_set_layout = async (layout, ack) => {
    if (!room || !room.isHost) return ack({ ok: false, error: 'Only the host can change the stage layout.' });
    if (!LAYOUTS.includes(layout)) return ack({ ok: false, error: 'Invalid stage layout.' });
    if (layout === 'full' && room.guests.size) {
      return ack({ ok: false, error: 'The host-only layout is available when no guests are on stage.' });
    }
    const activeRoom = room;
    const result = await sendRoom('live_layout', { layout, hostSocketId: socket.id, hostPlatform: clientPlatform() });
    if (result !== 'ok' || room !== activeRoom) return ack({ ok: false, error: 'Unable to change the stage layout. Please try again.' });
    room.layout = layout;
    dispatch('live_layout', { layout, hostSocketId: socket.id, hostPlatform: clientPlatform() });
    ack({ ok: true });
  };

  commands.live_guest_join = (options, ack) => {
    if (!room) return ack({ ok: false, error: 'Log in and join a livestream first.' });
    if (room.isHost) return ack({ ok: true, approved: true });
    if (room.guests.has(socket.id)) return ack({ ok: true, approved: true });
    const host = hostSocketId();
    if (!host) return ack({ ok: false, error: 'This livestream is no longer active.' });
    const me = currentUser();
    const activeRoom = room;
    const request = { socketId: socket.id, name: displayName(me), avatar_url: me.avatar_url || null, acceptInvite: options?.acceptInvite === true, requestId: uid() };
    stopGuestRequestRetry();
    activeRoom.guestRequestId = request.requestId;
    let attempts = 0;
    const sendRequest = () => {
      if (room !== activeRoom) return;
      if (++attempts > 30) {
        stopGuestRequestRetry();
        dispatch('live_guest_denied', { reason: 'Could not deliver your request to the host. Please try again.' });
        return;
      }
      sendRoom('cmd_guest_request', request, hostSocketId() || host)
        .then(result => {
          if (result !== 'ok') console.error('Unable to deliver the guest request; retrying:', result);
        })
        .catch(error => console.error('Unable to deliver the guest request; retrying:', error));
    };
    // Broadcast can arrive before the host's presence state knows this connection.
    activeRoom.guestRequestRetry = setInterval(sendRequest, 3000);
    sendRequest();
    ack({ ok: true, approved: false });
  };

  commands.live_invite_guest = async ({ socketId } = {}, ack) => {
    if (!room || !room.isHost) return ack({ ok: false, error: 'Only the host can invite viewers.' });
    if (!socketId || socketId === socket.id || !room.channel.presenceState()[socketId]) {
      return ack({ ok: false, error: 'This viewer is no longer in the live.' });
    }
    if (room.guests.has(socketId)) return ack({ ok: false, error: 'This viewer is already on stage.' });
    if (room.guests.size >= MAX_LIVE_GUESTS) return ack({ ok: false, error: 'The stage is full.' });
    room.invites.add(socketId);
    const result = await sendRoom('live_host_invite', { name: displayName(currentUser()) }, socketId);
    if (result !== 'ok') {
      room.invites.delete(socketId);
      return ack({ ok: false, error: 'Could not send the invitation. Please try again.' });
    }
    ack({ ok: true });
  };

  commands.live_camera_state = async ({ enabled, image = false, targetSocketId } = {}) => {
    if (!room || typeof enabled !== 'boolean') return;
    const result = await sendRoom('live_camera_state', { enabled, image: enabled && image === true }, targetSocketId);
    if (result !== 'ok') throw new Error('Unable to notify viewers about the camera state.');
  };

  commands.live_guest_decision = async ({ socketId, accept } = {}) => {
    if (!room || !room.isHost) return;
    const request = room.pending.get(socketId);
    if (!request) return;
    room.pending.delete(socketId);
    if (!accept) {
      sendRoom('live_guest_denied', { reason: 'The host declined your request.' }, socketId);
      return;
    }
    if (request.userId && [...room.guests.values()].some(guest => guest.userId === request.userId)) {
      sendRoom('live_guest_denied', { reason: 'This account is already joining the live as a guest on another device.' }, socketId);
      return;
    }
    if (room.guests.size >= MAX_LIVE_GUESTS) {
      sendRoom('live_guest_denied', { reason: `The stage is full (${MAX_LIVE_GUESTS} guests maximum).` }, socketId);
      return;
    }
    const info = { socketId, userId: request.userId, name: request.name, avatar_url: request.avatar_url || null, platform: request.platform, requestId: request.requestId };
    const activeRoom = room;
    activeRoom.guests.set(socketId, info);
    activeRoom.approvingGuests.add(socketId);
    try {
      await syncGiftStage(activeRoom);
    } catch (error) {
      activeRoom.guests.delete(socketId);
      console.error('Unable to update gift eligibility for the stage guest:', error);
      syncGiftStage(activeRoom).catch(syncError => {
        console.error('Unable to clear gift eligibility after a failed approval:', syncError);
      });
      dispatch('live_chat_error', { error: 'Unable to add this guest to the stage. Please try again.' });
      if (room === activeRoom) sendRoom('live_guest_denied', { reason: 'Unable to join the stage. Please try again.' }, socketId);
      return;
    } finally {
      activeRoom.approvingGuests.delete(socketId);
    }
    if (room !== activeRoom || !activeRoom.guests.has(socketId)) return;
    sendRoom('live_guest_count', { count: room.guests.size, max: MAX_LIVE_GUESTS });
    sendRoom('live_guest_approved', { info, requestId: request.requestId }, socketId)
      .then(result => {
        if (result !== 'ok') console.error('Unable to deliver guest approval:', result);
      }).catch(error => console.error('Unable to deliver guest approval:', error));
    sendRoom('live_stage_guest_info', info);
    sendRoom('live_guest_joined', { socketId, name: request.name });
    dispatch('live_stage_guest', { socketId, name: request.name });
    dispatch('live_stage_guest_info', info);
  };

  commands.live_mute_guest = async ({ socketId, muted } = {}, ack) => {
    if (!room || !room.isHost) return ack({ ok: false, error: 'Only the host can mute a guest.' });
    if (!socketId || !room.guests.has(socketId)) return ack({ ok: false, error: 'This guest is no longer on stage.' });
    if (muted !== true) return ack({ ok: false, error: 'Only the guest can unmute their microphone.' });
    const result = await sendRoom('live_force_mute', { muted: true }, socketId);
    if (result !== 'ok') return ack({ ok: false, error: 'Could not mute the guest. Please try again.' });
    ack({ ok: true });
  };

  commands.live_remove_guest = async ({ socketId } = {}, ack) => {
    if (!room || !room.isHost) return ack({ ok: false, error: 'Only the host can remove a guest.' });
    if (!socketId || !room.guests.has(socketId)) return ack({ ok: false, error: 'This guest is no longer on stage.' });
    const activeRoom = room;
    const result = await sendRoom('live_remove_from_stage', {}, socketId);
    if (result !== 'ok') return ack({ ok: false, error: 'Could not remove the guest. Please try again.' });
    if (room !== activeRoom) return ack({ ok: false, error: 'The live session has changed.' });
    await removeStageGuest(socketId);
    ack({ ok: true });
  };

  commands.live_self_mute = async ({ muted } = {}, ack) => {
    const host = hostSocketId();
    if (!room || room.isHost || !host || typeof muted !== 'boolean') {
      return ack({ ok: false, error: 'Could not notify the host about your microphone.' });
    }
    const result = await sendRoom('live_mute_state', { socketId: socket.id, muted }, host);
    if (result !== 'ok') return ack({ ok: false, error: 'Could not notify the host about your microphone.' });
    ack({ ok: true });
  };

  commands.live_guest_leave = () => {
    stopGuestRequestRetry();
    const host = hostSocketId();
    if (room && host && !room.isHost) sendRoom('cmd_guest_leave', { socketId: socket.id }, host);
  };

  ['webrtc_offer', 'webrtc_answer', 'ice_candidate'].forEach(event => {
    commands[event] = ({ targetSocketId, ...rest } = {}) => {
      if (!room || !targetSocketId) return;
      sendRoom(event, { ...rest, senderSocketId: socket.id }, targetSocketId);
    };
  });

  window.addEventListener('pagehide', () => {
    if (!room) return;
    try { room.channel.untrack(); } catch { /* page is closing */ }
  });

  if (options.autoConnect !== false) socket.connect();
  return socket;
}
