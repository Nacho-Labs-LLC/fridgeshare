(function (root, factory) {
  const api = factory();
  if (typeof module === 'object' && module.exports) module.exports = api;
  if (root) root.FridgeBounds = api;
})(typeof window !== 'undefined' ? window : null, function () {
  'use strict';
  const BOARD_INSET = 20;
  const LIMIT = 101024;
  const number = (value, fallback) => Number.isFinite(Number(value)) ? Number(value) : fallback;
  const clamp = (value, min, max) => Math.max(min, Math.min(max, value));

  // Axis-aligned extents of the persisted, unanimated rotated rectangle.
  function getItemExtents(item) {
    const x = number(item.x, 0), y = number(item.y, 0);
    const width = clamp(number(item.width, 100), 0, 1000);
    const height = clamp(number(item.height, 100), 0, 1000);
    const rotation = number(item.rotation, 0);
    const halfWidth = (Math.abs(Math.cos(rotation)) * width + Math.abs(Math.sin(rotation)) * height) / 2;
    const halfHeight = (Math.abs(Math.sin(rotation)) * width + Math.abs(Math.cos(rotation)) * height) / 2;
    return { minX: x - halfWidth, minY: y - halfHeight, maxX: x + halfWidth, maxY: y + halfHeight, halfWidth, halfHeight };
  }

  function validBounds(bounds) {
    if (!bounds || typeof bounds !== 'object' || Array.isArray(bounds)) return false;
    const keys = ['minX', 'minY', 'maxX', 'maxY'];
    return Object.keys(bounds).length === 4 && keys.every(key => typeof bounds[key] === 'number' && Number.isFinite(bounds[key]) && Math.abs(bounds[key]) <= LIMIT)
      && bounds.maxX - bounds.minX >= 400 && bounds.maxY - bounds.minY >= 400;
  }

  function createBounds(items = []) {
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (const item of items) {
      if (!item || typeof item !== 'object') continue;
      const extents = getItemExtents({ ...item, x: clamp(number(item.x, 0), -100000, 100000), y: clamp(number(item.y, 0), -100000, 100000) });
      minX = Math.min(minX, extents.minX); minY = Math.min(minY, extents.minY);
      maxX = Math.max(maxX, extents.maxX); maxY = Math.max(maxY, extents.maxY);
    }
    if (minX === Infinity) return { minX: -1200, minY: -900, maxX: 1200, maxY: 900 };
    const width = Math.max(2400, maxX - minX + 512), height = Math.max(1800, maxY - minY + 512);
    const left = clamp((minX + maxX - width) / 2, -LIMIT, LIMIT - width);
    const top = clamp((minY + maxY - height) / 2, -LIMIT, LIMIT - height);
    return { minX: left, minY: top, maxX: left + width, maxY: top + height };
  }

  function normalizeBounds(bounds, items = []) {
    return validBounds(bounds) ? { minX: bounds.minX, minY: bounds.minY, maxX: bounds.maxX, maxY: bounds.maxY } : createBounds(items);
  }

  // Pure: callers assign the returned center; impossible fits remain detectable.
  function constrainItem(item, bounds, inset = BOARD_INSET) {
    const { halfWidth, halfHeight } = getItemExtents(item);
    const axis = (value, min, max) => min <= max ? clamp(value, min, max) : (min + max) / 2;
    return {
      x: axis(number(item.x, 0), Math.max(-100000, bounds.minX + inset + halfWidth), Math.min(100000, bounds.maxX - inset - halfWidth)),
      y: axis(number(item.y, 0), Math.max(-100000, bounds.minY + inset + halfHeight), Math.min(100000, bounds.maxY - inset - halfHeight)),
    };
  }

  function itemWithinBounds(item, bounds, inset = BOARD_INSET) {
    const e = getItemExtents(item), epsilon = 1e-7;
    return e.minX >= bounds.minX + inset - epsilon && e.maxX <= bounds.maxX - inset + epsilon
      && e.minY >= bounds.minY + inset - epsilon && e.maxY <= bounds.maxY - inset + epsilon;
  }
  return { BOARD_INSET, normalizeBounds, createBounds, getItemExtents, constrainItem, itemWithinBounds, validBounds };
});
