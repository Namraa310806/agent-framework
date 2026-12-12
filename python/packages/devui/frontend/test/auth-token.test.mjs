// Copyright (c) Microsoft. All rights reserved.

import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer as createTcpServer } from "node:net";
import { setTimeout as delay } from "node:timers/promises";
import { after, before, test } from "node:test";
import { fileURLToPath } from "node:url";
import { createServer } from "vite";

// Exercises the real bundled ApiClient (native fetch) against a real uvicorn-hosted
// DevServer, so header bytes on the wire match what a browser sends.

const PYTHON = process.env.DEVUI_TEST_PYTHON || "python";

let server;
let ApiClient;
const originalStorage = globalThis.localStorage;

before(async () => {
  const store = new Map();
  globalThis.localStorage = {
    getItem: (key) => store.get(key) ?? null,
    setItem: (key, value) => store.set(key, String(value)),
    removeItem: (key) => store.delete(key),
  };
  server = await createServer({
    configFile: false,
    root: fileURLToPath(new URL("..", import.meta.url)),
    resolve: { alias: { "@": fileURLToPath(new URL("../src", import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true, include: [] },
  });
  ({ ApiClient } = await server.ssrLoadModule("/src/services/api.ts"));
});

after(async () => {
  await server?.close();
  globalThis.localStorage = originalStorage;
});

async function freePort() {
  const probe = createTcpServer();
  await new Promise((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address();
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

const SERVER_SCRIPT = `
import os
import uvicorn
from agent_framework_devui import DevServer

port = int(os.environ["DEVUI_TEST_PORT"])
app = DevServer(auth_token=os.environ["DEVUI_TEST_AUTH_TOKEN"]).get_app()
uvicorn.run(app, host="127.0.0.1", port=port, log_level="warning")
`;

async function startDevServer(authToken) {
  const port = await freePort();
  const child = spawn(PYTHON, ["-c", SERVER_SCRIPT], {
    env: { ...process.env, DEVUI_TEST_PORT: String(port), DEVUI_TEST_AUTH_TOKEN: authToken },
    stdio: ["ignore", "ignore", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => {
    stderr += chunk;
  });

  const baseUrl = `http://127.0.0.1:${port}`;
  const deadline = Date.now() + 30000;
  for (;;) {
    try {
      const response = await fetch(`${baseUrl}/health`);
      if (response.ok) break;
    } catch {
      // Server not up yet.
    }
    if (Date.now() > deadline) {
      child.kill();
      throw new Error(`DevServer did not start on port ${port}. stderr:\n${stderr}`);
    }
    await delay(100);
  }

  return {
    port,
    baseUrl,
    stop: () => child.kill(),
  };
}

test("ASCII bearer token authenticates and a wrong token is rejected", async (t) => {
  const devServer = await startDevServer("secret");
  t.after(() => devServer.stop());
  const client = new ApiClient(devServer.baseUrl);

  client.setAuthToken("secret");
  await client.getMeta();

  client.setAuthToken("wrong");
  await assert.rejects(client.getMeta(), /UNAUTHORIZED/);
});

test("Latin-1 bearer token authenticates and a wrong token is rejected", async (t) => {
  const devServer = await startDevServer("sécret");
  t.after(() => devServer.stop());
  const client = new ApiClient(devServer.baseUrl);

  client.setAuthToken("sécret");
  await client.getMeta();

  client.setAuthToken("wrong");
  await assert.rejects(client.getMeta(), /UNAUTHORIZED/);
});

test("bearer token ending in a Latin-1 character authenticates", async (t) => {
  const devServer = await startDevServer("secretà");
  t.after(() => devServer.stop());
  const client = new ApiClient(devServer.baseUrl);

  client.setAuthToken("secretà");
  await client.getMeta();

  client.setAuthToken("wrong");
  await assert.rejects(client.getMeta(), /UNAUTHORIZED/);
});

test("configured token above U+00FF never matches and returns 401", async (t) => {
  const devServer = await startDevServer("secret€");
  t.after(() => devServer.stop());
  const client = new ApiClient(devServer.baseUrl);

  client.setAuthToken("secret");
  await assert.rejects(client.getMeta(), /UNAUTHORIZED/);
});

test("presented token above U+00FF cannot be sent by fetch", async (t) => {
  const devServer = await startDevServer("secret€");
  t.after(() => devServer.stop());
  const client = new ApiClient(devServer.baseUrl);

  client.setAuthToken("secret€");
  await assert.rejects(client.getMeta(), (error) => error instanceof TypeError);
});
