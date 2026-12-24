import { describe, expect, it } from "vitest";
import type { Invocation } from "@superhive/protocol";
import { agentTaskAttention, agentTasks, isRunningTask, nextAgentTaskIndex } from "./agent-tasks";

function invocation(
  id: string,
  overrides: Partial<Invocation> & Pick<Invocation, "status">,
): Invocation {
  return {
    id,
    roomId: "general",
    messageId: `00000000-0000-4000-8000-0000000000${id}`,
    agentId: "00000000-0000-4000-8000-000000000001",
    agentName: "helper",
    requesterName: "Alice",
    requesterType: "human",
    attempts: 1,
    createdAt: "2026-11-22T10:00:00.000Z",
    updatedAt: "2026-11-22T10:00:00.000Z",
    ...overrides,
  };
}

describe("agentTasks", () => {
  it("等你回答的排最前，其次执行中、排队中；同状态时按发起先后", () => {
    const tasks = agentTasks(
      [
        invocation("01", { status: "queued", createdAt: "2026-11-22T09:00:00.000Z" }),
        invocation("02", { status: "waiting_human" }),
        invocation("04", { status: "running", createdAt: "2026-11-22T11:00:00.000Z" }),
        invocation("05", { status: "completed" }),
        invocation("06", { status: "running", agentName: "someone-else" }),
        invocation("07", { status: "running", createdAt: "2026-11-22T10:30:00.000Z" }),
      ],
      "HELPER",
      "general",
    );
    expect(tasks.map((task) => task.id)).toEqual(["02", "07", "04", "01"]);
  });

  it("只算这个房间的：别的房间同名 Agent 在办的不算（本机每个房间各起一个 Agent）", () => {
    const all = [
      invocation("01", { status: "running", roomId: "other" }),
      invocation("02", { status: "waiting_human", roomId: "other" }),
      invocation("03", {
        status: "blocked",
        blockReason: "hop_limit",
        roomId: "other",
      }),
    ];
    const owner = { username: "rd", isOwner: true };
    // 只有别的房间在办：这个房间里的它没有事
    expect(agentTasks(all, "helper", "general", owner)).toEqual([]);
    // 这个房间也有一条在排队：只给这一条，别的房间等你回答、在跑的都不往前排
    const here = invocation("04", { status: "queued" });
    expect(agentTasks([...all, here], "helper", "general", owner).map((task) => task.id)).toEqual([
      "04",
    ]);
    // 换到那个房间看，就是那边的
    expect(agentTasks([...all, here], "helper", "other", owner).map((task) => task.id)).toEqual([
      "02",
      "03",
      "01",
    ]);
  });

  it("等你放行、等你决定只算和自己有关的：房主全算，别人发起的不算；排在执行中前面", () => {
    const all = [
      invocation("01", { status: "running" }),
      invocation("02", { status: "blocked", blockReason: "hop_limit" }),
      invocation("03", { status: "timed_out", detailText: { key: "bridge.crashedMidTurn" } }),
      // 失败、服务端判的结果未知不是停着等人：不跳
      invocation("04", { status: "failed" }),
      invocation("05", { status: "timed_out", detailText: { key: "invocation.stale" } }),
    ];
    const owner = agentTasks(all, "helper", "general", { username: "rd", isOwner: true });
    expect(owner.map((task) => task.id)).toEqual(["02", "03", "01"]);
    expect(agentTaskAttention(all[2]!, { username: "rd", isOwner: true })).toBe("decide");
    expect(agentTaskAttention(all[1]!, { username: "rd", isOwner: true })).toBe("approval");
    // 发起人 Alice 自己看：她派的活被防循环预算拦下、中途中断，都是她的事
    const alice = agentTasks(all, "helper", "general", { username: "Alice" });
    expect(alice.map((task) => task.id)).toEqual(["02", "03", "01"]);
    // 访客的请求等房主放行：发起的访客自己点了不跳过去（放行按钮只在房主那边）
    const guestBlock = invocation("06", { status: "blocked", blockReason: "guest_approval" });
    expect(agentTaskAttention(guestBlock, { username: "Alice" })).toBeUndefined();
    expect(agentTaskAttention(guestBlock, { username: "rd", isOwner: true })).toBe("approval");
    // 不是自己发起的：不当成等自己处理，只剩在跑的那条
    const other = agentTasks(all, "helper", "general", { username: "Bob" });
    expect(other.map((task) => task.id)).toEqual(["01"]);
    // 没给是谁在看时只认等人回答
    expect(agentTasks(all, "helper", "general").map((task) => task.id)).toEqual(["01"]);
  });

  it("停止中也算在执行，名字旁的计时照走", () => {
    expect(isRunningTask(invocation("01", { status: "cancelling" }))).toBe(true);
    expect(isRunningTask(invocation("01", { status: "queued" }))).toBe(false);
    expect(
      agentTasks([invocation("01", { status: "cancelling" })], "helper", "general"),
    ).toHaveLength(1);
  });

  it("keeps the later copy when the same invocation appears twice", () => {
    const tasks = agentTasks(
      [invocation("01", { status: "queued" }), invocation("01", { status: "running" })],
      "helper",
      "general",
    );
    expect(tasks).toHaveLength(1);
    expect(tasks[0]!.status).toBe("running");
  });

  it("传入 sessionId 时同优先级优先当前会话，跨会话的高优先级待处理仍排前面", () => {
    const mainRun = invocation("01", { status: "running", createdAt: "2026-11-22T09:00:00.000Z" });
    const subRun = invocation("02", {
      status: "running",
      sessionId: "s1",
      createdAt: "2026-11-22T10:00:00.000Z",
    });
    const mainAsk = invocation("03", {
      status: "waiting_human",
      createdAt: "2026-11-22T11:00:00.000Z",
    });
    // 查看子会话 s1：s1 的执行中排在主对话的执行中前面
    expect(
      agentTasks([mainRun, subRun], "helper", "general", {
        username: "rd",
        isOwner: true,
        sessionId: "s1",
      }).map((task) => task.id),
    ).toEqual(["02", "01"]);
    // 查看主对话：主对话的执行中排在 s1 前面
    expect(
      agentTasks([subRun, mainRun], "helper", "general", {
        username: "rd",
        isOwner: true,
        sessionId: undefined,
      }).map((task) => task.id),
    ).toEqual(["01", "02"]);
    // 等你回答仍然优先级高于当前会话的执行中
    expect(
      agentTasks([subRun, mainAsk], "helper", "general", {
        username: "rd",
        isOwner: true,
        sessionId: "s1",
      }).map((task) => task.id),
    ).toEqual(["03", "02"]);
  });
});

describe("nextAgentTaskIndex", () => {
  const tasks = [invocation("01", { status: "running" }), invocation("02", { status: "queued" })];
  it("starts from the first task and cycles to the next on repeated clicks", () => {
    expect(nextAgentTaskIndex(tasks, undefined)).toBe(0);
    expect(nextAgentTaskIndex(tasks, "01")).toBe(1);
    expect(nextAgentTaskIndex(tasks, "02")).toBe(0);
    // 上次跳的那条已经结束：从头开始
    expect(nextAgentTaskIndex(tasks, "99")).toBe(0);
  });
});
