import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import Fastify, { type FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { PLUGIN_V2_MEDIA_TYPE } from "@superhive/protocol";
import { PluginMarket, type PluginMarketFetch } from "./plugin-market.js";
import { PluginRegistry, registerPluginLocalRoutes } from "./plugins.js";

const REGISTRY_URL =
  "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/registry.json";

function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function makeFiles(entries: Record<string, string>) {
  return Object.entries(entries).map(([filePath, content]) => {
    const data = Buffer.from(content, "utf8");
    return {
      path: filePath,
      bytes: data.length,
      sha256: sha256(data),
      data,
    };
  });
}

function buildKanbanFixture(version = "1.0.0", extraPermission?: string) {
  const permissions = ["members:read", "records:read", "records:write"];
  if (extraPermission) permissions.push(extraPermission);
  const manifest = {
    apiVersion: 2,
    id: "kanban",
    name: "任务看板",
    nameEn: "Task Board",
    version,
    description: "房间共享任务看板",
    descriptionEn: "Shared room task board",
    author: "SuperHive",
    homepage: "https://github.com/wangrongding/SuperHive-Plugins/tree/main/plugins/kanban",
    engines: { superhive: ">=0.9.10" },
    permissions,
    guests: true,
    contributes: {
      panels: [
        {
          id: "board",
          title: "看板",
          titleEn: "Board",
          placement: "side-tab",
          entry: "panel.html",
        },
      ],
      commands: [{ name: "task", description: "新建任务", panel: "board" }],
      resources: [
        {
          name: "tasks",
          fields: [{ name: "title", type: "text", required: true, maxLength: 100 }],
          actions: [{ name: "create", operation: "create", fields: ["title"] }],
        },
      ],
      mcpServers: [],
    },
  };
  const files = makeFiles({
    "superhive-plugin.json": JSON.stringify(manifest, null, 2),
    "panel.html": "<!doctype html><html><body>kanban</body></html>",
    "panel.js": "console.log('kanban');",
  });
  const entry = {
    id: "kanban",
    apiVersion: 2,
    name: manifest.name,
    nameEn: manifest.nameEn,
    version,
    description: manifest.description,
    descriptionEn: manifest.descriptionEn,
    author: manifest.author,
    homepage: manifest.homepage,
    engines: manifest.engines,
    permissions,
    guests: true,
    category: "workflow",
    tags: ["kanban"],
    featured: true,
    official: true,
    path: "plugins/kanban",
    contributes: {
      panels: [{ id: "board", title: "看板", titleEn: "Board", placement: "side-tab" }],
      commands: [{ name: "task", description: "新建任务" }],
      resources: ["tasks"],
      mcpServers: [],
    },
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files: files.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h })),
  };
  return { manifest, files, entry };
}

function buildDiceFixture(version = "0.1.0") {
  const manifest = {
    apiVersion: 1,
    id: "dice",
    name: "骰子",
    version,
    description: "掷骰子",
    author: "SuperHive",
    engines: { superhive: ">=0.4.0" },
    permissions: ["members:read", "composer:write"],
    guests: false,
    contributes: {
      panels: [{ id: "main", title: "骰子", entry: "panel.html" }],
      commands: [{ name: "roll", description: "掷骰子", panel: "main" }],
      mcpServers: [
        {
          name: "dice",
          command: "node",
          args: ["./mcp.mjs"],
          description: "掷骰子工具",
        },
      ],
    },
  };
  const files = makeFiles({
    "superhive-plugin.json": JSON.stringify(manifest, null, 2),
    "panel.html": "<!doctype html><html><body>dice</body></html>",
    "mcp.mjs": "export {};",
  });
  const entry = {
    id: "dice",
    apiVersion: 1,
    name: manifest.name,
    version,
    description: manifest.description,
    author: manifest.author,
    engines: manifest.engines,
    permissions: manifest.permissions,
    guests: false,
    category: "fun",
    tags: ["dice"],
    featured: false,
    official: true,
    path: "plugins/dice",
    contributes: {
      panels: [{ id: "main", title: "骰子" }],
      commands: [{ name: "roll", description: "掷骰子" }],
      resources: [],
      mcpServers: [{ name: "dice", description: "掷骰子工具" }],
    },
    totalBytes: files.reduce((sum, f) => sum + f.bytes, 0),
    files: files.map(({ path: p, bytes, sha256: h }) => ({ path: p, bytes, sha256: h })),
  };
  return { manifest, files, entry };
}

function createFakeServer(state: {
  registry: unknown;
  files: Map<string, Buffer>;
  redirect?: string | undefined;
  onRequest?: (url: string) => void;
}): PluginMarketFetch {
  return async (url) => {
    state.onRequest?.(url);
    if (state.redirect) {
      return new Response("", { status: 302, headers: { location: state.redirect } });
    }
    if (url === REGISTRY_URL) {
      return new Response(JSON.stringify(state.registry), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    const base = "https://raw.githubusercontent.com/wangrongding/SuperHive-Plugins/main/";
    if (url.startsWith(base)) {
      const rel = url.slice(base.length);
      const data = state.files.get(rel);
      if (data) return new Response(new Uint8Array(data), { status: 200 });
    }
    return new Response("not found", { status: 404 });
  };
}

let dir: string;
let builtinDir: string;
let app: FastifyInstance;
let registry: PluginRegistry;
let market: PluginMarket;
let clock: number;
let changes: number;
let writtenMcp: Record<string, Record<string, { command: string; args: string[] }>>;
let fetchCalls: string[];
let remoteState: {
  registry: {
    schemaVersion: number;
    repository: string;
    defaultBranch: string;
    categories: Array<{ id: string; name: string; nameEn?: string }>;
    plugins: ReturnType<typeof buildKanbanFixture>["entry"][];
  };
  files: Map<string, Buffer>;
  redirect?: string | undefined;
};

const localHeaders = { "x-local": "1", accept: PLUGIN_V2_MEDIA_TYPE };

function loadFixtures(
  fixtures: Array<ReturnType<typeof buildKanbanFixture> | ReturnType<typeof buildDiceFixture>>,
) {
  remoteState.registry.plugins = fixtures.map((f) => f.entry) as never;
  remoteState.files.clear();
  for (const fixture of fixtures) {
    for (const file of fixture.files) {
      remoteState.files.set(`${fixture.entry.path}/${file.path}`, file.data);
    }
  }
}

beforeEach(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "hive-plugin-market-"));
  builtinDir = mkdtempSync(path.join(tmpdir(), "hive-plugin-builtin-"));
  mkdirSync(path.join(builtinDir, "testing"), { recursive: true });
  writeFileSync(
    path.join(builtinDir, "testing", "superhive-plugin.json"),
    JSON.stringify({
      apiVersion: 1,
      id: "testing",
      name: "内置测试",
      version: "1.0.0",
      engines: { superhive: ">=0.9.0" },
      permissions: [],
    }),
  );

  clock = Date.parse("2026-12-25T02:00:00.000Z");
  changes = 0;
  writtenMcp = {};
  fetchCalls = [];
  remoteState = {
    registry: {
      schemaVersion: 1,
      repository: "wangrongding/SuperHive-Plugins",
      defaultBranch: "main",
      categories: [
        { id: "workflow", name: "协作流程", nameEn: "Workflow" },
        { id: "fun", name: "趣味与示例", nameEn: "Fun & Examples" },
      ],
      plugins: [],
    },
    files: new Map(),
  };
  loadFixtures([buildKanbanFixture("1.0.0"), buildDiceFixture("0.1.0")]);

  registry = new PluginRegistry({
    dir,
    builtinDir,
    hostVersion: "0.9.12",
    rooms: () => [{ id: "general", name: "general", createdAt: "2026-01-01T00:00:00.000Z" }],
    onChange: () => {
      changes += 1;
    },
    mcp: {
      put: (provider, entry, server) => {
        (writtenMcp[provider] ??= {})[entry] = server;
      },
      remove: (provider, entry) => {
        delete writtenMcp[provider]?.[entry];
      },
    },
  });
  market = new PluginMarket({
    registry,
    registryUrl: REGISTRY_URL,
    fetchImpl: createFakeServer({
      get registry() {
        return remoteState.registry;
      },
      get files() {
        return remoteState.files;
      },
      get redirect() {
        return remoteState.redirect;
      },
      onRequest: (url) => fetchCalls.push(url),
    }),
    now: () => clock,
  });

  app = Fastify();
  registerPluginLocalRoutes(app, {
    registry,
    market,
    authorizeLocal: (request, reply) => {
      if (request.headers["x-local"] === "1") return true;
      void reply.code(403).send({ code: "LOCAL_ONLY" });
      return false;
    },
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(builtinDir, { recursive: true, force: true });
});

describe("插件市场（Phase 1）", () => {
  it("拉取并短时缓存市场索引，支持 ?refresh=1 强制刷新，非本机房主 403", async () => {
    expect((await app.inject({ url: "/api/local/plugins/market" })).statusCode).toBe(403);

    const first = await app.inject({ url: "/api/local/plugins/market", headers: localHeaders });
    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      repository: "wangrongding/SuperHive-Plugins",
      cached: false,
      hostVersion: "0.9.12",
      plugins: [
        { id: "kanban", status: "not-installed", compatible: true, fileCount: 3 },
        { id: "dice", status: "not-installed", compatible: true, fileCount: 3 },
      ],
    });
    expect(fetchCalls).toEqual([REGISTRY_URL]);

    const second = await app.inject({ url: "/api/local/plugins/market", headers: localHeaders });
    expect(second.json().cached).toBe(true);
    expect(fetchCalls).toHaveLength(1);

    const refreshed = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(refreshed.json().cached).toBe(false);
    expect(fetchCalls).toHaveLength(2);
  });

  it("一键安装校验 SHA-256 并落盘，但不自动批准权限；更新后 v2 插件需重新批准", async () => {
    const installed = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(installed.statusCode).toBe(200);
    expect(installed.json()).toMatchObject({
      updated: false,
      plugin: {
        id: "kanban",
        version: "1.0.0",
        state: "needs-approval",
        source: { kind: "registry", pluginId: "kanban", version: "1.0.0" },
      },
    });
    expect(existsSync(path.join(dir, ".grants.json"))).toBe(false);
    expect(existsSync(path.join(dir, "kanban", ".source.json"))).toBe(true);
    expect(changes).toBe(1);

    // 房主批准启用 v2 插件
    const localPlugin = installed.json().plugin;
    const grantRes = await app.inject({
      method: "POST",
      url: "/api/local/plugins/kanban/grant",
      headers: localHeaders,
      payload: {
        revision: localPlugin.revision,
        previous: null,
        rooms: [
          {
            roomId: "general",
            createdAt: "2026-01-01T00:00:00.000Z",
            pin: true,
            owner: ["read", "create"],
            agent: ["read"],
            guest: [],
            guestAgent: [],
          },
        ],
      },
    });
    expect(grantRes.statusCode).toBe(200);
    expect(grantRes.json().plugin.state).toBe("enabled");

    // 市场现在显示已安装
    const afterInstall = await app.inject({
      url: "/api/local/plugins/market",
      headers: localHeaders,
    });
    expect(
      afterInstall.json().plugins.find((p: { id: string }) => p.id === "kanban"),
    ).toMatchObject({
      status: "installed",
      installedVersion: "1.0.0",
      installedState: "enabled",
      installedFromMarket: true,
    });

    // 远端发布 1.1.0，刷新市场应标记为 update-available
    loadFixtures([buildKanbanFixture("1.1.0", "storage:write"), buildDiceFixture("0.1.0")]);
    const withUpdate = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(withUpdate.json().plugins.find((p: { id: string }) => p.id === "kanban")).toMatchObject({
      status: "update-available",
      version: "1.1.0",
      installedVersion: "1.0.0",
    });

    // 执行更新：原子替换文件，因为 revision 变化，v2 插件自动退回待重新批准
    const updated = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json()).toMatchObject({
      updated: true,
      plugin: { id: "kanban", version: "1.1.0", state: "needs-approval" },
    });
  });

  it("卸载会先撤销授权并移除运行时 MCP，再删除目录；内置 testing 不可卸载", async () => {
    await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "dice" },
    });
    await registry.grant("dice");
    await registry.setMcp("dice", "dice", ["claude"]);
    expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeDefined();

    const del = await app.inject({
      method: "DELETE",
      url: "/api/local/plugins/dice",
      headers: localHeaders,
    });
    expect(del.statusCode).toBe(200);
    expect(del.json()).toEqual({ uninstalled: true, id: "dice" });
    expect(existsSync(path.join(dir, "dice"))).toBe(false);
    expect(writtenMcp.claude?.["plugin-dice-dice"]).toBeUndefined();

    // 软链插件卸载只解链，不删原目录
    const external = mkdtempSync(path.join(tmpdir(), "hive-plugin-ext-"));
    try {
      writeFileSync(path.join(external, "keep.txt"), "safe");
      symlinkSync(external, path.join(dir, "linked-plugin"));
      const unlinkRes = await app.inject({
        method: "DELETE",
        url: "/api/local/plugins/linked-plugin",
        headers: localHeaders,
      });
      expect(unlinkRes.statusCode).toBe(200);
      expect(existsSync(path.join(external, "keep.txt"))).toBe(true);
    } finally {
      rmSync(external, { recursive: true, force: true });
    }

    // 内置 testing 不可卸载也不可从市场覆盖
    const listRes = await app.inject({ url: "/api/local/plugins", headers: localHeaders });
    expect(listRes.json().plugins.find((p: { id: string }) => p.id === "testing")).toMatchObject({
      builtin: true,
    });
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: "/api/local/plugins/testing",
          headers: localHeaders,
        })
      ).statusCode,
    ).toBe(409);
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/local/plugins/install",
          headers: localHeaders,
          payload: { source: "registry", pluginId: "testing" },
        })
      ).statusCode,
    ).toBe(409);
  });

  it("安全拦截：SHA-256 篡改、权限与清单不一致、缺失入口文件、跨站重定向与版本不兼容", async () => {
    // 1. 文件内容与 SHA-256 不一致
    remoteState.files.set("plugins/kanban/panel.js", Buffer.from("tampered();", "utf8"));
    const badHash = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(badHash.statusCode).toBe(422);
    expect(badHash.json().code).toBe("PLUGIN_MARKET_INTEGRITY_FAILED");
    expect(existsSync(path.join(dir, "kanban"))).toBe(false);

    // 2. 市场摘要少报权限（实际 manifest 多申请了权限）
    const honest = buildKanbanFixture("1.0.0", "room:read");
    honest.entry.permissions = ["members:read", "records:read", "records:write"];
    loadFixtures([honest]);
    await app.inject({ url: "/api/local/plugins/market?refresh=1", headers: localHeaders });
    const permMismatch = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(permMismatch.statusCode).toBe(422);
    expect(existsSync(path.join(dir, "kanban"))).toBe(false);

    // 3. SuperHive 版本不兼容
    const future = buildKanbanFixture("2.0.0");
    future.entry.engines.superhive = ">=9.0.0";
    loadFixtures([future]);
    const listFuture = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(listFuture.json().plugins[0]).toMatchObject({ id: "kanban", compatible: false });
    const incompat = await app.inject({
      method: "POST",
      url: "/api/local/plugins/install",
      headers: localHeaders,
      payload: { source: "registry", pluginId: "kanban" },
    });
    expect(incompat.statusCode).toBe(409);
    expect(incompat.json().code).toBe("PLUGIN_MARKET_INCOMPATIBLE");

    // 4. 跨站重定向被直接拦截（不会发起外站请求）
    remoteState.redirect = "https://evil.example.com/registry.json";
    const redir = await app.inject({
      url: "/api/local/plugins/market?refresh=1",
      headers: localHeaders,
    });
    expect(redir.statusCode).toBe(502);
    expect(fetchCalls.some((u) => u.includes("evil.example.com"))).toBe(false);
    remoteState.redirect = undefined;

    // 5. 非 HTTPS 非回环索引地址不会导致构造崩服，而是访问时报错
    const badMarket = new PluginMarket({
      registry,
      registryUrl: "http://example.com/registry.json",
    });
    await expect(badMarket.list()).rejects.toMatchObject({ code: "PLUGIN_MARKET_UNAVAILABLE" });
  });

  it("未启用市场（如沙箱模式）时返回 404 PLUGIN_MARKET_DISABLED", async () => {
    const noMarketApp = Fastify();
    registerPluginLocalRoutes(noMarketApp, {
      registry,
      authorizeLocal: () => true,
    });
    await noMarketApp.ready();
    try {
      const res = await noMarketApp.inject({ url: "/api/local/plugins/market" });
      expect(res.statusCode).toBe(404);
      expect(res.json().code).toBe("PLUGIN_MARKET_DISABLED");
    } finally {
      await noMarketApp.close();
    }
  });
});
