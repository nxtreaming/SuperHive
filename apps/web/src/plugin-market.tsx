import { useMemo, useState, type CSSProperties } from "react";
import type {
  PluginMarketCategory,
  PluginMarketItem,
  PluginMarketResponse,
  PluginPermission,
} from "@superhive/protocol";
import { Button } from "./button";
import { getLocale, t } from "./i18n";
import { Input } from "./input";
import { Pressable } from "./pressable";

const HUES = [212, 262, 330, 8, 28, 45, 145, 172, 190, 290];

function iconHue(id: string): number {
  let value = 0;
  for (const char of id) value = (value * 31 + char.charCodeAt(0)) >>> 0;
  return HUES[value % HUES.length]!;
}

function formatBytes(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
  if (bytes >= 1024) return `${Math.max(1, Math.round(bytes / 1024))} KB`;
  return `${bytes} B`;
}

export function marketItemName(item: Pick<PluginMarketItem, "id" | "name" | "nameEn">): string {
  return (getLocale() === "en" ? item.nameEn : undefined) ?? item.name ?? item.id;
}

function marketItemDesc(item: Pick<PluginMarketItem, "description" | "descriptionEn">): string {
  return (getLocale() === "en" ? item.descriptionEn : undefined) ?? item.description;
}

function categoryLabel(category: PluginMarketCategory): string {
  return (getLocale() === "en" ? category.nameEn : undefined) ?? category.name;
}

function safeExternalUrl(url: string | undefined): string | undefined {
  if (!url) return undefined;
  try {
    const parsed = new URL(url);
    return parsed.protocol === "https:" || parsed.protocol === "http:"
      ? parsed.toString()
      : undefined;
  } catch {
    return undefined;
  }
}

export function PluginMarketBrowser({
  market,
  loading,
  error,
  actingId,
  permissionLabels,
  onRetry,
  onInstall,
  onManage,
}: {
  market: PluginMarketResponse | undefined;
  loading: boolean;
  error: string | undefined;
  actingId: string | undefined;
  permissionLabels: Record<PluginPermission, { label: string; detail: string }>;
  onRetry: () => void;
  onInstall: (item: PluginMarketItem) => void;
  onManage: (pluginId: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("all");

  const categoryMap = useMemo(() => {
    const map = new Map<string, string>();
    for (const item of market?.categories ?? []) map.set(item.id, categoryLabel(item));
    return map;
  }, [market?.categories]);

  const filtered = useMemo(() => {
    const list = market?.plugins ?? [];
    const needle = query.trim().toLowerCase();
    return list.filter((item) => {
      if (category !== "all" && item.category !== category) return false;
      if (!needle) return true;
      const haystack = [
        item.id,
        item.name,
        item.nameEn ?? "",
        item.description,
        item.descriptionEn ?? "",
        item.author ?? "",
        ...item.tags,
      ]
        .join(" ")
        .toLowerCase();
      return haystack.includes(needle);
    });
  }, [market?.plugins, category, query]);

  if (loading && !market) {
    return <p className="settings-note plugin-market-empty">{t("正在加载插件市场…")}</p>;
  }

  if (error && !market) {
    return (
      <div className="plugin-market-error">
        <p className="settings-note error" role="alert">
          {error}
        </p>
        <Button size="sm" variant="secondary" onClick={onRetry}>
          {t("重试")}
        </Button>
      </div>
    );
  }

  if (!market) return null;

  return (
    <div className="plugin-market">
      <div className="plugin-market-bar">
        <Input
          type="search"
          size="sm"
          className="plugin-market-search"
          aria-label={t("搜索插件")}
          placeholder={t("搜索插件名称、功能或标签")}
          value={query}
          onChange={(event) => setQuery(event.target.value)}
          onClear={() => setQuery("")}
        />
        {market.categories.length > 0 && (
          <div className="plugin-market-categories" role="group" aria-label={t("插件分类")}>
            <Pressable aria-pressed={category === "all"} onClick={() => setCategory("all")}>
              {t("全部")}
            </Pressable>
            {market.categories.map((cat) => (
              <Pressable
                key={cat.id}
                aria-pressed={category === cat.id}
                onClick={() => setCategory(cat.id)}
              >
                {categoryLabel(cat)}
              </Pressable>
            ))}
          </div>
        )}
      </div>

      {error && (
        <p className="settings-note error" role="alert">
          {error}
        </p>
      )}

      {filtered.length === 0 ? (
        <p className="settings-note plugin-market-empty">
          {t("没有找到匹配的插件，换个关键词或分类试试。")}
        </p>
      ) : (
        <ul className="plugin-market-grid" aria-label={t("可安装的插件")}>
          {filtered.map((item) => {
            const title = marketItemName(item);
            const desc = marketItemDesc(item);
            const homepage = safeExternalUrl(item.homepage);
            const busy = actingId === item.id;
            const disabled = Boolean(actingId) || !item.compatible;
            const catName = categoryMap.get(item.category);
            return (
              <li key={item.id} className="plugin-market-card">
                <div className="plugin-market-card-head">
                  <span
                    className="plugin-market-icon"
                    style={{ "--plugin-hue": iconHue(item.id) } as CSSProperties}
                    aria-hidden="true"
                  >
                    {(
                      title.replace(/[^A-Za-z0-9\u4e00-\u9fff]/g, "")[0] ??
                      title[0] ??
                      "?"
                    ).toUpperCase()}
                  </span>
                  <div className="plugin-market-card-title">
                    <div className="plugin-market-card-name">
                      <h4>{title}</h4>
                      <small>v{item.version}</small>
                      {item.official && <span className="plugin-badge official">{t("官方")}</span>}
                      {item.featured && <span className="plugin-badge featured">{t("精选")}</span>}
                    </div>
                    <small className="plugin-market-card-meta">
                      {[item.author, catName].filter(Boolean).join(" · ")}
                    </small>
                  </div>
                </div>

                {desc && <p className="plugin-market-card-desc">{desc}</p>}

                <div className="plugin-market-chips" aria-label={t("提供能力")}>
                  {item.contributes.panels.map((panel) => (
                    <span key={`panel-${panel.id}`} className="plugin-chip">
                      {t("面板「{0}」", {
                        0: getLocale() === "en" ? (panel.titleEn ?? panel.title) : panel.title,
                      })}
                    </span>
                  ))}
                  {item.contributes.commands.map((cmd) => (
                    <span key={`cmd-${cmd.name}`} className="plugin-chip mono">
                      /{cmd.name}
                    </span>
                  ))}
                  {item.contributes.resources.length > 0 && (
                    <span className="plugin-chip">{t("共享记录")}</span>
                  )}
                  {item.contributes.mcpServers.map((mcp) => (
                    <span key={`mcp-${mcp.name}`} className="plugin-chip mcp">
                      MCP: {mcp.name}
                    </span>
                  ))}
                </div>

                <div className="plugin-market-perms">
                  <span className="plugin-market-perms-label">{t("申请权限")}</span>
                  {item.permissions.length === 0 ? (
                    <span className="plugin-market-perms-none">{t("不申请任何权限")}</span>
                  ) : (
                    <div className="plugin-market-perm-list">
                      {item.permissions.map((perm) => (
                        <span key={perm} className="plugin-perm-pill">
                          {permissionLabels[perm].label}
                        </span>
                      ))}
                    </div>
                  )}
                </div>

                {!item.compatible && (
                  <p className="settings-note warning plugin-market-compat">
                    {t("要求 SuperHive {0}（当前 {1}）", {
                      0: item.engines.superhive,
                      1: market.hostVersion,
                    })}
                  </p>
                )}

                <div className="plugin-market-card-foot">
                  <span className="plugin-market-size">
                    {formatBytes(item.totalBytes)}
                    {homepage && (
                      <>
                        {" · "}
                        <a href={homepage} target="_blank" rel="noopener noreferrer">
                          {t("查看源码")}
                        </a>
                      </>
                    )}
                  </span>
                  <div className="plugin-market-card-actions">
                    {item.status === "installed" ? (
                      <>
                        <span className="plugin-state enabled">{t("已安装")}</span>
                        <Button size="sm" variant="ghost" onClick={() => onManage(item.id)}>
                          {t("去管理")}
                        </Button>
                      </>
                    ) : item.status === "update-available" ? (
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy}
                        disabled={disabled}
                        onClick={() => onInstall(item)}
                      >
                        {t("更新到 v{0}", { 0: item.version })}
                      </Button>
                    ) : (
                      <Button
                        size="sm"
                        variant="primary"
                        loading={busy}
                        disabled={disabled}
                        onClick={() => onInstall(item)}
                      >
                        {t("安装")}
                      </Button>
                    )}
                  </div>
                </div>
              </li>
            );
          })}
        </ul>
      )}

      <p className="settings-note plugin-market-foot">
        {t(
          "安装只会校验文件并保存到本机插件目录，不会自动启用；启用前需在「已安装」页签批准权限。索引源：{0}",
          {
            0: market.repository,
          },
        )}
      </p>
    </div>
  );
}
