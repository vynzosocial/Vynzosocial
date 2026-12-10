export const LIVE_DAILY_FREE_POINTS = 200;

export const LIVE_GIFT_CATALOG = Object.freeze([
  { id: 'like', name: 'Like', points: 1 },
  { id: 'rose', name: 'Rose', points: 1 },
  { id: 'heart', name: 'Heart', points: 1 },
  { id: 'star', name: 'Star', points: 1 },
  { id: 'clap', name: 'Clap', points: 1 },
  { id: 'fire', name: 'Fire', points: 5 },
  { id: 'coffee', name: 'Coffee', points: 5 },
  { id: 'cake', name: 'Cake', points: 5 },
  { id: 'balloon', name: 'Balloon', points: 10 },
  { id: 'diamond', name: 'Diamond', points: 10 },
  { id: 'crown', name: 'Crown', points: 20 },
  { id: 'microphone', name: 'Microphone', points: 20 },
  { id: 'headphones', name: 'Headphones', points: 30 },
  { id: 'gamepad', name: 'Gamepad', points: 30 },
  { id: 'camera', name: 'Camera', points: 100 },
  { id: 'sunglasses', name: 'Sunglasses', points: 100 },
  { id: 'rocket', name: 'Rocket', points: 100 },
  { id: 'super-chat', name: 'Super Chat', points: 100 },
  { id: 'treasure-box', name: 'Treasure Box', points: 200 },
  { id: 'sports-car', name: 'Sports Car', points: 200 },
  { id: 'motorbike', name: 'Motorbike', points: 500 },
  { id: 'golden-ring', name: 'Golden Ring', points: 500 },
  { id: 'vip-badge', name: 'VIP Badge', points: 750 },
  { id: 'magic-wand', name: 'Magic Wand', points: 1000 },
  { id: 'helicopter', name: 'Helicopter', points: 1250 },
  { id: 'lion', name: 'Lion', points: 1500 },
  { id: 'dragon', name: 'Dragon', points: 2000 },
  { id: 'yacht', name: 'Yacht', points: 2500 },
  { id: 'castle', name: 'Castle', points: 3000 },
  { id: 'galaxy', name: 'Galaxy', points: 4000 },
  { id: 'meteor', name: 'Meteor', points: 5000 },
  { id: 'phoenix', name: 'Phoenix', points: 6500 },
  { id: 'king-throne', name: 'King Throne', points: 8000 },
  { id: 'universe', name: 'Universe', points: 10000 },
  { id: 'legend-drop', name: 'Legend Drop', points: 15000 }
].map(gift => Object.freeze({ ...gift, animated: gift.points >= 100 })));

export const LIVE_GIFT_MAP = Object.freeze(new Map(LIVE_GIFT_CATALOG.map(gift => [gift.id, gift])));

export function getLiveGiftById(giftId) {
  return LIVE_GIFT_MAP.get(giftId) || null;
}

export function levelThreshold(level) {
  if (!Number.isInteger(level) || level < 1) return 0;
  if (level === 1) return 0;
  let total = 0;
  for (let rank = 1; rank < level; rank += 1) total += levelStep(rank);
  return total;
}

export function pointsToLevel(points) {
  const totalPoints = Number.isFinite(points) ? Math.max(0, Math.floor(points)) : 0;
  let level = 1;
  let consumed = 0;
  while (true) {
    const needed = levelStep(level);
    if (consumed + needed > totalPoints) return level;
    consumed += needed;
    level += 1;
  }
}

export function pointsToLevelProgress(points) {
  const totalPoints = Number.isFinite(points) ? Math.max(0, Math.floor(points)) : 0;
  const level = pointsToLevel(totalPoints);
  const floor = levelThreshold(level);
  const next = levelThreshold(level + 1);
  return {
    level,
    points: totalPoints,
    currentLevelFloor: floor,
    nextLevelAt: next,
    pointsIntoLevel: totalPoints - floor,
    pointsNeededForNext: Math.max(0, next - totalPoints)
  };
}

function levelStep(rank) {
  if (rank <= 0) return 0;
  if (rank >= 1 && rank <= 4) return 100 * (2 ** (rank - 1));
  if (rank === 5) return 1500;
  if (rank % 2 === 0) return 2000 * (2 ** Math.floor((rank - 6) / 2));
  return 3000 * (2 ** Math.floor((rank - 7) / 2));
}