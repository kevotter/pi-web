import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createJiti } from "jiti";

test("first OAuth login and API-key save leave shared model defaults alone", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "pi-web-auth-defaults-"));
  const previous = process.env.PI_CODING_AGENT_DIR;
  process.env.PI_CODING_AGENT_DIR = dir;
  t.after(async () => {
    if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
    else process.env.PI_CODING_AGENT_DIR = previous;
    await rm(dir, { recursive: true, force: true });
  });
  // A provider with no available model until the credential is supplied.
  const runtime = join(dir, "runtime.mjs");
  await writeFile(runtime, `
    let available = false;
    const login = async () => { available = true; return { type: "api_key", key: "fixture" }; };
    const models = [{ provider: "radius", id: "first" }];
    const provider = {
      getProvider: () => ({ auth: { oauth: {}, apiKey: { login } } }),
      login,
      getModels: () => models,
      getAvailable: async () => available ? models : [],
    };
    export function createModelRuntimeWithExtensions() { available = false; return provider; }
    export function getModelRuntimeWithExtensions() { return provider; }
    export function createLoginOptions() { return { options: {}, flush() {} }; }
  `);
  const jiti = createJiti(import.meta.url, { alias: { "@/lib/model-runtime": runtime, "@": process.cwd() } });
  const oauth = await jiti.import("./login/[provider]/route.ts");
  const apiKey = await jiti.import("./api-key/[provider]/route.ts");
  const params = { params: Promise.resolve({ provider: "radius" }) };
  const settings = join(dir, "settings.json");
  await t.test("API-key save preserves a temporarily unavailable preference", async () => {
    const saved = { defaultProvider: "unavailable", defaultModel: "preferred" };
    await writeFile(settings, JSON.stringify(saved));
    const response = await apiKey.POST(new Request("http://localhost/", {
      method: "POST", body: JSON.stringify({ apiKey: "fixture" }),
    }), params);
    assert.equal((await response.json()).success, true);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), saved);
  });

  await t.test("OAuth does not create a preference", async () => {
    await writeFile(settings, "{}");
    const stream = await oauth.GET(new Request("http://localhost/"), params);
    assert.match(await stream.text(), /"type":"success"/);
    assert.deepEqual(JSON.parse(await readFile(settings, "utf8")), {});
  });
});
