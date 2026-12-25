import { createHash, randomUUID } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import {
  compareSemver,
  DEFAULT_PLUGIN_REGISTRY_URL,
  isAllowedPluginFileExt,
  isSafePluginRelativePath,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_MARKET_MAX_FILE_BYTES,
  PLUGIN_MARKET_MAX_FILES,
  PLUGIN_MARKET_MAX_TOTAL_BYTES,
  PLUGIN_RESERVED_IDS,
  PLUGIN_SOURCE_FILE,
  pluginIdSchema,
  pluginManifestSchema,
  pluginRegistrySchema,
  satisfiesEngine,
  type PluginInstallResponse,
  type PluginInstallSource,
  type PluginMarketItem,
  type PluginMarketResponse,
  type PluginMarketStatus,
  type PluginRegistryDocument,
  type PluginRegistryEntry,
} from "@superhive/protocol";
import {
  PluginError,
  resolvePluginMcpCommand,
  type PluginMarketService,
  type PluginRegistry,
} from "./plugins.js";

/**
 * 插件市场服务（Phase 1）：
 * - 拉取并短时缓存官方/自定义 `registry.json`；
 * - 对照本机 `PluginRegistry` 标注每条插件的安装状态（未安装 / 已安装 / 有更新）与版本兼容状态；
 * - 一键安装/更新：同源安全下载（禁跨站重定向、超时与体积上限）、逐文件 SHA-256 & 扩展名白名单校验、
 *   清单静态解析与权限一致性核验、临时目录落盘后原子替换进 `plugins/<id>/`，写入 `.source.json`；
 * - 绝不自动写 `.grants.json` 或 MCP 配置，安装/更新后仍由本机房主审批启用。
 */

export type PluginMarketFetch = (
  url: string,
  init?: {
    signal?: AbortSignal;
    headers?: Record<string, string>;
    redirect?: "follow" | "error" | "manual";
  },
) => Promise<Response>;

const TIMEOUT_MS = 15_000;
const MAX_REGISTRY_BYTES = 2 * 1024 * 1024;
const DEFAULT_CACHE_TTL_MS = 10 * 60 * 1000;
const DOWNLOAD_CONCURRENCY = 4;
const MAX_REDIRECTS = 2;
const RETRYABLE_STATUS = new Set([502, 503, 504]);
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function isLoopbackHost(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return lower === "localhost" || lower === "127.0.0.1" || lower === "::1" || lower === "[::1]";
}

function validateRegistryUrl(raw: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(raw);
  } catch {
    throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场索引地址格式不合法。");
  }
  const allowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLoopbackHost(parsed.hostname));
  if (!allowedProtocol) {
    throw new PluginError(
      "PLUGIN_MARKET_UNAVAILABLE",
      "插件市场索引地址只支持 HTTPS（或本机回环 HTTP）。",
    );
  }
  return parsed;
}

function sha256Hex(data: Buffer): string {
  return createHash("sha256").update(data).digest("hex");
}

async function mapLimit<T, R>(items: T[], limit: number, run: (item: T) => Promise<R>) {
  const results: R[] = new Array(items.length);
  let next = 0;
  await Promise.all(
    Array.from({ length: Math.min(limit, items.length) }, async () => {
      while (next < items.length) {
        const index = next++;
        results[index] = await run(items[index]!);
      }
    }),
  );
  return results;
}

function encodeRelativePath(relative: string): string {
  return relative.split("/").map(encodeURIComponent).join("/");
}

function sameStringSet(a: readonly string[], b: readonly string[]): boolean {
  const left = new Set(a);
  const right = new Set(b);
  if (left.size !== right.size) return false;
  for (const item of left) if (!right.has(item)) return false;
  return true;
}

export class PluginMarket implements PluginMarketService {
  readonly registryUrl: string;
  private readonly registry: PluginRegistry;
  private readonly fetchImpl: PluginMarketFetch;
  private readonly now: () => number;
  private readonly cacheTtlMs: number;
  private cache: { fetchedAt: number; document: PluginRegistryDocument } | undefined;
  private readonly inFlight = new Set<string>();

  constructor(options: {
    registry: PluginRegistry;
    registryUrl?: string;
    fetchImpl?: PluginMarketFetch;
    now?: () => number;
    cacheTtlMs?: number;
  }) {
    this.registry = options.registry;
    this.registryUrl = (options.registryUrl ?? DEFAULT_PLUGIN_REGISTRY_URL).trim();
    this.fetchImpl = options.fetchImpl ?? ((url, init) => fetch(url, init));
    this.now = options.now ?? Date.now;
    this.cacheTtlMs = options.cacheTtlMs ?? DEFAULT_CACHE_TTL_MS;
  }

  private resolvedRegistryUrl(): URL {
    return validateRegistryUrl(this.registryUrl);
  }

  /** 同源安全抓取：手动处理重定向，绝不跳往其它域名或内网地址 */
  private async getBytes(url: string, accept: string, maxBytes: number): Promise<Buffer> {
    const allowedOrigin = this.resolvedRegistryUrl().origin;
    let current = new URL(url);
    if (current.origin !== allowedOrigin) {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "拒绝访问插件市场来源以外的地址。");
    }
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      let response: Response | undefined;
      let lastError: unknown;
      for (let attempt = 0; attempt < 3; attempt += 1) {
        if (attempt > 0) await sleep(200 * attempt);
        try {
          const res = await this.fetchImpl(current.toString(), {
            headers: { Accept: accept, "User-Agent": "superhive-plugin-market" },
            redirect: "manual",
            signal: AbortSignal.timeout(TIMEOUT_MS),
          });
          response = res;
          lastError = undefined;
          if (RETRYABLE_STATUS.has(res.status) && attempt < 2) continue;
          break;
        } catch (error) {
          lastError = error;
          response = undefined;
        }
      }
      if (!response) {
        const cause =
          lastError instanceof Error && typeof (lastError as { cause?: unknown }).cause === "object"
            ? ((lastError as { cause?: { code?: string; message?: string } }).cause?.code ??
              (lastError as { cause?: { message?: string } }).cause?.message)
            : undefined;
        const reason =
          cause ||
          (lastError instanceof Error ? lastError.message || lastError.name : "network error");
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", `无法连接插件市场（${reason}）。`);
      }
      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get("location");
        if (!location || hop === MAX_REDIRECTS) {
          throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场重定向无效或次数过多。");
        }
        const next = new URL(location, current);
        if (next.origin !== allowedOrigin) {
          throw new PluginError(
            "PLUGIN_MARKET_UNAVAILABLE",
            `插件市场尝试跳转到外部站点 ${next.host}，已拦截。`,
          );
        }
        current = next;
        continue;
      }
      if (response.url) {
        const finalUrl = new URL(response.url);
        if (finalUrl.origin !== allowedOrigin) {
          throw new PluginError(
            "PLUGIN_MARKET_UNAVAILABLE",
            `插件市场响应来源异常（${finalUrl.host}），已拦截。`,
          );
        }
      }
      if (response.status === 404) {
        throw new PluginError("PLUGIN_MARKET_NOT_FOUND", "插件市场中找不到对应文件（404）。");
      }
      if (!response.ok) {
        throw new PluginError(
          "PLUGIN_MARKET_UNAVAILABLE",
          `拉取插件市场失败（HTTP ${response.status}）。`,
        );
      }
      const declared = Number(response.headers.get("content-length") ?? 0);
      if (Number.isFinite(declared) && declared > maxBytes) {
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场返回内容超过大小限制。");
      }
      const data = Buffer.from(await response.arrayBuffer());
      if (data.length > maxBytes) {
        throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场返回内容超过大小限制。");
      }
      return data;
    }
    throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场请求失败。");
  }

  private async fetchRegistry(
    refresh = false,
  ): Promise<{ document: PluginRegistryDocument; fetchedAt: number; cached: boolean }> {
    const now = this.now();
    if (!refresh && this.cache && now - this.cache.fetchedAt < this.cacheTtlMs) {
      return { document: this.cache.document, fetchedAt: this.cache.fetchedAt, cached: true };
    }
    const rawBytes = await this.getBytes(this.registryUrl, "application/json", MAX_REGISTRY_BYTES);
    let rawJson: unknown;
    try {
      rawJson = JSON.parse(rawBytes.toString("utf8"));
    } catch {
      throw new PluginError("PLUGIN_MARKET_UNAVAILABLE", "插件市场索引不是合法的 JSON。");
    }
    const parsed = pluginRegistrySchema.safeParse(rawJson);
    if (!parsed.success) {
      const issue = parsed.error.issues[0];
      throw new PluginError(
        "PLUGIN_MARKET_UNAVAILABLE",
        `插件市场索引格式无效：${issue?.path.join(".") || "(根)"} ${issue?.message ?? ""}`.trim(),
      );
    }
    this.cache = { fetchedAt: now, document: parsed.data };
    return { document: parsed.data, fetchedAt: now, cached: false };
  }

  private buildFileUrl(entry: PluginRegistryEntry, relativePath: string): string {
    const base = this.resolvedRegistryUrl();
    const combined = `${encodeRelativePath(entry.path)}/${encodeRelativePath(relativePath)}`;
    const resolved = new URL(combined, base);
    if (resolved.origin !== base.origin) {
      throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件地址超出索引源范围。");
    }
    return resolved.toString();
  }

  async list(options?: { refresh?: boolean }): Promise<PluginMarketResponse> {
    const { document, fetchedAt, cached } = await this.fetchRegistry(options?.refresh === true);
    const installedById = new Map(this.registry.list().map((item) => [item.id, item]));
    const hostVersion = this.registry.hostVersion;

    const plugins: PluginMarketItem[] = document.plugins
      .filter((entry) => !(PLUGIN_RESERVED_IDS as readonly string[]).includes(entry.id))
      .map((entry) => {
        const installed = installedById.get(entry.id);
        const compatible = satisfiesEngine(hostVersion, entry.engines.superhive);
        const manifestFile = entry.files.find((file) => file.path === PLUGIN_MANIFEST_FILE);
        let status: PluginMarketStatus = "not-installed";
        if (installed) {
          const cmp = installed.version
            ? compareSemver(entry.version, installed.version)
            : undefined;
          const sameVersionNewManifest =
            cmp === 0 &&
            installed.source?.kind === "registry" &&
            Boolean(manifestFile && installed.source.manifestSha256 !== manifestFile.sha256);
          if (
            installed.state === "invalid" ||
            (cmp !== undefined && cmp > 0) ||
            sameVersionNewManifest
          ) {
            status = "update-available";
          } else {
            status = "installed";
          }
        }
        const { files, ...rest } = entry;
        return {
          ...rest,
          fileCount: files.length,
          status,
          compatible,
          ...(installed?.version ? { installedVersion: installed.version } : {}),
          ...(installed ? { installedState: installed.state } : {}),
          ...(installed ? { installedFromMarket: installed.source?.kind === "registry" } : {}),
        };
      })
      .sort(
        (a, b) =>
          Number(b.featured) - Number(a.featured) ||
          Number(b.official) - Number(a.official) ||
          a.id.localeCompare(b.id),
      );

    return {
      registryUrl: this.registryUrl,
      repository: document.repository,
      defaultBranch: document.defaultBranch,
      fetchedAt: new Date(fetchedAt).toISOString(),
      cached,
      hostVersion,
      categories: document.categories,
      plugins,
    };
  }

  async install(pluginId: string): Promise<PluginInstallResponse> {
    if (!pluginIdSchema.safeParse(pluginId).success) {
      throw new PluginError("PLUGIN_INVALID", "插件 id 不合法。");
    }
    if (
      (PLUGIN_RESERVED_IDS as readonly string[]).includes(pluginId) ||
      this.registry.isBuiltin(pluginId)
    ) {
      throw new PluginError("PLUGIN_BUILTIN", "内置插件不能从市场覆盖安装。");
    }
    if (this.inFlight.has(pluginId)) {
      throw new PluginError("PLUGIN_MARKET_BUSY", "正在安装该插件，请稍候再试。");
    }
    this.inFlight.add(pluginId);
    try {
      let fetched = await this.fetchRegistry(false);
      let entry = fetched.document.plugins.find((item) => item.id === pluginId);
      if (!entry && fetched.cached) {
        fetched = await this.fetchRegistry(true);
        entry = fetched.document.plugins.find((item) => item.id === pluginId);
      }
      if (!entry) {
        throw new PluginError("PLUGIN_MARKET_NOT_FOUND", `插件市场中找不到插件 ${pluginId}。`);
      }

      const hostVersion = this.registry.hostVersion;
      if (!satisfiesEngine(hostVersion, entry.engines.superhive)) {
        throw new PluginError(
          "PLUGIN_MARKET_INCOMPATIBLE",
          `插件要求 SuperHive ${entry.engines.superhive}，当前版本是 ${hostVersion}。`,
        );
      }

      if (entry.files.length === 0 || entry.files.length > PLUGIN_MARKET_MAX_FILES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件文件数量超出安全限制。");
      }

      const seenLower = new Set<string>();
      let declaredTotal = 0;
      for (const file of entry.files) {
        if (!isSafePluginRelativePath(file.path) || !isAllowedPluginFileExt(file.path)) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `插件包含不允许的文件路径或类型：${file.path}`,
          );
        }
        const key = file.path.toLowerCase();
        if (seenLower.has(key)) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `插件包含大小写冲突的文件名：${file.path}`,
          );
        }
        seenLower.add(key);
        if (file.bytes > PLUGIN_MARKET_MAX_FILE_BYTES) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${file.path} 超过单个文件大小上限。`,
          );
        }
        declaredTotal += file.bytes;
      }
      if (declaredTotal > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件总大小超过安全上限。");
      }
      if (!entry.files.some((file) => file.path === PLUGIN_MANIFEST_FILE)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `插件缺少清单文件 ${PLUGIN_MANIFEST_FILE}。`,
        );
      }

      // 并发下载全部文件并逐一校验字节长度与 SHA-256
      const downloaded = await mapLimit(entry.files, DOWNLOAD_CONCURRENCY, async (file) => {
        const url = this.buildFileUrl(entry, file.path);
        const data = await this.getBytes(url, "*/*", PLUGIN_MARKET_MAX_FILE_BYTES);
        if (data.length !== file.bytes) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${file.path} 大小与索引不一致，已中止安装。`,
          );
        }
        const actualSha = sha256Hex(data);
        if (actualSha !== file.sha256) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `文件 ${file.path} 的 SHA-256 校验未通过，已中止安装。`,
          );
        }
        return { path: file.path, data, sha256: actualSha };
      });

      const actualTotal = downloaded.reduce((sum, item) => sum + item.data.length, 0);
      if (actualTotal > PLUGIN_MARKET_MAX_TOTAL_BYTES) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "下载内容总大小超过安全上限。");
      }

      const fileMap = new Map(downloaded.map((item) => [item.path, item]));
      const manifestFile = fileMap.get(PLUGIN_MANIFEST_FILE);
      if (!manifestFile) {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "缺少插件清单文件。");
      }

      let rawManifest: unknown;
      try {
        rawManifest = JSON.parse(manifestFile.data.toString("utf8"));
      } catch {
        throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", "插件清单不是合法的 JSON。");
      }
      const parsedManifest = pluginManifestSchema.safeParse(rawManifest);
      if (!parsedManifest.success) {
        const issue = parsedManifest.error.issues[0];
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          `插件清单校验失败：${issue?.path.join(".") || "(根)"} ${issue?.message ?? ""}`.trim(),
        );
      }
      const manifest = parsedManifest.data;
      if (manifest.id !== entry.id || manifest.version !== entry.version) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          "下载的插件清单 id 或版本号与市场索引不一致。",
        );
      }
      if (!satisfiesEngine(hostVersion, manifest.engines.superhive)) {
        throw new PluginError(
          "PLUGIN_MARKET_INCOMPATIBLE",
          `插件要求 SuperHive ${manifest.engines.superhive}，当前版本是 ${hostVersion}。`,
        );
      }
      if (!sameStringSet(manifest.permissions, entry.permissions)) {
        throw new PluginError(
          "PLUGIN_MARKET_INTEGRITY_FAILED",
          "插件清单申请的权限与市场索引不一致，已中止安装。",
        );
      }
      for (const panel of manifest.contributes.panels) {
        if (!fileMap.has(panel.entry)) {
          throw new PluginError(
            "PLUGIN_MARKET_INTEGRITY_FAILED",
            `插件缺少面板入口文件 ${panel.entry}。`,
          );
        }
      }

      const root = path.resolve(this.registry.dir);
      mkdirSync(root, { recursive: true });
      const staging = path.join(root, `.install-${pluginId}-${randomUUID()}`);
      const target = path.resolve(root, pluginId);
      if (path.dirname(target) !== root) {
        throw new PluginError("PLUGIN_INVALID", "插件目标路径不合法。");
      }

      // 校验 MCP 命令路径不逃逸，且引用的插件内文件确实存在
      for (const server of manifest.contributes.mcpServers) {
        const resolved = resolvePluginMcpCommand(staging, server);
        const checkLocal = (rawValue: string, resolvedValue: string) => {
          if (!rawValue.startsWith("./") && !rawValue.startsWith("../")) return;
          const rel = path.relative(staging, resolvedValue).split(path.sep).join("/");
          if (!fileMap.has(rel)) {
            throw new PluginError(
              "PLUGIN_MARKET_INTEGRITY_FAILED",
              `MCP 命令引用的本地文件不存在：${rawValue}`,
            );
          }
        };
        checkLocal(server.command, resolved.command);
        server.args.forEach((arg, index) => checkLocal(arg, resolved.args[index]!));
      }

      const installedFrom: PluginInstallSource = {
        kind: "registry",
        registryUrl: this.registryUrl,
        repository: fetched.document.repository,
        branch: fetched.document.defaultBranch,
        pluginId: entry.id,
        path: entry.path,
        version: manifest.version,
        manifestSha256: manifestFile.sha256,
        installedAt: new Date(this.now()).toISOString(),
      };

      let backup: string | undefined;
      let updated = false;
      try {
        mkdirSync(staging, { recursive: true });
        for (const item of downloaded) {
          const dest = path.resolve(staging, item.path);
          if (!dest.startsWith(staging + path.sep)) {
            throw new PluginError("PLUGIN_MARKET_INTEGRITY_FAILED", `文件路径异常：${item.path}`);
          }
          mkdirSync(path.dirname(dest), { recursive: true });
          writeFileSync(dest, item.data);
        }
        writeFileSync(
          path.join(staging, PLUGIN_SOURCE_FILE),
          `${JSON.stringify(installedFrom, null, 2)}\n`,
          { mode: 0o600 },
        );

        if (existsSync(target)) {
          if (lstatSync(target).isSymbolicLink()) {
            throw new PluginError("PLUGIN_INVALID", "已有同名软链插件目录，请手动处理后再安装。");
          }
          updated = true;
          backup = path.join(root, `.backup-${pluginId}-${randomUUID()}`);
          renameSync(target, backup);
        }
        try {
          renameSync(staging, target);
        } catch (error) {
          if (backup && existsSync(backup) && !existsSync(target)) {
            renameSync(backup, target);
          }
          throw error;
        }
        if (backup && existsSync(backup)) {
          rmSync(backup, { recursive: true, force: true });
        }
      } finally {
        if (existsSync(staging)) rmSync(staging, { recursive: true, force: true });
      }

      this.registry.notifyChanged();
      const installedPlugin = this.registry.list().find((item) => item.id === pluginId);
      if (!installedPlugin) {
        throw new PluginError("PLUGIN_INVALID", "插件已写入目录，但重新扫描失败。");
      }
      return { plugin: installedPlugin, installedFrom, updated };
    } finally {
      this.inFlight.delete(pluginId);
    }
  }
}
