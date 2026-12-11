const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');

const source = fs.readFileSync(path.join(__dirname, '../frontend/js/live.js'), 'utf8');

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
