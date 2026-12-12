import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { Api, CLIENT, withDevice } from "../src/remote";
import type { Fetch } from "../src/remote";

function api(fetch: Fetch, device: string | null = "dev-1") {
  const waits: number[] = [];
  const a = new Api({ server: "https://kura.test/", token: () => Promise.resolve("tok"), device: () => device, fetch, sleep: (ms) => { waits.push(ms); return Promise.resolve(); } });
  return { a, waits };
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}): Response =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });

describe("the API client", () => {
  it("sends the token, the device and the client version", async () => {
    let url = "";
    let headers: unknown = null;
    const { a } = api((u, init) => { url = u; headers = init.headers; return Promise.resolve(json(200, [])); });
    await a.vaults();
    expect(url).toBe("https://kura.test/v1/vaults");
    expect(headers).toMatchObject({ authorization: "Bearer tok", "x-kura-device": "dev-1", "x-kura-client": CLIENT });
  });

  it("waits out 429 per Retry-After, then gives up with the problem", async () => {
    const answers = [json(429, { type: "/v1/problems/rate_limited" }, { "retry-after": "7" }), json(200, { id: "d2" })];
    const { a, waits } = api(() => Promise.resolve(answers.shift() ?? json(500, null)));
    expect(await a.register("phone", "mobile")).toBe("d2");
    expect(waits).toEqual([7000]);
    const always = api(() => Promise.resolve(json(429, { type: "/v1/problems/rate_limited" })));
    await expect(always.a.vaults()).rejects.toMatchObject({ status: 429, kind: "rate_limited" });
    expect(always.waits).toHaveLength(4);
  });

  it("asks for changes without an epoch when the core has none, null or undefined", async () => {
    const urls: string[] = [];
    const { a } = api((u) => { urls.push(u); return Promise.resolve(json(200, { items: [] })); });
    const r = a.remote("v1");
    await r.changes(0, null, 0);
    // What wasm-bindgen hands over for `Option::None`.
    await r.changes(0, undefined, 0);
    await r.changes(5, "e-1", 0);
    expect(urls).toEqual([
      "https://kura.test/v1/vaults/v1/changes?since=0&start=0&folders=true",
      "https://kura.test/v1/vaults/v1/changes?since=0&start=0&folders=true",
      "https://kura.test/v1/vaults/v1/changes?since=5&start=0&epoch=e-1&folders=true",
    ]);
  });

  it("reports a run's counts to the vault, as JSON", async () => {
    let call: { url: string; method: string | undefined; body: unknown } | null = null;
    const { a } = api((u, init) => {
      call = { url: u, method: init.method, body: init.body };
      return Promise.resolve(new Response(null, { status: 204 }));
    });
    await a.report("v1", { pending: 0, conflicts: 1, unsyncable: 2, failed: 0 });
    expect(call).toEqual({ url: "https://kura.test/v1/vaults/v1/sync/report", method: "PUT", body: '{"pending":0,"conflicts":1,"unsyncable":2,"failed":0}' });
  });

  it("maps refusals to problems and outages to errors", async () => {
    await expect(api(() => Promise.resolve(json(403, { type: "/v1/problems/insufficient_role", detail: "editor required" }))).a.vaults())
      .rejects.toMatchObject({ status: 403, kind: "insufficient_role", detail: "editor required" });
    await expect(api(() => Promise.resolve(new Response("oops", { status: 404 }))).a.vaults()).rejects.toMatchObject({ kind: "unknown" });
    await expect(api(() => Promise.resolve(json(500, null))).a.vaults()).rejects.toThrow(/server error 500/);
    await expect(api(() => Promise.reject(new Error("offline"))).a.vaults()).rejects.toThrow(/cannot reach/);
  });

  it("parses vaults, tickets and the events URL", async () => {
    const vaults = [
      { id: "v1", name: "notes", role: "editor", chunking: { min: 1, avg: 2, max: 3 }, maxFileSize: 1024, configSync: ["plugins", 7] },
      { id: 5 },
      { id: "v2", name: "x", role: "viewer", chunking: { min: "a" } },
    ];
    expect(await api(() => Promise.resolve(json(200, vaults))).a.vaults()).toEqual([
      { id: "v1", name: "notes", role: "editor", chunking: { min: 1, avg: 2, max: 3 }, maxFileSize: 1024, configSync: ["plugins"], configShared: [], vaultPlugins: false },
    ]);
    expect(await api(() => Promise.resolve(json(200, { x: 1 }))).a.vaults()).toEqual([]);
    expect(await api(() => Promise.resolve(json(200, { ticket: "abc" }))).a.ticket("v1")).toBe("abc");
    await expect(api(() => Promise.resolve(json(200, {}))).a.ticket("v1")).rejects.toThrow(/no ticket/);
    await expect(api(() => Promise.resolve(json(201, {})), null).a.register("x", "desktop")).rejects.toThrow(/no device/);
    expect(api(() => Promise.resolve(json(200, {}))).a.eventsUrl("v1", "t/+")).toBe("wss://kura.test/v1/vaults/v1/events?ticket=t%2F%2B");
  });

  it("exposes one vault to the core", async () => {
    const calls: string[] = [];
    const fetch: Fetch = (url, init) => {
      calls.push(`${init.method ?? ""} ${url.replace("https://kura.test/v1/vaults/v1", "")}`);
      if (url.endsWith("/chunks/missing")) return Promise.resolve(json(200, { missing: ["h1", 2] }));
      if (url.includes("/chunks/") && init.method === "GET") return Promise.resolve(new Response(new Uint8Array([1, 2]), { status: 200 }));
      if (url.includes("/blobs/") && init.method === "GET") return Promise.resolve(json(200, { size: 2, chunks: ["h1"] }));
      return Promise.resolve(new Response(null, { status: 204 }));
    };
    const r = api(fetch).a.remote("v1");
    expect(await r.missing(["h1", "h2"])).toEqual(["h1"]);
    await r.putChunk("h1", new Uint8Array([1]));
    expect(await r.getChunk("h1")).toEqual(new Uint8Array([1, 2]));
    await r.putBlob("b", 2, ["h1"]);
    expect(await r.getBlob("b")).toEqual({ size: 2, chunks: ["h1"] });
    expect(calls).toEqual(["POST /chunks/missing", "PUT /chunks/h1", "GET /chunks/h1", "PUT /blobs/b", "GET /blobs/b"]);
    const bad = api(() => Promise.resolve(json(200, { nope: 1 }))).a.remote("v1");
    await expect(bad.getBlob("b")).rejects.toThrow(/manifest/);
    expect(await bad.missing([])).toEqual([]);
  });

  it("reads in batches, and falls back on an older server's 405 (RFC 0002)", async () => {
    const calls: string[] = [];
    const fetch: Fetch = (url, init) => {
      calls.push(`${init.method ?? ""} ${url.replace("https://kura.test/v1/vaults/v1", "")} ${typeof init.body === "string" ? init.body : ""}`);
      if (url.endsWith("/blobs/batch")) return Promise.resolve(json(200, { manifests: [{ hash: "b", size: 2, chunks: ["h1", 3] }, { nope: 1 }], missing: ["x"] }));
      return Promise.resolve(new Response(new Uint8Array([7, 8]), { status: 200 }));
    };
    const r = api(fetch).a.remote("v1");
    expect(await r.getBlobs(["b", "x"])).toEqual([{ hash: "b", size: 2, chunks: ["h1"] }]);
    expect(await r.getChunkRecords(["h1"])).toEqual(new Uint8Array([7, 8]));
    expect(calls).toEqual(['POST /blobs/batch {"blobs":["b","x"]}', 'POST /chunks/batch {"chunks":["h1"]}']);
    const older = api(() => Promise.resolve(new Response(null, { status: 405 }))).a.remote("v1");
    expect(await older.getBlobs(["b"])).toBeNull();
    expect(await older.getChunkRecords(["h1"])).toBeNull();
    const gone = api(() => Promise.resolve(json(404, { type: "/v1/problems/not_found" }))).a.remote("v1");
    await expect(gone.getBlobs(["b"])).rejects.toMatchObject({ status: 404 });
    await expect(gone.getChunkRecords(["h1"])).rejects.toMatchObject({ status: 404 });
    const odd = api(() => Promise.resolve(json(200, { nope: 1 }))).a.remote("v1");
    await expect(odd.getBlobs(["b"])).rejects.toThrow(/manifests/);
  });

  it("registers a device the server does not know once, never a revoked one", async () => {
    let device = "from-another-server";
    let registered = 0;
    const problem = (kind: string) => json(401, { type: `/v1/problems/${kind}` });
    // The server knows only "fresh".
    const b = new Api({
      server: "https://kura.test/", token: () => Promise.resolve("tok"), device: () => device, sleep: () => Promise.resolve(),
      fetch: (_, init) => Promise.resolve(new Headers(init.headers).get("x-kura-device") === "fresh" ? json(200, []) : problem("device_unknown")),
    });
    const register = (id: string) => () => { registered++; device = id; return Promise.resolve(); };
    expect(await withDevice(() => b.vaults(), register("fresh"))).toEqual([]);
    expect(registered).toBe(1);
    // Still unknown after its one registration: the problem, not a loop.
    device = "stale";
    await expect(withDevice(() => b.vaults(), register("unknown-too"))).rejects.toMatchObject({ kind: "device_unknown" });
    expect(registered).toBe(2);
    const revoked = api(() => Promise.resolve(problem("device_revoked")));
    await expect(withDevice(() => revoked.a.vaults(), register("fresh"))).rejects.toMatchObject({ kind: "device_revoked" });
    expect(registered).toBe(2);
  });
});

describe("RFC 0010 in the API client", () => {
  it("names this build's manifest version, and records the server's", async () => {
    const pkg: unknown = JSON.parse(readFileSync(new URL("../manifest.json", import.meta.url), "utf8"));
    expect(CLIENT).toBe(`kura-plugin/${typeof pkg === "object" && pkg !== null && "version" in pkg ? String(pkg.version) : ""}`);
    const { a } = api(() => Promise.resolve(json(200, [{ id: "v", name: "n", role: "manager", chunking: { min: 1, avg: 2, max: 3 }, configSync: ["plugins"], configShared: ["snippets", 3], vaultPlugins: true }], { "x-kura-server": "kura-server/0.4.0" })));
    expect(a.serverVersion).toBeNull();
    expect(await a.vaults()).toEqual([{ id: "v", name: "n", role: "manager", chunking: { min: 1, avg: 2, max: 3 }, maxFileSize: null, configSync: ["plugins"], configShared: ["snippets"], vaultPlugins: true }]);
    expect(a.serverVersion).toBe("kura-server/0.4.0");
  });

  it("reads and sets the member's shares, and installs a plugin's three files as base64 JSON", async () => {
    const calls: { url: string; method: string | undefined; body: unknown }[] = [];
    const doc = { defaults: ["snippets"], choices: { "plugin:cal": true, bad: "x" }, shared: ["snippets", "plugin:cal"], vaultPlugins: ["tasks"] };
    const { a } = api((u, init) => {
      calls.push({ url: u, method: init.method, body: typeof init.body === "string" ? JSON.parse(init.body) : init.body });
      return Promise.resolve(json(200, u.includes("/plugins/") ? { id: "tasks" } : doc));
    });
    expect(await a.shares("v1")).toEqual({ ...doc, choices: { "plugin:cal": true } });
    await a.setShare("v1", "plugin:cal", false);
    await a.clearShare("v1", "themes");
    await a.installPlugin("v1", "tasks", "vault", { manifest: new TextEncoder().encode("{}"), main: new Uint8Array([0, 255]) });
    expect(calls).toEqual([
      { url: "https://kura.test/v1/vaults/v1/config/shares", method: "GET", body: undefined },
      { url: "https://kura.test/v1/vaults/v1/config/shares/plugin%3Acal", method: "PUT", body: { shared: false } },
      { url: "https://kura.test/v1/vaults/v1/config/shares/themes", method: "DELETE", body: undefined },
      { url: "https://kura.test/v1/vaults/v1/config/plugins/tasks?target=vault", method: "PUT", body: { manifest: "e30=", main: "AP8=" } },
    ]);
    await expect(api(() => Promise.resolve(json(200, []))).a.shares("v1")).rejects.toThrow("unexpected shares");
  });

  it("names the space, hides skipped paths, and refuses every upload when read-only", async () => {
    const urls: string[] = [];
    const { a } = api((u) => { urls.push(u); return Promise.resolve(json(200, { items: [{ path: "plugins/x/main.js" }, { path: "plugins/y/main.js" }] })); });
    const r = a.remote("v1", "config-vault", { readOnly: true, skip: (p) => p.startsWith("plugins/x/") });
    expect(await r.changes(0, null, 0)).toEqual({ items: [{ path: "plugins/y/main.js" }] });
    expect(urls).toEqual(["https://kura.test/v1/vaults/v1/changes?since=0&start=0&space=config-vault"]);
    await expect(r.missing(["h"])).rejects.toMatchObject({ status: 403, kind: "insufficient_role" });
    await expect(r.commit({})).rejects.toMatchObject({ status: 403 });
    expect(urls).toHaveLength(1);
  });
});
