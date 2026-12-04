const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, name), 'utf8');

test('distributed images include the MIT notice and retain bundled photo provenance', () => {
  for (const file of ['Dockerfile', 'Dockerfile.demo']) {
    assert.match(read(file), /^COPY LICENSE \.\/$/m);
    assert.match(read(file), /^COPY apps \.\/apps$/m);
  }
  assert.match(read('LICENSE'), /Copyright \(c\) 2026 Nacho Labs LLC/);
  assert.match(read('apps/selfhost/demo-assets/README.md'), /Unsplash License/);
});

test('dedicated demo image runs directly as non-root with a bounded Node heap', () => {
  const image = read('Dockerfile.demo');
  assert.match(image, /^USER 1000:1000$/m);
  assert.match(image, /--max-old-space-size=192/);
  assert.match(image, /CMD \["node", "server\/index\.js"\]/);
  assert.match(image, /^HEALTHCHECK /m);
});

test('demo Compose confines data and resources without publishing a host port', () => {
  const compose = read('docker-compose.demo.yml');
  assert.match(compose, /read_only: true/);
  assert.match(compose, /no-new-privileges:true/);
  assert.match(compose, /cap_drop:\s*\n\s*- ALL/);
  assert.match(compose, /mem_limit: 768m/);
  assert.match(compose, /pids_limit: 64/);
  assert.match(compose, /cpus: ["']?1(?:\.0)?["']?/);
  assert.match(compose, /\/data:.*size=96m.*uid=1000.*gid=1000/);
  assert.match(compose, /FRIDGE_DEMO: ['"]1['"]/);
  assert.match(compose, /FRIDGE_DEMO_DATA_DIR: \/data/);
  assert.match(compose, /FRIDGE_DEMO_PROXY_NETWORK:\?/);
  assert.match(compose, /FRIDGE_DEMO_TRUSTED_PROXIES:\?/);
  assert.doesNotMatch(compose, /^\s*ports:/m);
  assert.doesNotMatch(compose, /FRIDGE_SUPERADMIN_PIN|docker\.sock|privileged: true/);
});

test('proxy example overwrites forwarded identity and limits public API requests', () => {
  const proxy = read('deploy/nginx-demo.conf.example');
  assert.match(proxy, /proxy_set_header X-Forwarded-For \$remote_addr;/);
  assert.match(proxy, /limit_conn /);
  assert.match(proxy, /limit_req /);
  assert.match(proxy, /client_max_body_size 4m;/);
  assert.match(proxy, /proxy_request_buffering on;/);
  assert.match(proxy, /proxy_pass http:\/\/fridge-demo:4173;/);
  assert.doesNotMatch(proxy, /proxy_add_x_forwarded_for|Access-Control-Allow-Origin \*/);
});

async function renderNotice(demo) {
  let ready;
  const appended = [];
  const window = {
    addEventListener(name, callback) { if (name === 'DOMContentLoaded') ready = callback; },
    FridgeStorage: { BoardPersistence: class {} },
    FridgeAccess: class { setAccess(access) { this.access = access; } async refresh() {} },
    FridgeCanvas: class {},
  };
  const document = { createElement: () => ({}), querySelector: () => ({}), body: { append: node => appended.push(node) } };
  vm.runInNewContext(read('src/app-fridge.js'), {
    window, document, location: { pathname: '/' },
    fetch: async () => ({ ok: true, json: async () => ({ demo, boardId: 'demo-board', nextResetAt: Date.now() + 60000 }) }),
  });
  await ready();
  return appended;
}

test('demo notice explains that visitor content is public and private uploads do not belong there', async () => {
  const notices = await renderNotice(true);
  assert.equal(notices.length, 1);
  assert.match(notices[0].textContent, /Public demo.*reset/);
  assert.match(notices[0].textContent, /Shared with everyone/);
  assert.match(notices[0].textContent, /No private uploads/);
  assert.deepEqual(await renderNotice(false), []);
});
