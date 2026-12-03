const assert = require("node:assert/strict");
const { execFile } = require("node:child_process");
const { randomUUID } = require("node:crypto");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { promisify } = require("node:util");
const test = require("node:test");

const execFileAsync = promisify(execFile);
const repoRoot = path.resolve(__dirname, "..", "..");
const runId = `${process.pid}-${randomUUID().slice(0, 8)}`;
const containerName = `fridgeshare-runtime-smoke-${runId}`;
const builtImage = `fridgeshare-runtime-smoke:${runId}`;
const hostUserArgs = process.platform === "win32"
  ? []
  : ["--user", `${process.getuid()}:${process.getgid()}`];

async function docker(args, options = {}) {
  return execFileAsync("docker", args, {
    cwd: repoRoot,
    timeout: options.timeout ?? 120_000,
    windowsHide: true,
  });
}

async function loopbackBaseUrl(containerName) {
  const { stdout } = await docker(["port", containerName, "4173/tcp"]);
  const portMatch = stdout.match(/127\.0\.0\.1:(\d+)/);
  assert.ok(portMatch, `Docker did not publish a loopback host port: ${stdout}`);
  return `http://127.0.0.1:${portMatch[1]}`;
}

async function waitFor(url, description) {
  let lastError;
  const deadline = Date.now() + 30_000;

  while (Date.now() < deadline) {
    const controller = new AbortController();
    // Keep a referenced deadline while Docker is bringing the container up. This
    // avoids Node 20 treating a pending fetch as an idle test and cancelling it.
    const requestTimeout = setTimeout(() => controller.abort(), 2_000);
    try {
      const response = await fetch(url, { signal: controller.signal });
      if (response.ok) return response;
      lastError = new Error(`${description} returned ${response.status}`);
    } catch (error) {
      lastError = error;
    } finally {
      clearTimeout(requestTimeout);
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }

  throw new Error(`${description} did not become ready: ${lastError?.message ?? "unknown error"}`);
}

test("Docker image serves the self-host UI and bootstrap API with isolated state", async () => {
  let dataDir;
  let image = process.env.FRIDGESHARE_RUNTIME_IMAGE;
  let removeBuiltImage = false;

  try {
    dataDir = await fs.mkdtemp(path.join(os.tmpdir(), "fridgeshare-runtime-smoke-"));

    if (!image) {
      image = builtImage;
      removeBuiltImage = true;
      await docker(["build", "--tag", image, "."], { timeout: 180_000 });
    }

    await docker([
      "run",
      "--detach",
      "--name", containerName,
      ...hostUserArgs,
      "--label", "fridgeshare.runtime-smoke=true",
      "--publish", "127.0.0.1::4173",
      "--volume", `${dataDir}:/app/server/data`,
      "--env", "PORT=4173",
      "--env", "FRIDGE_SUPERADMIN_PIN=00123456",
      image,
    ]);

    let baseUrl = await loopbackBaseUrl(containerName);

    const root = await waitFor(`${baseUrl}/`, "root UI");
    const rootHtml = await root.text();
    assert.match(root.headers.get("content-type") ?? "", /^text\/html/);
    assert.match(rootHtml, /<div id="board-list"/);

    const bootstrap = await waitFor(`${baseUrl}/api/bootstrap?path=%2F`, "bootstrap API");
    assert.match(bootstrap.headers.get("content-type") ?? "", /^application\/json/);
    const body = await bootstrap.json();
    assert.equal(body.mode, "selfhost");
    assert.equal(body.apiBase, "/api/boards");

    const boardId = `runtime-smoke-${runId}`;
    const unlocked = await fetch(`${baseUrl}/api/auth/unlock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'instance', pin: '00123456' }),
    });
    assert.equal(unlocked.status, 200);
    const session = (await unlocked.json()).session;
    const created = await fetch(`${baseUrl}/api/selfhost/boards`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Fridge-Session': session },
      body: JSON.stringify({ slug: boardId, adminPin: '00234567', editorMode: 'open' }),
    });
    assert.equal(created.status, 201);
    const saved = await fetch(`${baseUrl}/api/boards/${boardId}`, {
      method: "PUT",
      headers: {
        "Content-Type": "application/json",
        "X-Fridge-Session": session,
      },
      body: JSON.stringify({
        baseRevision: 0,
        theme: "classic-white",
        items: [{
          id: "runtime-note",
          type: "note",
          x: 10,
          y: 20,
          width: 100,
          height: 100,
          text: "persisted through container restart",
        }],
      }),
    });
    assert.equal(saved.status, 200);

    const mountedBoard = JSON.parse(
      await fs.readFile(path.join(dataDir, "fridges", `${boardId}.json`), "utf8"),
    );
    assert.equal(mountedBoard.items[0].text, "persisted through container restart");

    await docker(["stop", containerName]);
    await docker(["start", containerName]);
    baseUrl = await loopbackBaseUrl(containerName);
    const reloaded = await waitFor(`${baseUrl}/api/boards/${boardId}`, "persisted board API");
    const reloadedBoard = await reloaded.json();
    assert.equal(reloadedBoard.items[0].text, "persisted through container restart");
    const staleSession = await fetch(`${baseUrl}/api/auth/session?boardId=${boardId}`, { headers: { 'X-Fridge-Session': session } });
    assert.equal((await staleSession.json()).access.capabilities.manageInstance, false);
    const relogin = await fetch(`${baseUrl}/api/auth/unlock`, {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ scope: 'board', boardId, role: 'admin', pin: '00234567' }),
    });
    assert.equal(relogin.status, 200);
  } finally {
    // All resources have unique names/paths owned by this test; never target compose services or volumes.
    await docker(["rm", "--force", containerName]).catch(() => {});
    if (removeBuiltImage) await docker(["image", "rm", "--force", builtImage]).catch(() => {});
    if (dataDir) await fs.rm(dataDir, { recursive: true, force: true });
  }
});

test("the published app image also runs an isolated, resource-capped public demo", async (t) => {
  let image = process.env.FRIDGESHARE_RUNTIME_IMAGE;
  const demoImage = `${builtImage}-demo`;
  const removeImage = !image;
  try {
    if (!image) {
      image = demoImage;
      await docker(["build", "--tag", image, "."], { timeout: 180_000 });
    }
    for (const shortened of [false, true]) {
      await t.test(shortened ? "scheduled reset removes visitor state and uploads" : "production defaults retain the four-hour reset", async () => {
        const name = `${containerName}-demo-${shortened ? "reset" : "default"}`;
        const uid = process.platform === "win32" ? 1000 : process.getuid();
        const gid = process.platform === "win32" ? 1000 : process.getgid();
        const started = Date.now();
        try {
          await docker([
            "run", "--detach", "--name", name, "--user", `${uid}:${gid}`,
            "--label", "fridgeshare.runtime-smoke=true",
            "--publish", "127.0.0.1::4173", "--read-only",
            "--cap-drop", "ALL", "--security-opt", "no-new-privileges:true",
            "--memory", "512m", "--cpus", "1", "--pids-limit", "64",
            "--tmpfs", `/data:rw,noexec,nosuid,nodev,size=96m,uid=${uid},gid=${gid},mode=0700`,
            "--tmpfs", `/tmp:rw,noexec,nosuid,nodev,size=16m,uid=${uid},gid=${gid},mode=0700`,
            "--env", "PORT=4173", "--env", "NODE_OPTIONS=--max-old-space-size=192",
            "--env", "FRIDGE_DEMO=1", "--env", "FRIDGE_DEMO_DATA_DIR=/data",
            // Leave native image processing ample setup time on capped CI runners.
            ...(shortened ? ["--env", "FRIDGE_TEST_CONFIG=1", "--env", "FRIDGE_TEST_RESET_MS=30000"] : []),
            image,
          ]);
          const base = await loopbackBaseUrl(name);
          const html = await (await waitFor(`${base}/`, "demo UI")).text();
          assert.match(html, /app-fridge\.js/);
          const initial = await (await fetch(`${base}/api/bootstrap`)).json();
          assert.equal(initial.demo, true);
          assert.equal(initial.boardId, "demo-board");
          assert.equal(initial.analytics, undefined);
          if (!shortened) {
            assert.ok(initial.nextResetAt >= started + 4 * 60 * 60 * 1000);
            assert.ok(initial.nextResetAt <= Date.now() + 4 * 60 * 60 * 1000);
          }
          const board = await (await fetch(`${base}/api/boards/demo-board`)).json();
          const locked = board.items.find((item) => item.locked);
          assert.ok(locked);
          const patch = (opId, ops, generation = initial.generation) => fetch(`${base}/api/boards/demo-board`, {
            method: "PATCH", headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ generation, opId, ops }),
          });
          assert.equal((await patch("runtime:locked", [{ type: "item.delete", id: locked.id }])).status, 403);
          const added = await patch("runtime:visitor", [{ type: "item.add", item: { id: "runtime-demo-note", type: "note", text: "temporary visitor content" } }]);
          assert.equal(added.status, 200);
          assert.ok((await (await fetch(`${base}/api/boards/demo-board`)).json()).items.some((item) => item.id === "runtime-demo-note"));
          const photo = await fs.readFile(path.join(repoRoot, "apps/selfhost/demo-assets/cat.jpg"));
          const upload = await fetch(`${base}/api/selfhost/uploads?boardId=demo-board`, {
            method: "POST", headers: { "Content-Type": "image/jpeg", "X-Fridge-Generation": initial.generation }, body: photo,
          });
          assert.equal(upload.status, 201, "the image's native Sharp dependency must process the upload");
          const asset = await upload.json();
          const served = await fetch(base + asset.src);
          assert.equal(served.status, 200);
          assert.match(served.headers.get("content-type"), /^image\/(jpeg|png|webp)/);
          assert.equal((await fetch(`${base}/api/auth/unlock`, {
            method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ scope: "instance", pin: "00123456" }),
          })).status, 403);
          if (shortened) {
            let fresh = initial;
            const deadline = initial.nextResetAt + 15_000;
            while (fresh.generation === initial.generation && Date.now() < deadline) {
              await new Promise((resolve) => setTimeout(resolve, 200));
              fresh = await (await fetch(`${base}/api/bootstrap`)).json();
            }
            assert.notEqual(fresh.generation, initial.generation);
            const reset = await (await fetch(`${base}/api/boards/demo-board`)).json();
            assert.equal(reset.items.some((item) => item.id === "runtime-demo-note"), false);
            assert.ok(reset.items.some((item) => item.id === locked.id && item.locked));
            assert.equal((await fetch(base + asset.src)).status, 404);
            const stale = await patch("runtime:stale", [{ type: "item.delete", id: "runtime-demo-note" }]);
            assert.equal(stale.status, 409);
            assert.equal((await stale.json()).code, "DEMO_RESET");
          }
        } finally {
          await docker(["rm", "--force", name]).catch(() => {});
        }
      });
    }
  } finally {
    if (removeImage) await docker(["image", "rm", "--force", demoImage]).catch(() => {});
  }
});
