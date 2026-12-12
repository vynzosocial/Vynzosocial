const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../frontend/js/live.js'), 'utf8');
const realtime = fs.readFileSync(path.join(__dirname, '../frontend/js/realtime.js'), 'utf8');

function createElement(tagName) {
  let textContent = '';
  return {
    tagName,
    children: [],
    attributes: {},
    className: '',
    classList: {
      values: [],
      add(name) { this.values.push(name); },
      contains(name) { return this.values.includes(name); }
    },
    set textContent(value) {
      textContent = String(value);
      this.children = [];
    },
    get textContent() {
      return textContent + this.children.map(child => child.textContent).join('');
    },
    setAttribute(name, value) { this.attributes[name] = value; },
    append(...children) { this.children.push(...children); },
    appendChild(child) { this.children.push(child); }
  };
}

function renderGift(event) {
  const chatBox = createElement('div');
  const icons = source.slice(source.indexOf('const LIVE_GIFT_ICONS'), source.indexOf('\nfunction normalizeLiveLevel'));
  const renderer = source.slice(source.indexOf('function renderLiveGiftMessage('), source.indexOf('\nlet liveGridResizeObserver'));
  const context = vm.createContext({
    document: {
      getElementById: id => id === 'live-chat-messages' ? chatBox : null,
      createElement
    }
  });
  vm.runInContext(`${icons}\n${renderer}\nthis.renderGift = renderLiveGiftMessage;`, context);
  context.renderGift(event);
  return chatBox.children[0];
}

test('gift chat message shows the actual rose received', () => {
  const row = renderGift({
    giftId: 'rose',
    giftName: 'Rose',
    points: 1,
    senderName: 'Ava',
    receiverName: 'Sam',
    animated: false
  });

  assert.equal(row.children[0].textContent, '🌹');
  assert.equal(row.children[0].attributes['aria-hidden'], 'true');
  assert.equal(row.children[1].textContent, 'Ava sent Rose (1) to Sam');
  assert.equal(row.className, 'live-chat-message live-chat-system live-gift-message');
});

test('high-value gifts show their matching icon with the arrival animation', () => {
  const row = renderGift({
    giftId: 'dragon',
    giftName: 'Dragon',
    points: 2000,
    senderName: 'Ava',
    receiverName: 'Sam',
    animated: true
  });

  assert.equal(row.children[0].textContent, '🐉');
  assert.equal(row.classList.contains('is-animated'), true);
});

test('gift points appear on the correct camera tile and follow a returning user', () => {
  const makeFrame = peerId => {
    const badge = createElement('span');
    return { dataset: { peerId }, badge, querySelector: () => badge };
  };
  const frames = ['self', 'guest-new', 'other'].map(makeFrame);
  const renderer = source.slice(source.indexOf('function renderLiveGiftTotals()'), source.indexOf('\nfunction renderLiveGiftMessage('));
  const context = vm.createContext({
    document: { querySelectorAll: () => frames },
    socket: { id: 'host' },
    latestLiveViewers: [{ id: 'guest-user', socketId: 'guest-new' }],
    liveGiftTotals: [
      { socketId: 'host', userId: 'host-user', points: 5 },
      { socketId: 'guest-old', userId: 'guest-user', points: 101 }
    ]
  });
  vm.runInContext(renderer, context);
  context.renderLiveGiftTotals();
  assert.equal(frames[0].badge.textContent, '🎁 5');
  assert.equal(frames[1].badge.textContent, '🎁 101');
  assert.equal(frames[1].badge.attributes['aria-label'], '101 gift points received');
  assert.equal(frames[2].badge.hidden, true);
  context.liveGiftTotals = [];
  context.renderLiveGiftTotals();
  assert.equal(frames[0].badge.hidden, true);
});

test('host shares accumulated gift points with new viewers and ignores forged totals', () => {
  const messages = [];
  const events = [];
  const presence = {
    host: [{ isHost: true, userId: 'host-user', name: 'Host' }],
    sender: [{ userId: 'sender-user', name: 'Sender' }],
    guest: [{ userId: 'guest-user', name: 'Guest' }],
    returning: [{ userId: 'guest-user', name: 'Guest' }]
  };
  const room = {
    isHost: true,
    giftTotals: new Map(),
    channel: { presenceState: () => presence }
  };
  const helpers = realtime.slice(realtime.indexOf('  const sendGiftTotals ='), realtime.indexOf('  const applyGiftToRanking ='));
  const signal = realtime.slice(realtime.indexOf('  function onRoomSignal('), realtime.indexOf('\n  function onPresenceJoin('));
  const context = vm.createContext({
    room, socket: { id: 'host' }, hostSocketId: () => 'host',
    sendRoom(event, data, to) { messages.push({ event, data, to }); return Promise.resolve('ok'); },
    dispatch(event, data) { events.push({ event, data }); },
    applyGiftToRanking() {}, creditGiftReceiver() {}, giftSnapshot: () => ({}),
    getLiveGiftById: id => id === 'rose' ? { id, name: 'Rose', points: 1 } : { id, name: 'Fire', points: 5 },
    console
  });
  vm.runInContext(`${helpers}\n${signal}`, context);
  for (const [giftId, receiverSocketId] of [['rose', 'guest'], ['fire', 'returning']]) {
    context.onRoomSignal({ event: 'live_gift_sent', from: 'sender', data: { giftId, receiverSocketId } });
  }
  assert.equal(room.giftTotals.get('guest-user').points, 6);
  context.onRoomSignal({ event: 'live_gift_totals_request', from: 'sender', to: 'host', data: {} });
  const snapshot = messages.at(-1);
  assert.equal(snapshot.to, 'sender');
  assert.equal(snapshot.data[0].points, 6);
  const before = events.length;
  context.onRoomSignal({ event: 'live_gift_totals', from: 'sender', data: [{ points: 999 }] });
  assert.equal(events.length, before);
  context.onRoomSignal({ event: 'live_gift_totals', from: 'host', data: snapshot.data });
  assert.equal(events.at(-1).data[0].points, 6);
});

test('gift totals survive returning to the same live but reset for a new live', () => {
  const reset = source.slice(source.indexOf('function resetLiveGiftTotalsForSession('), source.indexOf('\nfunction renderLiveGiftTotals('));
  const context = vm.createContext({
    liveGiftTotalsSessionId: 'live-one',
    liveGiftTotals: [{ userId: 'guest-user', points: 6 }],
    latestLiveViewers: [{ id: 'guest-user', socketId: 'guest' }]
  });
  vm.runInContext(reset, context);

  context.resetLiveGiftTotalsForSession('live-one');
  assert.equal(context.liveGiftTotals[0].points, 6);
  context.resetLiveGiftTotalsForSession('live-two');
  assert.equal(context.liveGiftTotals.length, 0);
  assert.equal(context.latestLiveViewers.length, 0);
  assert.equal(context.liveGiftTotalsSessionId, 'live-two');
});
