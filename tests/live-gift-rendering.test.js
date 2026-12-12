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

test('only gifts worth more than 100 points are animated', () => {
  const gifts = fs.readFileSync(path.join(__dirname, '../frontend/js/live-gifts.js'), 'utf8')
    .replace(/^export /gm, '');
  const context = vm.createContext({});
  vm.runInContext(`${gifts}\nthis.getGift = getLiveGiftById;`, context);
  assert.equal(context.getGift('camera').animated, false);
  assert.equal(context.getGift('treasure-box').animated, true);
});

test('high-value gifts appear over video and disappear after the celebration', () => {
  const container = createElement('div');
  const timers = [];
  const icons = source.slice(source.indexOf('const LIVE_GIFT_ICONS'), source.indexOf('\nfunction normalizeLiveLevel'));
  const celebration = source.slice(source.indexOf('function showLiveGiftCelebration('), source.indexOf('\nlet liveGridResizeObserver'));
  const context = vm.createContext({
    document: {
      getElementById: id => id === 'live-gift-celebrations' ? container : null,
      createElement(tagName) {
        const element = createElement(tagName);
        element.remove = () => { container.children.splice(container.children.indexOf(element), 1); };
        return element;
      }
    },
    setTimeout(callback, delay) { timers.push({ callback, delay }); }
  });
  vm.runInContext(`${icons}\n${celebration}`, context);
  context.showLiveGiftCelebration({ animated: true, points: 100 });
  assert.equal(container.children.length, 0);
  context.showLiveGiftCelebration({
    animated: true, giftId: 'dragon', giftName: 'Dragon',
    points: 2000, senderName: '<Ava>', receiverName: 'Sam'
  });
  assert.equal(container.children[0].children[0].textContent, '🐉');
  assert.equal(container.children[0].children[1].textContent, '<Ava> sent Dragon (2000) to Sam');
  assert.equal(timers[0].delay, 3500);
  timers[0].callback();
  assert.equal(container.children.length, 0);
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
    localStorage: { getItem: () => JSON.stringify({ id: 'host-user' }) },
    socket: { id: 'host' },
    latestLiveViewers: [{ id: 'guest-user', socketId: 'guest-new' }],
    liveGiftTotals: [
      { userId: 'host-user', points: 5 },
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

test('gift notifications are verified against the database and duplicates are ignored', async () => {
  const events = [];
  const presence = {
    host: [{ isHost: true, userId: 'host-user', name: 'Host' }],
    sender: [{ userId: 'sender-user', name: 'Sender' }],
    guest: [{ userId: 'guest-user', name: 'Guest' }],
    returning: [{ userId: 'guest-user', name: 'Guest' }]
  };
  const room = {
    sessionId: 'room',
    seenGifts: new Set(),
    giftValidations: new Set(),
    giftTotalsRevision: 0,
    channel: { presenceState: () => presence }
  };
  const helpers = realtime.slice(realtime.indexOf('  const refreshGiftTotals ='), realtime.indexOf('  const applyGiftToRanking ='));
  const signal = realtime.slice(realtime.indexOf('  function onRoomSignal('), realtime.indexOf('\n  function onPresenceJoin('));
  const context = vm.createContext({
    room, socket: { id: 'host' }, hostSocketId: () => 'host',
    dispatch(event, data) { events.push({ event, data }); },
    supabase: { rpc: async (name, args) => name === 'live_gift_totals'
      ? { data: [{ userId: 'guest-user', points: 1 }] }
      : { data: { id: args.p_id, senderUserId: 'sender-user', receiverUserId: 'guest-user', giftId: 'rose', points: 1 } } },
    applyGiftToRanking() {}, giftSnapshot: () => ({}),
    getLiveGiftById: id => ({ id, name: 'Rose', points: 1 }),
    console
  });
  vm.runInContext(`${helpers}\n${signal}`, context);
  context.onRoomSignal({ event: 'live_gift_sent', from: 'guest', data: { id: 'gift' } });
  context.onRoomSignal({ event: 'live_gift_sent', from: 'sender', data: { id: 'gift', receiverSocketId: 'guest' } });
  context.onRoomSignal({ event: 'live_gift_sent', from: 'sender', data: { id: 'gift', receiverSocketId: 'guest' } });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(events.filter(event => event.event === 'live_gift_sent').length, 1);
  assert.equal(events.find(event => event.event === 'live_gift_totals').data[0].points, 1);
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
