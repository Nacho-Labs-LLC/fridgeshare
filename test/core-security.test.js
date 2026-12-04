const test = require('node:test');
const assert = require('node:assert/strict');
const { applyBoardOps, normalizeSavedBoard, publicBoardState, publicBoardChanges, validateBoardState } = require('../core/board-state');
test('whole-state validation rejects duplicate explicit and normalized item identities without mutation', () => {
  for (const items of [
    [{ id: 'same-note', type: 'note' }, { id: 'same-note', type: 'note', text: 'replacement' }],
    [{ type: 'note' }, { id: 'legacy-0-note', type: 'note' }],
  ]) {
    const input = { theme: 'classic-white', items };
    const before = structuredClone(input);
    const result = validateBoardState(input);
    assert.equal(result.ok, false);
    assert.match(result.error, /id already exists/i);
    assert.deepEqual(input, before);
  }
});
test('editor add collision authorization uses the normalized item identity', () => {
  const saved = normalizeSavedBoard({ items: [{ type: 'note', locked: true, text: 'protected' }] }, 'test-board');
  const result = applyBoardOps(saved, { opId: 'collision:1', ops: [{ type: 'item.add', item: { type: 'note', text: 'replacement' } }] }, { canManage: false });
  assert.equal(result.ok, false); assert.equal(result.status, 403);
});
test('duplicate additions reject unlocked, administrator, same-batch and normalized identities atomically', () => {
  for (const canManage of [false, true]) {
    for (const normalized of [false, true]) {
      const item = normalized ? { type: 'note', text: 'original' } : { id: 'existing-note', type: 'note', text: 'original' };
      const saved = normalizeSavedBoard({ revision: 7, items: [item] }, 'test-board');
      const before = structuredClone(saved);
      const result = applyBoardOps(saved, { opId: 'duplicate:1', ops: [
        { type: 'item.update', id: saved.items[0].id, patch: { text: 'must roll back' } },
        { type: 'item.add', item: { ...item, text: 'replacement' } },
      ] }, { canManage });
      assert.equal(result.ok, false);
      assert.deepEqual(saved, before);
    }
    const saved = normalizeSavedBoard({ revision: 3, items: [] }, 'test-board');
    const before = structuredClone(saved);
    for (const item of [{ id: 'same-batch-note', type: 'note' }, { type: 'note' }]) {
      const result = applyBoardOps(saved, { opId: 'duplicate:batch', ops: [
        { type: 'item.add', item }, { type: 'item.add', item: { ...item, text: 'replacement' } },
      ] }, { canManage });
      assert.equal(result.ok, false);
      assert.deepEqual(saved, before);
    }
  }
});
test('patch additions cannot exceed board item limit', () => {
  const saved = normalizeSavedBoard({ items: Array.from({ length: 200 }, (_, i) => ({ id: `test-item-${i}`, type: 'note' })) }, 'test-board');
  const result = applyBoardOps(saved, { opId: 'max:1', ops: [{ type: 'item.add', item: { id: 'extra-note', type: 'note' } }] });
  assert.equal(result.ok, false);
});
test('public allowlists strip private metadata from snapshot and change records', () => {
  const state = { version: 1, id: 'test-board', credential: 'secret', adminPin: '12345678', items: [{ id: 'test-note', type: 'note', text: 'safe', pin: 'secret' }], changes: [{ revision: 1, opId: 'safe:1', private: 'secret', ops: [{ type: 'item.add', item: { id: 'test-note', type: 'note', text: 'safe', pin: 'secret' }, credential: 'secret' }, { type: 'item.update', id: 'test-note', patch: { text: 'safe', pin: 'secret' } }] }] };
  assert.equal(JSON.stringify(publicBoardState(state)).includes('secret'), false);
  assert.equal(JSON.stringify(publicBoardChanges(state, 0)).includes('secret'), false);
});
