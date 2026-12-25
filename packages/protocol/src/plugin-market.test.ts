import { describe, expect, it } from "vitest";
import { compareSemver } from "./plugin-manifest.js";
import {
  isAllowedPluginFileExt,
  isSafePluginRelativePath,
  parseGitHubPluginSpec,
  pluginInstallRequestSchema,
  pluginRegistrySchema,
} from "./plugin-market.js";

const validRegistry = {
  schemaVersion: 1,
  repository: "wangrongding/SuperHive-Plugins",
  defaultBranch: "main",
  categories: [{ id: "workflow", name: "协作流程", nameEn: "Workflow" }],
  plugins: [
    {
      id: "kanban",
      apiVersion: 2,
      name: "任务看板",
      nameEn: "Task Board",
      version: "1.0.0",
      description: "共享任务看板",
      descriptionEn: "Shared task board",
      author: "SuperHive",
      homepage: "https://github.com/wangrongding/SuperHive-Plugins/tree/main/plugins/kanban",
      engines: { superhive: ">=0.9.10" },
      permissions: ["members:read", "records:read", "records:write"],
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
      totalBytes: 1200,
      files: [
        {
          path: "superhive-plugin.json",
          bytes: 1200,
          sha256: "a".repeat(64),
        },
      ],
    },
  ],
};

describe("plugin-market protocol", () => {
  it("parses valid registry documents and preserves forward-compatibility", () => {
    const parsed = pluginRegistrySchema.parse({
      ...validRegistry,
      futureField: "ignored",
    });
    expect(parsed.plugins).toHaveLength(1);
    expect(parsed.plugins[0]!.id).toBe("kanban");
  });

  it("rejects duplicate plugin ids, path traversal, hidden files, and unsafe extensions", () => {
    expect(
      pluginRegistrySchema.safeParse({
        ...validRegistry,
        plugins: [validRegistry.plugins[0], validRegistry.plugins[0]],
      }).success,
    ).toBe(false);

    expect(isSafePluginRelativePath("panel.js")).toBe(true);
    expect(isSafePluginRelativePath("assets/icon.svg")).toBe(true);
    expect(isSafePluginRelativePath("../secret.js")).toBe(false);
    expect(isSafePluginRelativePath("/abs.js")).toBe(false);
    expect(isSafePluginRelativePath("a\\b.js")).toBe(false);
    expect(isSafePluginRelativePath(".source.json")).toBe(false);
    expect(isSafePluginRelativePath("dir/.env")).toBe(false);
    expect(isSafePluginRelativePath("panel.js\x00")).toBe(false);

    expect(isAllowedPluginFileExt("panel.html")).toBe(true);
    expect(isAllowedPluginFileExt("mcp.mjs")).toBe(true);
    expect(isAllowedPluginFileExt("README.md")).toBe(true);
    expect(isAllowedPluginFileExt("run.sh")).toBe(false);
    expect(isAllowedPluginFileExt("evil.exe")).toBe(false);
    expect(isAllowedPluginFileExt("noext")).toBe(false);
  });

  it("rejects non-http(s) homepage URLs and validates install requests", () => {
    expect(
      pluginRegistrySchema.safeParse({
        ...validRegistry,
        plugins: [{ ...validRegistry.plugins[0], homepage: "javascript:alert(1)" }],
      }).success,
    ).toBe(false);

    expect(
      pluginInstallRequestSchema.safeParse({ source: "registry", pluginId: "kanban" }).success,
    ).toBe(true);
    expect(
      pluginInstallRequestSchema.safeParse({ source: "registry", pluginId: "../evil" }).success,
    ).toBe(false);
    expect(
      pluginInstallRequestSchema.safeParse({
        source: "github",
        spec: "wangrongding/SuperHive-Plugins/plugins/kanban",
      }).success,
    ).toBe(true);
    expect(
      pluginInstallRequestSchema.safeParse({ source: "folder", dir: "/tmp/my-plugin" }).success,
    ).toBe(true);
  });

  it("parses GitHub shorthand and full URLs while rejecting unsafe specs", () => {
    expect(parseGitHubPluginSpec("alice/my-plugin")).toEqual({ repository: "alice/my-plugin" });
    expect(parseGitHubPluginSpec("alice/my-plugin@v1.2.0")).toEqual({
      repository: "alice/my-plugin",
      ref: "v1.2.0",
    });
    expect(parseGitHubPluginSpec("wangrongding/SuperHive-Plugins/plugins/kanban@main")).toEqual({
      repository: "wangrongding/SuperHive-Plugins",
      ref: "main",
      subdir: "plugins/kanban",
    });
    expect(
      parseGitHubPluginSpec(
        "https://github.com/wangrongding/SuperHive-Plugins/tree/main/plugins/bookmarks",
      ),
    ).toEqual({
      repository: "wangrongding/SuperHive-Plugins",
      ref: "main",
      subdir: "plugins/bookmarks",
    });
    expect(
      parseGitHubPluginSpec(
        "https://github.com/wangrongding/SuperHive-Plugins/blob/main/plugins/kanban/superhive-plugin.json",
      ),
    ).toEqual({
      repository: "wangrongding/SuperHive-Plugins",
      ref: "main",
      subdir: "plugins/kanban",
    });
    expect(parseGitHubPluginSpec("http://github.com/a/b")).toBeUndefined();
    expect(parseGitHubPluginSpec("https://evil.com/a/b")).toBeUndefined();
    expect(parseGitHubPluginSpec("alice/repo/../escape")).toBeUndefined();
    expect(parseGitHubPluginSpec("alice/repo/.hidden")).toBeUndefined();
    expect(parseGitHubPluginSpec("alice/repo@--bad")).toBeUndefined();
    expect(parseGitHubPluginSpec("https://github.com/owner/repo/tree/100%")).toBeUndefined();
    expect(
      parseGitHubPluginSpec("https://github.com/owner/repo/tree/main/%E0%A4%A"),
    ).toBeUndefined();
  });

  it("compares semver versions including prereleases", () => {
    expect(compareSemver("1.0.0", "1.0.0")).toBe(0);
    expect(compareSemver("1.0.1", "1.0.0")).toBe(1);
    expect(compareSemver("1.0.0", "1.1.0")).toBe(-1);
    expect(compareSemver("1.0.0", "1.0.0-rc.1")).toBe(1);
    expect(compareSemver("1.0.0-beta.2", "1.0.0-beta.10")).toBe(-1);
    expect(compareSemver("invalid", "1.0.0")).toBeUndefined();
  });
});
