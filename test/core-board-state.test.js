const assert = require("node:assert/strict");
const test = require("node:test");

const {
  applyBoardOps,
  getRevision,
  normalizeSavedBoard,
  publicBoardState,
  publicBoardChanges,
  validateBoardState,
} = require("../core/board-state");

test("core validation sanitizes board state without server dependencies", () => {
  const result = validateBoardState({
    theme: "classic-white",
    items: [{
      type: "note",
      x: "12",
      y: 20,
      width: 100,
      height: 100,
      text: "a".repeat(300),
      color: "not-a-color",
      paperStyle: "yellow-sticky",
    }],
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.items[0].x, 12);
  assert.equal(result.value.items[0].text.length, 220);
  assert.equal(result.value.items[0].color, "#ffe98a");
});

test("core validation preserves safe item display metadata", () => {
  const result = validateBoardState({
    theme: "classic-white",
    items: [
      {
        id: "magnet-alpha",
        type: "alphabet",
        x: 0,
        y: 0,
        width: 68,
        height: 72,
        label: "B",
        magnetStyle: "classic",
        sizePreset: "jumbo",
        palette: {
          light: "#ffdf6b",
          base: "#f7b731",
          dark: "#d18412",
          unsafe: "nope",
        },
      },
      {
        id: "note-alpha",
        type: "note",
        x: 0,
        y: 0,
        width: 176,
        height: 176,
        text: "hello",
        paperStyle: "yellow-sticky",
        sizePreset: "large",
      },
      {
        id: "photo-alpha",
        type: "polaroid",
        x: 0,
        y: 0,
        width: 210,
        height: 248,
        src: "/api/assets/abcdefghijklmnopqrstuvwxyz123456.png",
        sizePreset: "mini",
      },
    ],
  });

  assert.equal(result.ok, true);
  assert.deepEqual(result.value.items[0].palette, {
    light: "#ffdf6b",
    base: "#f7b731",
    dark: "#d18412",
  });
  assert.equal(result.value.items[0].sizePreset, "jumbo");
  assert.equal(result.value.items[1].sizePreset, "large");
  assert.equal(result.value.items[2].sizePreset, "mini");
});

test("core validation accepts legacy photo data URLs", () => {
  const src = "data:image/png;base64,aGVsbG8=";
  const result = validateBoardState({
    items: [{
      type: "polaroid",
      x: 0,
      y: 0,
      width: 210,
      height: 248,
      src,
    }],
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.items[0].src, src);
});

test("core validation accepts local photo asset URLs", () => {
  const src = "/api/assets/abcdefghijklmnopqrstuvwxyz123456.png";
  const result = validateBoardState({
    items: [{
      type: "polaroid",
      x: 0,
      y: 0,
      width: 210,
      height: 248,
      src,
    }],
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.items[0].src, src);
});

test("core validation rejects external photo URLs", () => {
  for (const src of [
    "https://example.com/photo.png",
    "http://example.com/photo.png",
    "//example.com/photo.png",
  ]) {
    const result = validateBoardState({
      items: [{ type: "polaroid", src }],
    });

    assert.equal(result.ok, false, src);
    assert.equal(result.error, "Photo asset URLs must be local paths.", src);
  }
});

test("core validation rejects malformed photo asset URLs", () => {
  for (const src of [
    "/uploads/abcdefghijklmnopqrstuvwxyz123456.png",
    "/api/assets/short.png",
    "/api/assets/abcdefghijklmnopqrstuvwxyz123456.svg",
    "/api/assets/abcdefghijklmnopqrstuvwxyz123456.PNG",
    "/api/assets/abcdefghijklmnopqrstuvwxyz123456.png/extra",
    "/api/assets/abcdefghijklmnopqrstuvwxyz123456.png?download=1",
  ]) {
    const result = validateBoardState({
      items: [{ type: "polaroid", src }],
    });

    assert.equal(result.ok, false, src);
    assert.equal(result.error, "Photo asset URLs must match /api/assets/<assetId>.", src);
  }
});

test("public board state strips edit tokens", () => {
  const state = normalizeSavedBoard({
    editToken: "abcdefghijklmnopqrstuvwxyz123456",
    items: [],
    revision: 2,
  }, "kitchen");

  assert.equal(state.editToken, undefined);
  assert.equal(publicBoardState(state).editToken, undefined);
});

test("public board changes filters changes after a specific revision", () => {
  const state = normalizeSavedBoard({
    changes: [
      { revision: 1, opId: "op-1", clientId: "client-a", ops: [] },
      { revision: 2, opId: "op-2", clientId: "client-a", ops: [] },
      { revision: 3, opId: "op-3", clientId: "client-a", ops: [] },
    ],
  });

  const changes = publicBoardChanges(state, 1);
  assert.equal(changes.length, 2);
  assert.equal(changes[0].revision, 2);
  assert.equal(changes[1].revision, 3);
});

test("public board changes returns all changes if sinceRevision is 0", () => {
  const state = normalizeSavedBoard({
    changes: [
      { revision: 1, opId: "op-1", clientId: "client-a", ops: [] },
      { revision: 2, opId: "op-2", clientId: "client-a", ops: [] },
    ],
  });

  const changes = publicBoardChanges(state, 0);
  assert.equal(changes.length, 2);
  assert.equal(changes[0].revision, 1);
  assert.equal(changes[1].revision, 2);
});

test("public board changes handles state with no changes", () => {
  const state = normalizeSavedBoard({
    changes: undefined,
  });

  const changes = publicBoardChanges(state, 0);
  assert.equal(changes.length, 0);
});

test("public board changes handles empty state", () => {
  const changes = publicBoardChanges(undefined, 0);
  assert.equal(changes.length, 0);
});

test("core patch operations merge independent item edits", () => {
  const saved = normalizeSavedBoard({
    revision: 2,
    theme: "classic-white",
    items: [
      { id: "note-alpha", type: "note", x: 0, y: 0, width: 100, height: 100, text: "one" },
      { id: "emoji-beta", type: "emoji", x: 10, y: 10, width: 50, height: 50, emoji: "*" },
    ],
  }, "kitchen");

  const result = applyBoardOps(saved, {
    baseRevision: 1,
    clientId: "client-a",
    opId: "client-a:1",
    ops: [
      { type: "item.update", id: "note-alpha", patch: { text: "two" } },
      { type: "item.update", id: "emoji-beta", patch: { x: 42 } },
    ],
  });

  assert.equal(result.ok, true);
  assert.equal(result.value.revision, 3);
  assert.equal(result.value.items[0].text, "two");
  assert.equal(result.value.items[1].x, 42);
  assert.equal(result.value.changes.length, 1);
  assert.equal(result.value.changes[0].opId, "client-a:1");
});

test("core patch operations are idempotent by op id", () => {
  const saved = normalizeSavedBoard({
    revision: 3,
    theme: "classic-white",
    items: [{ id: "note-alpha", type: "note", x: 0, y: 0, width: 100, height: 100, text: "two" }],
    changes: [{ revision: 3, opId: "client-a:1", clientId: "client-a", ops: [] }],
  }, "kitchen");

  const result = applyBoardOps(saved, {
    clientId: "client-a",
    opId: "client-a:1",
    ops: [{ type: "item.update", id: "note-alpha", patch: { text: "three" } }],
  });

  assert.equal(result.ok, true);
  assert.equal(result.duplicate, true);
  assert.equal(result.value.revision, 3);
  assert.equal(result.value.items[0].text, "two");
});

test("getRevision extracts valid positive integers and defaults to 0", () => {
  assert.equal(getRevision(undefined), 0);
  assert.equal(getRevision(null), 0);
  assert.equal(getRevision({}), 0);

  assert.equal(getRevision({ revision: 0 }), 0);
  assert.equal(getRevision({ revision: 42 }), 42);

  assert.equal(getRevision({ revision: -1 }), 0);
  assert.equal(getRevision({ revision: -42 }), 0);

  assert.equal(getRevision({ revision: 3.14 }), 0);

  assert.equal(getRevision({ revision: "42" }), 0);
  assert.equal(getRevision({ revision: "0" }), 0);

  assert.equal(getRevision({ revision: Number.MAX_SAFE_INTEGER + 1 }), 0);
});

test("sticky note dimensions are clamped per axis on snapshot, add and update; other items unchanged", () => {
  const snapshot = validateBoardState({
    theme: "classic-white",
    items: [
      { id: "note-small", type: "note", x: 0, y: 0, width: 30, height: 150, text: "a" },
      { id: "note-big", type: "note", x: 0, y: 0, width: 900, height: 900, text: "b" },
      { id: "note-mixed", type: "note", x: 0, y: 0, width: 250, height: 50, text: "c" },
      { id: "note-nan", type: "note", x: 0, y: 0, width: "abc", height: null, text: "d" },
      { id: "board-one", type: "dryEraseBoard", x: 0, y: 0, width: 320, height: 220 },
      { id: "board-big", type: "dryEraseBoard", x: 0, y: 0, width: 900, height: 700 },
      { id: "emoji-one", type: "emoji", x: 0, y: 0, width: 30, height: 30, emoji: "*" },
    ],
  });
  assert.equal(snapshot.ok, true);
  const by = Object.fromEntries(snapshot.value.items.map((item) => [item.id, item]));
  const size = (id) => [by[id].width, by[id].height];
  assert.deepEqual(size("note-small"), [120, 150]);
  assert.deepEqual(size("note-big"), [400, 400]);
  assert.deepEqual(size("note-mixed"), [250, 100]);
  assert.deepEqual(size("board-one"), [320, 220]);
  assert.deepEqual(size("board-big"), [900, 700]);
  assert.deepEqual(size("emoji-one"), [30, 30]);
  // Unusable numbers fall back to a sane note default that is itself within bounds.
  assert.ok(by["note-nan"].width >= 120 && by["note-nan"].width <= 400);
  assert.ok(by["note-nan"].height >= 100 && by["note-nan"].height <= 400);

  const saved = normalizeSavedBoard({ revision: 1, theme: "classic-white", items: [] }, "kitchen");
  const added = applyBoardOps(saved, { baseRevision: 1, clientId: "c", opId: "c:1", ops: [
    { type: "item.add", item: { id: "note-added", type: "note", x: 0, y: 0, width: 5000, height: 1, text: "" } },
    { type: "item.add", item: { id: "board-added", type: "dryEraseBoard", x: 0, y: 0, width: 320, height: 220 } },
  ] });
  assert.equal(added.ok, true);
  assert.deepEqual([added.value.items[0].width, added.value.items[0].height], [400, 100]);

  let current = added.value;
  for (const [n, [patch, expected]] of [
    [{ width: 99999, height: 99999 }, { width: 400, height: 400 }],
    [{ width: 1, height: 1 }, { width: 120, height: 100 }],
    [{ width: 300 }, { width: 300, height: 100 }],
  ].entries()) {
    const updated = applyBoardOps(current, { baseRevision: current.revision, clientId: "c", opId: `c:u${n}`, ops: [{ type: "item.update", id: "note-added", patch }] });
    assert.equal(updated.ok, true);
    const note = updated.value.items.find((item) => item.id === "note-added");
    assert.deepEqual({ width: note.width, height: note.height }, expected);
    // Peers replay the recorded change, so it must carry clamped values, not the raw patch.
    const recorded = updated.value.changes.at(-1).ops[0].patch;
    for (const key of Object.keys(patch)) assert.equal(recorded[key], expected[key]);
    current = updated.value;
  }

  const board = applyBoardOps(current, { baseRevision: current.revision, clientId: "c", opId: "c:board", ops: [{ type: "item.update", id: "board-added", patch: { width: 900 } }] });
  assert.equal(board.value.items.find((item) => item.id === "board-added").width, 900);
});
