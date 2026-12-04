const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const test = require('node:test');
const { FileBoardStore } = require('../apps/selfhost/file-board-store');

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

test('uncached migration cannot overwrite an acknowledged write or serialize other boards', { timeout: 5000 }, async (t) => {
  const dataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'board-concurrency-'));
  const store = new FileBoardStore({ dataDir });
  const filePath = path.join(dataDir, 'race-board.json');
  await fs.writeFile(filePath, JSON.stringify({ revision: 0, items: [] }));
  const migrationPaused = deferred();
  const resumeMigration = deferred();
  const originalRename = fs.rename;
  let paused = false;
  t.mock.method(fs, 'rename', async (source, destination) => {
    if (destination === filePath && !paused) {
      paused = true;
      migrationPaused.resolve();
      await resumeMigration.promise;
    }
    return originalRename(source, destination);
  });

  let firstRead;
  let replacement;
  try {
    firstRead = store.read('race-board');
    await migrationPaused.promise;
    // A second GET can race the migration as well as an explicit mutation.
    const secondRead = store.read('race-board');
    replacement = store.write('race-board', {
      revision: 1, items: [], bounds: { x: 0, y: 0, width: 1200, height: 900 },
    });
    // Another board must finish while this board's migration is paused.
    assert.equal((await store.write('other-board', { revision: 2, items: [] })).ok, true);
    // Old implementations acknowledge the replacement while migration is paused.
    // Fixed implementations queue it. The timeout releases only that queued case;
    // the failing interleaving explicitly waits for acknowledgment before release.
    let timer;
    await Promise.race([
      replacement,
      new Promise((resolve) => { timer = setTimeout(resolve, 100); }),
    ]);
    clearTimeout(timer);
    resumeMigration.resolve();
    const results = await Promise.all([firstRead, secondRead, replacement]);
    assert.ok(results.every((result) => result.ok));
    assert.equal(results[2].value.revision, 1);
    assert.equal(JSON.parse(await fs.readFile(filePath, 'utf8')).revision, 1,
      'migration must not overwrite an acknowledged revision on disk');
    assert.equal((await store.read('race-board')).value.revision, 1,
      'migration must not replace the acknowledged revision in cache');
    assert.equal((await new FileBoardStore({ dataDir }).read('race-board')).value.revision, 1);
  } finally {
    resumeMigration.resolve();
    await Promise.allSettled([firstRead, replacement].filter(Boolean));
    await fs.rm(dataDir, { recursive: true, force: true });
  }
});
