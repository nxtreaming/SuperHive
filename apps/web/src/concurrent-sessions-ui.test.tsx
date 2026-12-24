// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { Participant } from "@superhive/protocol";
import { SidePanel, type AgentTaskSummary } from "./side-panel";
import type { LocalAgentsState } from "./local-agents";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

const agent = (name: string): Participant =>
  ({
    id: `p-${name}`,
    roomId: "general",
    username: name,
    type: "agent",
    provider: "codex",
    status: "busy",
    joinedAt: "2026-12-24T00:00:00.000Z",
    lastSeenAt: "2026-12-24T00:00:00.000Z",
  }) as Participant;

function renderSidePanel(summaries: Record<string, AgentTaskSummary | undefined>) {
  const openAgentTask = vi.fn();
  const participants = Object.keys(summaries).map(agent);
  render(
    <SidePanel
      roomWorkspace={undefined}
      roomWorkspaceKnown={false}
      accessNow={Date.now()}
      agentDialogOpen={false}
      agentSettingsButton={() => null}
      agentTaskSummary={(name) => summaries[name]}
      appendMention={vi.fn()}
      authToken="tok"
      base="http://127.0.0.1:8787"
      changeWhiteboardArchive={vi.fn(async () => undefined)}
      closeDockedPreview={vi.fn()}
      closeMobilePanel={vi.fn()}
      currentRoomId="general"
      dockedNewerNotice={undefined}
      dockedPreview={undefined}
      guest={undefined}
      isLeadAgent={() => false}
      isOwner
      loadWhiteboardHistory={vi.fn(async () => undefined)}
      local={
        {
          canManage: false,
          agents: [],
          enabled: false,
          agentsLoaded: false,
        } as unknown as LocalAgentsState
      }
      localAgentNames={new Set()}
      isRemovedMember={() => false}
      memberRecoveryActions={() => null}
      locateProgress={vi.fn()}
      membersCloseRef={{ current: null }}
      mobilePanel={undefined}
      offline={[]}
      online={participants}
      openAgentDialog={vi.fn()}
      openAgentTask={openAgentTask}
      latestAgentMessageSeq={() => undefined}
      openAgentLatestMessage={vi.fn()}
      openMemberMenu={vi.fn()}
      panelWidths={{ rooms: 260, members: 280, preview: 360 }}
      previewDocked={false}
      progressGroups={{ attention: [], blocked: [], doing: [], results: [] }}
      progressPage="summary"
      setProgressPage={vi.fn()}
      removeWhiteboardEntry={vi.fn()}
      resizePanel={vi.fn()}
      collapsePanel={vi.fn()}
      setDockedPreview={vi.fn()}
      openGuestAgentDialog={vi.fn()}
      setInviteDialogOpen={vi.fn()}
      setSidePanelTab={vi.fn()}
      sidePanelTab="members"
      viewerId="rd"
      whiteboard={new Map()}
      whiteboardEpochRef={{ current: 0 }}
    />,
  );
  return { openAgentTask };
}

describe("SidePanel 跨子会话并行状态展示", () => {
  it("区分本会话执行中、跨会话标题与多会话并行，展开详情与点击跳转正常", () => {
    const now = new Date().toISOString();
    const { openAgentTask } = renderSidePanel({
      "agent-same": {
        count: 1,
        seq: 10,
        status: "执行中",
        preview: "本会话任务",
        runningSince: now,
      },
      "agent-other": {
        count: 1,
        seq: 12,
        status: "执行中",
        sessionTitle: "代码评审",
        preview: "评审 diff",
        runningSince: now,
      },
      "agent-multi": {
        count: 2,
        seq: 15,
        status: "执行中",
        concurrentCount: 2,
        sessionTitles: ["主对话", "性能排查"],
        preview: "排查热点",
        runningSince: now,
      },
    });

    // 折叠默认态：本会话保持「执行中」，跨会话标目标会话名，双会话标「2 会话并行」
    expect(screen.getByText("执行中")).toBeTruthy();
    expect(screen.getByText("代码评审")).toBeTruthy();
    expect(screen.getByText("2 会话并行")).toBeTruthy();

    // 展开详情：每行展示任务状态与预览
    fireEvent.click(screen.getByRole("button", { name: "显示详情" }));
    expect(screen.getByText("执行中 · 代码评审")).toBeTruthy();
    expect(screen.getByText("2 会话并行")).toBeTruthy();
    expect(screen.getByText("排查热点")).toBeTruthy();

    // 点击成员行触发跳转回调
    fireEvent.click(screen.getByText("agent-multi"));
    expect(openAgentTask).toHaveBeenCalledWith("agent-multi");
  });

  it("展开详情态长子会话标题与任务预览分列渲染，便于长标题截断而不挤没预览", () => {
    const now = new Date().toISOString();
    renderSidePanel({
      "agent-long": {
        count: 1,
        seq: 20,
        status: "执行中",
        sessionTitle: "前端并发子会话交互与移动端抽屉适配验证",
        preview: "验证窄屏与长标题排版",
        runningSince: now,
      },
    });
    fireEvent.click(screen.getByRole("button", { name: "显示详情" }));
    const work = document.querySelector(".member-work");
    expect(work).toBeTruthy();
    const spans = work!.querySelectorAll("span");
    expect(spans).toHaveLength(2);
    expect(spans[0]!.textContent).toBe("执行中 · 前端并发子会话交互与移动端抽屉适配验证");
    expect(spans[1]!.textContent).toBe("验证窄屏与长标题排版");
  });
});
