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

test('rocket gift chat uses the transparent rocket artwork', () => {
  const row = renderGift({
    giftId: 'rocket', giftName: 'Rocket', points: 100,
    senderName: 'Ava', receiverName: 'Sam', animated: false
  });
  const image = row.children[0].children[0];
  assert.equal(image.src, '../assets/gifts/rocket.png');
  assert.equal(image.alt, '');
  assert.equal(row.children[1].textContent, 'Ava sent Rocket (100) to Sam');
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

test('gift catalog marks only gifts worth more than 100 points as animated', () => {
  const gifts = fs.readFileSync(path.join(__dirname, '../frontend/js/live-gifts.js'), 'utf8')
    .replace(/^export /gm, '');
  const context = vm.createContext({});
  vm.runInContext(`${gifts}\nthis.getGift = getLiveGiftById;`, context);
  assert.equal(context.getGift('camera').animated, false);
  assert.equal(context.getGift('treasure-box').animated, true);
});

test('gift picker opens, selects and sends a gift, and can be closed', () => {
  const elements = {};
  const events = {};
  let focused = '';
  const makeControl = id => ({
    id,
    hidden: id === 'live-gift-panel',
    dataset: {},
    attributes: {},
    classList: { toggle() {} },
    setAttribute(name, value) { this.attributes[name] = value; },
    addEventListener(name, callback) { events[`${id}:${name}`] = callback; },
    focus() { focused = id; },
    replaceChildren(...children) { this.children = children; },
    querySelectorAll() { return this.children; },
    querySelector() { return makeControl('gift-icon'); }
  });
  for (const id of ['live-gift-toggle', 'live-gift-panel', 'live-gift-close', 'live-gift-recipient',
    'live-gift-grid', 'live-gift-selected', 'live-gift-send']) {
    elements[id] = makeControl(id);
  }
  let emitted;
  let giftCount = 0;
  const controls = source.slice(source.indexOf('function attachLiveGiftControls('), source.indexOf('\nfunction updateLiveGiftRecipients('));
  const context = vm.createContext({
    document: {
      getElementById: id => elements[id],
      createElement: () => makeControl(`gift-item-${giftCount++}`)
    },
    LIVE_GIFT_CATALOG: [
      { id: 'rose', name: 'Rose', points: 1, animated: false },
      { id: 'dragon', name: 'Dragon', points: 2000, animated: true }
    ],
    selectedLiveGiftId: 'rose',
    latestLiveViewers: [],
    renderLiveGiftIcon() {},
    escapeHtml: value => value,
    updateLiveGiftRecipients() {},
    renderLiveGiftWallet() {},
    renderLiveGiftRankings() {},
    socket: { emit(event, data, callback) { emitted = { event, data }; callback({ ok: true }); } },
    setTimeout: () => 1,
    clearTimeout() {},
    showLiveError(message) { throw new Error(message); }
  });
  vm.runInContext(controls, context);
  context.attachLiveGiftControls('room');
  const panel = elements['live-gift-panel'];
  const toggle = elements['live-gift-toggle'];
  const gifts = elements['live-gift-grid'].children;

  events['live-gift-toggle:click']();
  assert.equal(panel.hidden, false);
  assert.equal(toggle.attributes['aria-expanded'], 'true');
  assert.equal(focused, 'live-gift-close');
  assert.equal(gifts[0].attributes['aria-label'], 'Rose, 1 point');
  assert.equal(gifts[1].attributes['aria-label'], 'Dragon, 2000 points, animated');
  events['gift-item-1:click']();
  assert.equal(elements['live-gift-selected'].textContent, 'Selected: Dragon · 2000 points ✨');
  assert.equal(gifts[0].attributes['aria-selected'], 'false');
  assert.equal(gifts[1].attributes['aria-selected'], 'true');

  elements['live-gift-recipient'].value = 'viewer';
  events['live-gift-send:click']();
  assert.equal(emitted.event, 'live_send_gift');
  assert.equal(emitted.data.giftId, 'dragon');
  assert.equal(emitted.data.receiverSocketId, 'viewer');
  assert.equal(panel.hidden, true);
  assert.equal(focused, 'live-gift-toggle');

  events['live-gift-toggle:click']();
  events['live-gift-close:click']();
  assert.equal(panel.hidden, true);
  events['live-gift-toggle:click']();
  let prevented = false;
  events['live-gift-panel:keydown']({ key: 'Escape', preventDefault() { prevented = true; } });
  assert.equal(prevented, true);
  assert.equal(panel.hidden, true);
  assert.equal(toggle.attributes['aria-expanded'], 'false');
  assert.equal(focused, 'live-gift-toggle');
});

test('gift recipients are limited to the host and guests on stage', () => {
  const select = {
    value: '', disabled: false,
    replaceChildren(...options) { this.children = options; this.value = options[0]?.value || ''; }
  };
  const send = { disabled: false, dataset: {} };
  const notice = {};
  const controls = source.slice(source.indexOf('function updateLiveGiftRecipients('), source.indexOf('\nfunction renderLiveGiftWallet('));
  const context = vm.createContext({
    document: {
      getElementById: id => ({ 'live-gift-recipient': select, 'live-gift-send': send, 'live-gift-eligibility': notice })[id],
      createElement: () => ({})
    },
    localStorage: { getItem: () => JSON.stringify({ id: 'guest-user' }) },
    socket: { id: 'guest' }, liveHostSocketId: 'host',
    stageGuestIds: new Set(['guest', 'stage-guest']), guestOnStage: false,
    isGuestRole: () => true, normalizeLiveLevel: () => 0
  });
  vm.runInContext(controls, context);
  const viewers = [
    { socketId: 'host', id: 'host-user', username: 'Host' },
    { socketId: 'guest', id: 'guest-user', username: 'Me' },
    { socketId: 'stage-guest', id: 'stage-user', username: 'Stage' },
    { socketId: 'viewer', id: 'viewer-user', username: 'Viewer' }
  ];
  context.updateLiveGiftRecipients(viewers);
  assert.deepEqual(select.children.map(item => item.value), ['host', 'stage-guest']);
  assert.equal(send.disabled, true);
  assert.match(notice.textContent, /Join the stage/);
  context.guestOnStage = true;
  context.updateLiveGiftRecipients(viewers);
  assert.equal(send.disabled, false);
  context.stageGuestIds.delete('stage-guest');
  context.updateLiveGiftRecipients(viewers);
  assert.deepEqual(select.children.map(item => item.value), ['host']);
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
    animated: true, giftId: 'lion', giftName: 'Lion',
    points: 2000, senderName: '<Ava>', receiverName: 'Sam'
  });
  assert.equal(container.children[0].children[0].textContent, '🦁');
  assert.equal(container.children[0].children[1].textContent, '<Ava> sent Lion (2000) to Sam');
  assert.equal(timers[0].delay, 3500);
  timers[0].callback();
  assert.equal(container.children.length, 0);
});

test('the 100-point rocket plays its transparent launch when received', () => {
  const container = createElement('div');
  const images = [];
  const timers = new Map();
  let nextTimer = 0;
  const icons = source.slice(source.indexOf('const LIVE_GIFT_ICONS'), source.indexOf('\nfunction normalizeLiveLevel'));
  const celebration = source.slice(source.indexOf('function showLiveGiftCelebration('), source.indexOf('\nlet liveGridResizeObserver'));
  const context = vm.createContext({
    document: {
      getElementById: () => container,
      createElement(tagName) {
        const element = createElement(tagName);
        element.remove = () => { container.children.splice(container.children.indexOf(element), 1); };
        if (tagName === 'img') images.push(element);
        return element;
      }
    },
    window: { matchMedia: () => ({ matches: false }) },
    console,
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(`${icons}\n${celebration}`, context);
  context.showLiveGiftCelebration({
    giftId: 'rocket', giftName: 'Rocket', points: 100,
    senderName: 'Ava', receiverName: 'Sam', animated: false
  });
  assert.match(images[0].src, /^\.\.\/assets\/gifts\/rocket\.webp\?launch=\d+-1$/);
  assert.equal(container.children.length, 0, 'animation waits for the image to load');
  images[0].onload();
  assert.equal(container.children.length, 1);
  assert.equal(container.children[0].classList.contains('is-rocket'), true);
  const timer = [...timers.values()][0];
  assert.equal(timer.delay, 3500);
  timer.callback();
  assert.equal(container.children.length, 0);

  context.showLiveGiftCelebration({
    giftId: 'rocket', giftName: 'Rocket', points: 100,
    senderName: 'Ava', receiverName: 'Sam', animated: false
  });
  assert.match(images[1].src, /^\.\.\/assets\/gifts\/rocket\.webp\?launch=\d+-2$/);
  assert.notEqual(images[1].src, images[0].src, 'each launch has a separate image cache entry');
  images[1].onload();
  container.children[0].remove();

  context.window.matchMedia = () => ({ matches: true });
  context.showLiveGiftCelebration({
    giftId: 'rocket', giftName: 'Rocket', points: 100,
    senderName: 'Ava', receiverName: 'Sam', animated: false
  });
  assert.equal(images[2].src, '../assets/gifts/rocket.png');
  images[2].onload();
  assert.equal(container.children.length, 1);
  container.children[0].remove();

  const errors = [];
  context.console = { error: message => errors.push(message) };
  context.window.matchMedia = () => ({ matches: false });
  context.showLiveGiftCelebration({
    giftId: 'rocket', giftName: 'Rocket', points: 100,
    senderName: 'Ava', receiverName: 'Sam', animated: false
  });
  images[3].onerror();
  assert.equal(container.children[0].children[0].textContent, '🚀');
  assert.match(errors[0], /Unable to load/);
});

test('rocket fade begins after all animation frames and finishes before removal', () => {
  const asset = fs.readFileSync(path.join(__dirname, '../frontend/assets/gifts/rocket.webp'));
  let duration = 0;
  for (let offset = 12; offset + 8 <= asset.length;) {
    const size = asset.readUInt32LE(offset + 4);
    if (asset.toString('ascii', offset, offset + 4) === 'ANMF') {
      duration += asset.readUIntLE(offset + 20, 3);
    }
    offset += 8 + size + (size % 2);
  }
  const css = fs.readFileSync(path.join(__dirname, '../frontend/css/live.css'), 'utf8');
  const rocketRule = css.match(/\.live-gift-celebration\.is-rocket,\s*\.live-gift-celebration\.is-dragon\s*\{([^}]+)\}/)[1];
  const fade = rocketRule.match(/animation:\s*live-gift-rocket-fade\s+(\d+)ms\s+ease-out\s+(\d+)s\s+forwards/);
  assert.ok(fade, 'rocket has a delayed fade');
  assert.equal(Number(fade[2]) * 1000, duration);
  assert.equal(Number(fade[2]) * 1000 + Number(fade[1]), 3500);
  assert.match(css, /@keyframes live-gift-rocket-fade\s*\{\s*from\s*\{\s*opacity:\s*1;\s*\}\s*to\s*\{\s*opacity:\s*0;/);
});

test('dragon celebration replays its transparent artwork and sound, with reduced-motion and error fallbacks', async () => {
  const asset = fs.readFileSync(path.join(__dirname, '../frontend/assets/gifts/dragon.webp'));
  assert.equal(asset.toString('ascii', 0, 4), 'RIFF');
  assert.equal(asset.toString('ascii', 8, 12), 'WEBP');
  assert.ok(asset[20] & 0x10, 'animated artwork includes transparency');
  let animationDuration = 0;
  let loopCount;
  for (let offset = 12; offset + 8 <= asset.length;) {
    const tag = asset.toString('ascii', offset, offset + 4);
    const size = asset.readUInt32LE(offset + 4);
    if (tag === 'ANIM') loopCount = asset.readUInt16LE(offset + 12);
    if (tag === 'ANMF') animationDuration += asset.readUIntLE(offset + 20, 3);
    offset += 8 + size + (size % 2);
  }
  assert.equal(loopCount, 1, 'the animation plays once');
  assert.equal(animationDuration, 3000, 'the full animation plays before fading');
  const soundAsset = fs.readFileSync(path.join(__dirname, '../frontend/assets/gifts/dragon-roar.wav'));
  assert.equal(soundAsset.toString('ascii', 0, 4), 'RIFF');
  assert.equal(soundAsset.toString('ascii', 8, 12), 'WAVE');
  const container = createElement('div');
  const images = [];
  const sounds = [];
  const timers = new Map();
  const errors = [];
  let nextTimer = 0;
  const icons = source.slice(source.indexOf('const LIVE_GIFT_ICONS'), source.indexOf('\nfunction normalizeLiveLevel'));
  const celebration = source.slice(source.indexOf('function showLiveGiftCelebration('), source.indexOf('\nlet liveGridResizeObserver'));
  const context = vm.createContext({
    document: {
      getElementById: () => container,
      createElement(tagName) {
        const element = createElement(tagName);
        element.remove = () => { container.children.splice(container.children.indexOf(element), 1); };
        if (tagName === 'img') images.push(element);
        return element;
      }
    },
    window: { matchMedia: () => ({ matches: false }) },
    Audio: class {
      constructor(src) { this.src = src; sounds.push(this); }
      play() {
        this.played = true;
        return sounds.length === 2 ? Promise.reject(new Error('Autoplay blocked')) : Promise.resolve();
      }
    },
    console: { error: message => errors.push(message), warn: message => errors.push(message) },
    setTimeout(callback, delay) { const id = ++nextTimer; timers.set(id, { callback, delay }); return id; },
    clearTimeout(id) { timers.delete(id); }
  });
  vm.runInContext(`${icons}\n${celebration}`, context);
  const gift = { giftId: 'dragon', giftName: 'Dragon', points: 2000, animated: true, senderName: 'Ava', receiverName: 'Sam' };
  context.showLiveGiftCelebration(gift);
  assert.match(images[0].src, /\/dragon\.webp\?launch=\d+-1$/);
  assert.equal(container.children.length, 0);
  assert.equal(sounds.length, 0);
  images[0].onload();
  assert.equal(container.children[0].classList.contains('is-dragon'), true);
  assert.equal(container.children[0].children[1].textContent, 'Ava sent Dragon (2000) to Sam');
  assert.equal(sounds[0].src, '../assets/gifts/dragon-roar.wav');
  assert.equal(sounds[0].played, true);
  const removal = [...timers.values()][0];
  assert.equal(removal.delay, 3500);
  removal.callback();
  assert.equal(container.children.length, 0);

  context.showLiveGiftCelebration(gift);
  assert.match(images[1].src, /\/dragon\.webp\?launch=\d+-2$/);
  assert.notEqual(images[1].src, images[0].src);
  images[1].onerror();
  assert.equal(container.children[0].children[0].textContent, '🐉');
  assert.match(errors[0], /Unable to load the dragon/);
  await Promise.resolve();
  assert.match(errors[1], /Unable to play the dragon gift sound/);
  container.children[0].remove();

  context.window.matchMedia = () => ({ matches: true });
  context.showLiveGiftCelebration(gift);
  assert.equal(images.length, 2);
  assert.equal(sounds.length, 3);
  assert.equal(container.children[0].children[0].textContent, '🐉');
  assert.equal(container.children[0].classList.contains('is-dragon'), false);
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
