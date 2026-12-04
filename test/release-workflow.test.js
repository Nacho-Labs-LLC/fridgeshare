const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const test = require('node:test');
const { spawnSync } = require('node:child_process');

function job(workflow, name) {
  const match = workflow.match(new RegExp(`^  ${name}:\\n([\\s\\S]*?)(?=^  [a-z][a-z-]*:|$(?![\\s\\S]))`, 'm'));
  assert.ok(match, `missing ${name} job`);
  return match[1];
}

function candidateScript() {
  const candidate = job(read('publish.yml'), 'candidate');
  const match = candidate.match(/        run: \|\n([\s\S]*)/);
  assert.ok(match, 'candidate must execute its source guard before registry access');
  return match[1].replace(/^          /gm, '');
}

const root = path.resolve(__dirname, '..');
const read = name => fs.readFileSync(path.join(root, '.github/workflows', name), 'utf8');

test('CI is reusable without losing master, PR, browser, or persistent Docker gates', () => {
  const ci = read('ci.yml');
  assert.match(ci, /^  workflow_call:/m);
  assert.match(ci, /push:\n    branches: \[master\]/);
  assert.match(ci, /pull_request:\n    branches: \[master\]/);
  assert.match(ci, /permissions:\n  contents: read/);
  assert.match(ci, /actions\/checkout@v7\n        with:\n          ref: \$\{\{ github.sha \}\}/);
  for (const command of ['npm ci', 'npm run check', 'npx playwright install --with-deps chromium', 'npm run test:e2e', 'docker build --tag fridgeshare-ci-smoke .', 'FRIDGESHARE_RUNTIME_IMAGE=fridgeshare-ci-smoke npm run test:runtime']) {
    assert.ok(ci.includes(`run: ${command}`), `missing gate: ${command}`);
  }
  assert.doesNotMatch(ci, /secrets: inherit|secrets\.|pull_request_target|continue-on-error/);
});

test('publication depends on the complete reusable CI on the same immutable candidate', () => {
  const publish = read('publish.yml');
  assert.match(publish, /push:\n    tags:\n      - 'v\*'/);
  assert.match(publish, /^  workflow_dispatch:/m);
  const validate = job(publish, 'validate');
  assert.match(validate, /needs: candidate/);
  assert.match(validate, /uses: \.\/\.github\/workflows\/ci.yml/);
  const writer = job(publish, 'publish');
  assert.match(writer, /needs: \[candidate, validate\]/);
  assert.match(writer, /actions\/checkout@v7\n        with:\n          ref: \$\{\{ github.sha \}\}/);
  assert.doesNotMatch(publish, /secrets: inherit|pull_request_target|continue-on-error|if: always\(\)/);
  assert.match(publish, /concurrency:\n  group: fridgeshare-publish\n  cancel-in-progress: false/);
  assert.match(writer, /type=sha,format=long/);
  assert.match(writer, /org.opencontainers.image.revision=\$\{\{ github.sha \}\}/);
  for (const value of ['nacholabs/fridgeshare', 'ghcr.io/nacho-labs-llc/fridgeshare', 'type=semver,pattern={{version}}', 'type=semver,pattern={{major}}.{{minor}}', 'type=raw,value=latest', 'platforms: linux/amd64,linux/arm64', 'push: true', 'secrets.DOCKER_USERNAME', 'secrets.DOCKER_PASSWORD', 'secrets.GITHUB_TOKEN']) {
    assert.ok(writer.includes(value), `must preserve ${value}`);
  }
});

test('candidate guard accepts release tags and default-branch dispatch, not arbitrary branches or PRs', () => {
  const script = candidateScript();
  assert.doesNotMatch(script, /\$\{\{/); // All event data enters through env, not shell interpolation.
  const candidate = job(read('publish.yml'), 'candidate');
  for (const binding of ['EVENT_NAME: ${{ github.event_name }}', 'SOURCE_REF: ${{ github.ref }}', 'DEFAULT_BRANCH: ${{ github.event.repository.default_branch }}']) {
    assert.ok(candidate.includes(binding), `missing trusted context binding: ${binding}`);
  }
  for (const [event, ref, allowed] of [
    ['push', 'refs/tags/v1.2.3', true],
    ['workflow_dispatch', 'refs/tags/v1.2.3-rc.1', true],
    ['workflow_dispatch', 'refs/heads/master', true],
    ['workflow_dispatch', 'refs/heads/feature', false],
    ['push', 'refs/heads/master', false],
    ['pull_request', 'refs/tags/v1.2.3', false],
    ['workflow_dispatch', 'refs/tags/vnot-a-version', false],
    ['push', 'refs/tags/v1.2', false],
    ['push', 'refs/tags/v01.2.3', false],
    ['push', 'refs/tags/v1.2.3-01', false],
    ['push', 'refs/tags/v1.2.3-1rc.01beta+build.007', true],
    ['workflow_dispatch', 'refs/heads/master; exit 0', false],
  ]) {
    const result = spawnSync('bash', ['-e', '-u', '-o', 'pipefail', '-c', script], {
      env: { ...process.env, EVENT_NAME: event, SOURCE_REF: ref, DEFAULT_BRANCH: 'master' }, encoding: 'utf8',
    });
    assert.equal(result.status === 0, allowed, `${event} ${ref}: ${result.stderr}`);
  }
});
