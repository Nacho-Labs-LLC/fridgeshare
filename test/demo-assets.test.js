const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const { fork } = require('node:child_process');
const { validateBoardState } = require('../core/board-state');
let child, root, base;
test.before(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'fridge-demo-assets-'));
  child = fork(path.join(__dirname, 'runtime/api-fixture.cjs'), {
    env: {...process.env, FRIDGE_DEMO:'1', FRIDGE_DEMO_DATA_DIR:root},
    stdio:['ignore','pipe','pipe','ipc'],
  });
  base = await new Promise((resolve,reject) => {
    child.once('message', ({port}) => resolve(`http://127.0.0.1:${port}`));
    child.once('exit', code => reject(new Error(`Demo exited: ${code}`)));
  });
});
test.after(async () => {
  if (child && child.exitCode === null) {
    const exited = new Promise(resolve => child.once('exit',resolve));
    child.kill(); await exited;
  }
  if (root) await fs.rm(root,{recursive:true,force:true});
});
test('demo photo validation allows only the two bundled local images', () => {
  for (const name of ['cat.jpg','dog.jpg']) {
    assert.equal(validateBoardState({items:[{id:'photo-test',type:'polaroid',src:`/api/demo-assets/${name}`}]}).ok,true);
  }
  for (const src of ['/api/demo-assets/README.md','/api/demo-assets/../server.js','/api/demo-assets/cat.jpg?file=secret','https://example.com/cat.jpg']) {
    assert.equal(validateBoardState({items:[{id:'photo-test',type:'polaroid',src}]}).ok,false);
  }
});
test('bundled demo photos return real JPEGs without exposing neighboring source files', async () => {
  for (const name of ['cat.jpg','dog.jpg']) {
    const response = await fetch(`${base}/api/demo-assets/${name}`);
    assert.equal(response.status,200);
    assert.match(response.headers.get('content-type'),/^image\/jpeg/);
    const bytes = Buffer.from(await response.arrayBuffer());
    assert.ok(bytes.length > 10000);
    assert.deepEqual([...bytes.subarray(0,3)],[255,216,255]);
    const head = await fetch(`${base}/api/demo-assets/${name}`,{method:'HEAD'});
    assert.equal(head.status,200);
    assert.equal((await head.arrayBuffer()).byteLength,0);
  }
  for (const name of ['README.md','server.js','cat.png','%2e%2e%2fserver.js']) {
    const response = await fetch(`${base}/api/demo-assets/${name}`);
    assert.equal(response.status,404);
  }
});
