// SCR-02 오른쪽 패널 (FR-UI-01): 위쪽은 탭(정보·링크·기록·플러그인), 아래쪽은 접을 수 있는 AI 도우미.
// 숨은 탭도 지우지 않고 감추기만 한다: 개수를 보여 주고, 플러그인 칸에 적던 값과 스크롤이 남는다.
import type { KeyboardEvent, ReactNode } from "react";
import { usePlugins } from "../plugins";
import { useApp } from "../store";
import { useRightPanel, type PanelTab } from "../lib/rightPanel";
import { AiPanel } from "./AiPanel";
import { Backlinks, useBacklinks } from "./Backlinks";
import { AreaBoundary } from "./ErrorBoundary";
import { HistoryPanel, useVersions } from "./HistoryPanel";
import { OutlinePanel } from "./OutlinePanel";
import { PanelResizer } from "./PanelResizer";
import { PluginPanels } from "./PluginPanels";
import { PropertiesPanel } from "./PropertiesPanel";

import { tx } from "../i18n";
export function RightPanel() {
  const openPath = useApp((s) => s.openPath);
  const links = useBacklinks(openPath);
  const versions = useVersions(openPath);
  const hasPlugins = usePlugins((s) => Object.keys(s.panels).length > 0);
  const picked = useRightPanel((s) => s.tab);
  const setTab = useRightPanel((s) => s.setTab);
  const aiFolded = useRightPanel((s) => s.folded.includes("ai"));
  // The tab of a plugin turned off (or not started yet) is not there: the choice itself is kept.
  const tab = picked === "plugins" && !hasPlugins ? "info" : picked;

  const tabs: { id: PanelTab; name: string; hint: string; count?: number }[] = [
    { id: "info", name: tx("정보"), hint: tx("속성과 목차") },
    { id: "links", name: tx("링크"), hint: tx("백링크"), count: links.length },
    { id: "history", name: tx("기록"), hint: tx("히스토리"), count: versions.length },
  ];
  if (hasPlugins) tabs.push({ id: "plugins", name: tx("플러그인"), hint: tx("플러그인") });

  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === "ArrowRight" ? 1 : e.key === "ArrowLeft" ? -1 : 0;
    if (!step || e.altKey || e.ctrlKey || e.shiftKey) return;
    e.preventDefault();
    const i = (tabs.findIndex((t) => t.id === tab) + step + tabs.length) % tabs.length;
    setTab(tabs[i].id);
    (e.currentTarget.children[i] as HTMLElement).focus();
  };

  const page = (id: PanelTab, children: ReactNode) => (
    <div className="info-scroll" id={`right-${id}`} role="tabpanel" aria-labelledby={`right-tab-${id}`} hidden={tab !== id}>
      <AreaBoundary resetKey={id === "plugins" ? undefined : openPath}>{children}</AreaBoundary>
    </div>
  );
  const none = <p className="muted small pad">{tx("노트를 열면 여기에 보입니다.")}</p>;

  return (
    <aside className="rightpanel">
      <PanelResizer side="right" />
      <div className="side-tabs" role="tablist" aria-label={tx("오른쪽 패널")} onKeyDown={onKeyDown}>
        {tabs.map((t) => (
          <button
            key={t.id}
            id={`right-tab-${t.id}`}
            role="tab"
            aria-selected={tab === t.id}
            aria-controls={`right-${t.id}`}
            tabIndex={tab === t.id ? 0 : -1}
            className={tab === t.id ? "on" : ""}
            title={t.count ? `${t.hint} ${t.count}` : t.hint}
            onClick={() => setTab(t.id)}
          >
            {t.name}
            {!!t.count && <span className="count">{t.count > 99 ? "99+" : t.count}</span>}
          </button>
        ))}
      </div>
      {page(
        "info",
        openPath?.toLowerCase().endsWith(".md") ? (
          <>
            <PropertiesPanel />
            <OutlinePanel />
          </>
        ) : (
          none
        ),
      )}
      {page("links", openPath ? <Backlinks links={links} /> : none)}
      {page("history", openPath ? <HistoryPanel versions={versions} /> : none)}
      {page("plugins", <PluginPanels />)}
      {/* The AI assistant is always below, in every tab (SCR-18). */}
      <div className={`ai-dock${aiFolded ? " folded" : ""}`}>
        <AreaBoundary>
          <AiPanel />
        </AreaBoundary>
      </div>
    </aside>
  );
}
