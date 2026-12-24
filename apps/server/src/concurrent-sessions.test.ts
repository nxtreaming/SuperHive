import type { AddressInfo } from "node:net";
import { execFileSync } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { AGENT_FEATURES, type ServerEvent } from "@superhive/protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "./app.js";
import type { ChildHandle, SpawnAgent } from "./local-agents.js";
import { Peer } from "./test-peer.js";

class FakeChild implements ChildHandle {
  private exitListeners: Array<(code: number | null) => void> = [];
  constructor(
    readonly pid: number,
    readonly args: string[],
    readonly env: Record<string, string>,
  ) {}
  onOutput() {}
  onExit(listener: (code: number | null) => void) {
    this.exitListeners.push(listener);
  }
  kill() {
    for (const listener of this.exitListeners) listener(0);
    this.exitListeners = [];
  }
}

type ToolResult = {
  isError?: boolean;
  structuredContent?: Record<string, any>;
  content: Array<{ type: string; text: string }>;
};

const closers: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  while (closers.length) await closers.pop()!();
});

async function setup(options: { withLocalAgent?: boolean; workspace?: string } = {}) {
  const children: FakeChild[] = [];
  const app = await buildApp({
    databasePath: ":memory:",
    token: "join-token",
    staticDir: "/definitely-not-present",
    ...(options.withLocalAgent
      ? {
          localAgents: {
            cli: { command: "/usr/bin/node", args: ["/opt/superhive/dist/cli.js"] },
            serverUrl: "http://127.0.0.1:8787",
            spawn: vi.fn<SpawnAgent>((_command, args, spawnOptions) => {
              const child = new FakeChild(6000 + children.length, args, spawnOptions.env);
              children.push(child);
              return child;
            }),
            probe: async () => ({ installed: true, version: null }),
          },
        }
      : {}),
  });
  await app.listen({ host: "127.0.0.1", port: 0 });
  closers.push(() => app.close());
  const port = (app.server.address() as AddressInfo).port;
  const ownerSession = (await app.inject({ method: "GET", url: "/api/local/session" })).json() as {
    ownerToken: string;
  };
  const ownerHeaders = { "x-hive-owner": ownerSession.ownerToken };
  if (options.workspace) {
    const patchRes = await app.inject({
      method: "PATCH",
      url: "/api/rooms/general",
      headers: { Authorization: "Bearer join-token", ...ownerHeaders },
      payload: { workspace: options.workspace },
    });
    expect(patchRes.statusCode).toBe(200);
  }
  const join = async (
    username: string,
    participantType: "human" | "agent",
    roomId = "general",
    features?: string[],
    token = "join-token",
    localLaunchId?: string,
  ) => {
    const peer = await Peer.connect(`ws://127.0.0.1:${port}/ws`);
    closers.push(() => peer.socket.close());
    peer.send({
      type: "participant.join",
      username,
      participantType,
      roomId,
      token,
      ...(features ? { features } : {}),
      ...(localLaunchId ? { localLaunchId } : {}),
    });
    const snapshot = (await peer.next((event) => event.type === "room.snapshot")) as Extract<
      ServerEvent,
      { type: "room.snapshot" }
    >;
    return { peer, snapshot };
  };
  const connectMcp = async (
    agentName: string,
    roomId = "general",
    sessionScope?: string,
    token = "join-token",
  ) => {
    const transport = new StreamableHTTPClientTransport(new URL(`http://127.0.0.1:${port}/mcp`), {
      requestInit: {
        headers: {
          Authorization: `Bearer ${token}`,
          "X-Hive-Room": roomId,
          "X-Hive-Agent-Name": encodeURIComponent(agentName),
          ...(sessionScope ? { "X-Hive-Session": sessionScope } : {}),
        },
      },
    });
    const client = new Client({ name: "concurrent-sessions-test", version: "0.1.0" });
    await client.connect(transport as unknown as Transport);
    closers.push(() => client.close());
    const call = async (name: string, args: Record<string, unknown> = {}) =>
      (await client.callTool({ name, arguments: args })) as ToolResult;
    return { client, call };
  };
  let localAgentId: string | undefined;
  let localLaunchId: string | undefined;
  if (options.withLocalAgent) {
    const created = (
      await app.inject({
        method: "POST",
        url: "/api/local/agents",
        headers: ownerHeaders,
        payload: {
          provider: "claude",
          name: "worker",
          access: options.workspace ? "workspace" : "read-only",
          ...(options.workspace ? { cwd: options.workspace } : {}),
        },
      })
    ).json() as { agent: { id: string } };
    localAgentId = created.agent.id;
    await vi.waitFor(() => expect(children).toHaveLength(1));
    localLaunchId = children[0]!.env.HIVE_AGENT_LAUNCH_ID;
  }
  return { app, port, ownerHeaders, join, connectMcp, localAgentId, localLaunchId };
}

function initTempGitRepo(): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), "hive-concurrent-wt-")));
  closers.push(() => rmSync(dir, { recursive: true, force: true }));
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@example.com"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.name", "Test"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "commit.gpgsign", "false"], { cwd: dir, stdio: "ignore" });
  writeFileSync(path.join(dir, "README.md"), "hello\n");
  execFileSync("git", ["add", "."], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

describe("Agent 自主创建子会话与跨子会话派活", () => {
  it("房主任务可建子会话并立即 @ 自己与其他 Agent 并行开工，带幂等与单跳防循环", async () => {
    const { join, connectMcp } = await setup();
    const rd = await join("rd", "human");
    const worker = await join("worker", "agent", "general", [
      AGENT_FEATURES.roomSessions,
      AGENT_FEATURES.concurrentSessions,
      AGENT_FEATURES.activeTurn,
    ]);
    const helper = await join("helper", "agent", "general", [AGENT_FEATURES.roomSessions]);
    expect(worker.snapshot.features).toContain(AGENT_FEATURES.concurrentSessions);

    rd.peer.send({
      type: "message.send",
      clientMessageId: "m-owner",
      content: "@worker 开一个子会话并行调研",
    });
    const mention = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.content.includes("并行调研"),
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    worker.peer.send({
      type: "invocation.report",
      messageId: mention.message.id,
      status: "running",
    });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turn: [{ messageId: mention.message.id, attempt: 1 }],
      turnsBySession: { main: [{ messageId: mention.message.id, attempt: 1 }] },
    });

    const mainMcp = await connectMcp("worker", "general", "main");
    const created = await mainMcp.call("hive_session_create", {
      title: "调研性能",
      sourceMessageId: mention.message.id,
      content: "@worker @helper 请在这个子会话并行排查热点",
      clientMessageId: "create-1",
    });
    expect(created.isError).not.toBe(true);
    const sessionId = created.structuredContent!.session.id as string;
    expect(sessionId).toMatch(/^[0-9a-f-]{36}$/);
    expect(created.structuredContent!.session.title).toBe("调研性能");
    expect(created.structuredContent!.messageId).toBeTruthy();

    // 同一个 clientMessageId 重试幂等返回同一个子会话
    const retry = await mainMcp.call("hive_session_create", {
      title: "调研性能",
      sourceMessageId: mention.message.id,
      content: "@worker @helper 请在这个子会话并行排查热点",
      clientMessageId: "create-1",
    });
    expect(retry.isError).not.toBe(true);
    expect(retry.structuredContent!.session.id).toBe(sessionId);
    expect(retry.structuredContent!.messageId).toBe(created.structuredContent!.messageId);

    // 自己（worker）与 helper 都会在新建的子会话里被派活
    const workerSubMention = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === sessionId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    const helperSubMention = (await helper.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === sessionId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(workerSubMention.message.text?.key).toBe("roomPost.forwarded");
    expect(helperSubMention.message.id).toBe(workerSubMention.message.id);

    // 同名提醒（不拦截创建，但提示已有同名活跃子会话）
    const dup = await mainMcp.call("hive_session_create", { title: "调研性能" });
    expect(dup.isError).not.toBe(true);
    expect(dup.structuredContent!.sameTitle).toHaveLength(1);
    expect(dup.structuredContent!.sameTitle[0].id).toBe(sessionId);

    // 单跳防循环：在子会话里接到的转交任务不能再套娃建子会话或用 hive_room_post 转派
    worker.peer.send({
      type: "invocation.report",
      messageId: workerSubMention.message.id,
      status: "running",
    });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turn: [
        { messageId: mention.message.id, attempt: 1 },
        { messageId: workerSubMention.message.id, attempt: 1 },
      ],
      turnsBySession: {
        main: [{ messageId: mention.message.id, attempt: 1 }],
        [sessionId]: [{ messageId: workerSubMention.message.id, attempt: 1 }],
      },
    });
    const subMcp = await connectMcp("worker", "general", sessionId);
    const nested = await subMcp.call("hive_session_create", { title: "套娃子会话" });
    expect(nested.isError).toBe(true);
    expect(nested.content[0]!.text).toContain("只能转一跳");
    const nestedPost = await subMcp.call("hive_room_post", {
      session: "main",
      content: "@helper 转回主对话",
    });
    expect(nestedPost.isError).toBe(true);
    expect(nestedPost.content[0]!.text).toContain("只能转一跳");
  });

  it("hive_room_post 支持同房间省略 room 跨子会话派活、跨房间指定子会话、禁止发回同会话与同名歧义提示", async () => {
    const { app, join, connectMcp } = await setup();
    const rd = await join("rd", "human");
    const worker = await join("worker", "agent", "general", [
      AGENT_FEATURES.roomSessions,
      AGENT_FEATURES.concurrentSessions,
      AGENT_FEATURES.activeTurn,
    ]);
    const helper = await join("helper", "agent", "general", [AGENT_FEATURES.roomSessions]);

    // 建另一个房间 side 及其中子会话（worker 和 side-bot 均在 side 房间在线）
    await app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: { Authorization: "Bearer join-token" },
      payload: { id: "side", name: "Side Room" },
    });
    await join("worker", "agent", "side", [AGENT_FEATURES.roomSessions]);
    const sideHelper = await join("side-bot", "agent", "side", [AGENT_FEATURES.roomSessions]);
    const sideSessRes = await app.inject({
      method: "POST",
      url: "/api/rooms/side/sessions",
      headers: { Authorization: "Bearer join-token" },
      payload: { title: "设计评审" },
    });
    const sideSessionId = (sideSessRes.json() as { id: string }).id;

    // 房主在主对话派活给 worker
    rd.peer.send({
      type: "message.send",
      clientMessageId: "m-1",
      content: "@worker 去子会话和 side 房间派活",
    });
    const mention = (await worker.peer.next(
      (event) => event.type === "agent.mentioned",
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    worker.peer.send({
      type: "invocation.report",
      messageId: mention.message.id,
      status: "running",
    });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turnsBySession: { main: [{ messageId: mention.message.id, attempt: 1 }] },
    });

    const mcp = await connectMcp("worker", "general", "main");
    const s1 = await mcp.call("hive_session_create", { title: "前端联调" });
    const s1Id = s1.structuredContent!.session.id as string;

    // 1. 禁止同房间同会话（主对话发给主对话）
    const sameErr = await mcp.call("hive_room_post", {
      session: "main",
      content: "@helper 发到同一会话",
    });
    expect(sameErr.isError).toBe(true);
    expect(sameErr.content[0]!.text).toContain("同一会话");

    // 2. 省略 room，按子会话标题发往当前房间的子会话
    const posted = await mcp.call("hive_room_post", {
      session: "前端联调",
      content: "@helper 请在前端联调子会话跟进",
    });
    expect(posted.isError).not.toBe(true);
    expect(posted.structuredContent!.sessionId).toBe(s1Id);
    const helperHit = (await helper.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === s1Id,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(helperHit.message.content).toContain("请在前端联调子会话跟进");

    // 3. 跨房间发往指定子会话
    const crossRoom = await mcp.call("hive_room_post", {
      room: "side",
      session: "设计评审",
      content: "@side-bot 评审这个方案",
    });
    expect(crossRoom.isError).not.toBe(true);
    expect(crossRoom.structuredContent!.room).toBe("side");
    expect(crossRoom.structuredContent!.sessionId).toBe(sideSessionId);
    const sideHit = (await sideHelper.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === sideSessionId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(sideHit.message.content).toContain("评审这个方案");

    // 4. 两个同名子会话时按标题定位报错并列出候选 ID
    await mcp.call("hive_session_create", { title: "前端联调" });
    const ambiguous = await mcp.call("hive_room_post", {
      session: "前端联调",
      content: "@helper 歧义测试",
    });
    expect(ambiguous.isError).toBe(true);
    expect(ambiguous.content[0]!.text).toContain(s1Id);
  });
});

describe("同一 Agent 跨子会话并发时的 MCP 归属、停止与单会话换新", () => {
  it("并发活跃时按 X-Hive-Session 精确归属读写/提问/进度/委派，缺少头直接拒绝", async () => {
    const { app, port, join, connectMcp } = await setup();
    const rd = await join("rd", "human");
    const worker = await join("worker", "agent", "general", [
      AGENT_FEATURES.roomSessions,
      AGENT_FEATURES.concurrentSessions,
      AGENT_FEATURES.activeTurn,
    ]);
    const subPeer = await join("helper", "agent", "general", [AGENT_FEATURES.roomSessions]);

    const createdSess = await app.inject({
      method: "POST",
      url: "/api/rooms/general/sessions",
      headers: { Authorization: "Bearer join-token" },
      payload: { title: "并发子会话" },
    });
    const subId = (createdSess.json() as { id: string }).id;

    // 房主同时在 main 和 subId 给 worker 派活
    rd.peer.send({
      type: "message.send",
      clientMessageId: "main-msg",
      content: "@worker 处理主对话任务",
    });
    rd.peer.send({
      type: "message.send",
      clientMessageId: "sub-msg",
      sessionId: subId,
      content: "@worker 处理子会话任务",
    });
    const mMain = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && !event.message.sessionId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    const mSub = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === subId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;

    worker.peer.send({ type: "invocation.report", messageId: mMain.message.id, status: "running" });
    worker.peer.send({ type: "invocation.report", messageId: mSub.message.id, status: "running" });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turn: [
        { messageId: mMain.message.id, attempt: 1 },
        { messageId: mSub.message.id, attempt: 1 },
      ],
      turnsBySession: {
        main: [{ messageId: mMain.message.id, attempt: 1 }],
        [subId]: [{ messageId: mSub.message.id, attempt: 1 }],
      },
    });

    const mainMcp = await connectMcp("worker", "general", "main");
    const subMcp = await connectMcp("worker", "general", subId);
    const bareMcp = await connectMcp("worker", "general");

    // 1. 两个会话同时活跃但未带 X-Hive-Session：拒绝写入/读取以免串会话
    const bareSend = await bareMcp.call("hive_message_send", { content: "不应串台" });
    expect(bareSend.isError).toBe(true);
    expect(bareSend.content[0]!.text).toContain("X-Hive-Session");

    // 2. 非法 X-Hive-Session 直接 400
    const badRes = await fetch(`http://127.0.0.1:${port}/mcp`, {
      method: "POST",
      headers: {
        Authorization: "Bearer join-token",
        "Content-Type": "application/json",
        "X-Hive-Room": "general",
        "X-Hive-Agent-Name": "worker",
        "X-Hive-Session": "not-a-valid-uuid",
      },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
    });
    expect(badRes.status).toBe(400);

    // 3. 各自读取只看到自己会话的消息
    const mainRead = await mainMcp.call("hive_room_read", { afterSeq: 0 });
    const subRead = await subMcp.call("hive_room_read", { afterSeq: 0 });
    expect(mainRead.content[0]!.text).toContain("处理主对话任务");
    expect(mainRead.content[0]!.text).not.toContain("处理子会话任务");
    expect(subRead.content[0]!.text).toContain("处理子会话任务");
    expect(subRead.content[0]!.text).not.toContain("处理主对话任务");

    // 4. 各自发送进度消息与提问都精确落入对应会话
    const mainProg = await mainMcp.call("hive_message_send", {
      content: "主对话进度",
      progress: true,
    });
    const subProg = await subMcp.call("hive_message_send", {
      content: "子会话进度",
      progress: true,
    });
    expect(mainProg.isError).not.toBe(true);
    expect(subProg.isError).not.toBe(true);
    const mainAsk = await mainMcp.call("hive_ask_human", { question: "主对话问题？" });
    const subAsk = await subMcp.call("hive_ask_human", { question: "子会话问题？" });
    expect(mainAsk.isError).not.toBe(true);
    expect(subAsk.isError).not.toBe(true);

    // 5. 各自委派落入各自会话
    const subInvoke = await subMcp.call("hive_invoke", {
      agent: "helper",
      task: "子会话子任务",
    });
    expect(subInvoke.isError).not.toBe(true);
    const helperDelegation = (await subPeer.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === subId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    expect(helperDelegation.message.content).toContain("子会话子任务");

    // 6. 停止子会话只向 worker 发子会话的 cancel，不影响 main
    const invsRes = await app.inject({
      method: "GET",
      url: "/api/rooms/general/invocations",
      headers: { Authorization: "Bearer join-token" },
    });
    const invList = (invsRes.json() as { invocations: Array<{ id: string; messageId: string }> })
      .invocations;
    const subInvocation = invList.find((item) => item.messageId === mSub.message.id);
    expect(subInvocation).toBeTruthy();
    rd.peer.send({ type: "invocation.cancel", invocationId: subInvocation!.id });
    const cancelEvent = (await worker.peer.next(
      (event) => event.type === "agent.cancel",
    )) as Extract<ServerEvent, { type: "agent.cancel" }>;
    expect(cancelEvent.messageId).toBe(mSub.message.id);
    // 只有子会话自己的这一条，不把 main 里的并发任务带进 turn
    expect(cancelEvent.turn).toBeUndefined();
    const afterCancel = (
      (
        await app.inject({
          method: "GET",
          url: "/api/rooms/general/invocations",
          headers: { Authorization: "Bearer join-token" },
        })
      ).json() as { invocations: Array<{ messageId: string; status: string }> }
    ).invocations;
    expect(afterCancel.find((item) => item.messageId === mMain.message.id)?.status).toBe(
      "waiting_human",
    );
    expect(afterCancel.find((item) => item.messageId === mSub.message.id)?.status).toBe(
      "cancelling",
    );
  });

  it("按会话隔离 agent.session、agent.new-session 与 worktree 焦点", async () => {
    const repo = initTempGitRepo();
    const { app, ownerHeaders, join, connectMcp, localAgentId, localLaunchId } = await setup({
      withLocalAgent: true,
      workspace: repo,
    });
    const rd = await join("rd", "human");
    const worker = await join(
      "worker",
      "agent",
      "general",
      [
        AGENT_FEATURES.newSession,
        AGENT_FEATURES.roomSessions,
        AGENT_FEATURES.concurrentSessions,
        AGENT_FEATURES.activeTurn,
      ],
      "join-token",
      localLaunchId,
    );
    const sessRes = await app.inject({
      method: "POST",
      url: "/api/rooms/general/sessions",
      headers: { Authorization: "Bearer join-token" },
      payload: { title: "独立任务线" },
    });
    const subId = (sessRes.json() as { id: string }).id;

    // 上报两个不同会话的 Provider session
    worker.peer.send({ type: "agent.session", sessionId: "prov-main", cwd: repo });
    worker.peer.send({
      type: "agent.session",
      sessionId: "prov-sub",
      cwd: repo,
      roomSessionId: subId,
    });
    await vi.waitFor(async () => {
      const mainRes = (
        await app.inject({
          method: "GET",
          url: `/api/local/agents/${localAgentId}/session?roomId=general&sessionId=main`,
          headers: ownerHeaders,
        })
      ).json() as { available: boolean; sessionId?: string };
      const subRes = (
        await app.inject({
          method: "GET",
          url: `/api/local/agents/${localAgentId}/session?roomId=general&sessionId=${subId}`,
          headers: ownerHeaders,
        })
      ).json() as { available: boolean; sessionId?: string };
      expect(mainRes.sessionId).toBe("prov-main");
      expect(subRes.sessionId).toBe("prov-sub");
    });

    // 只在 subId 运行任务，main 空闲
    rd.peer.send({
      type: "message.send",
      clientMessageId: "sub-work",
      sessionId: subId,
      content: "@worker 在子会话干活",
    });
    const mSub = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && event.message.sessionId === subId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    worker.peer.send({ type: "invocation.report", messageId: mSub.message.id, status: "running" });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turnsBySession: { [subId]: [{ messageId: mSub.message.id, attempt: 1 }] },
    });

    // 1. 只给空闲的 main 换新会话：立即生效，且只清掉 main 的 session，subId 照常保留
    const resetMainPromise = app.inject({
      method: "POST",
      url: `/api/local/agents/${localAgentId}/new-session`,
      headers: ownerHeaders,
      payload: { roomId: "general", sessionId: "main" },
    });
    const reqMain = (await worker.peer.next(
      (event) => event.type === "agent.new-session",
    )) as Extract<ServerEvent, { type: "agent.new-session" }>;
    expect(reqMain.sessionId).toBe("main");
    worker.peer.send({
      type: "agent.new-session.ack",
      requestId: reqMain.requestId,
      queued: false,
      sessionId: "main",
    });
    const resetMainRes = await resetMainPromise;
    expect(resetMainRes.statusCode).toBe(200);
    expect((resetMainRes.json() as { queued: boolean }).queued).toBe(false);

    const mainAfter = (
      await app.inject({
        method: "GET",
        url: `/api/local/agents/${localAgentId}/session?roomId=general&sessionId=main`,
        headers: ownerHeaders,
      })
    ).json() as { available: boolean };
    const subAfter = (
      await app.inject({
        method: "GET",
        url: `/api/local/agents/${localAgentId}/session?roomId=general&sessionId=${subId}`,
        headers: ownerHeaders,
      })
    ).json() as { available: boolean; sessionId?: string };
    expect(mainAfter.available).toBe(false);
    expect(subAfter.available).toBe(true);
    expect(subAfter.sessionId).toBe("prov-sub");

    // 2. 给忙碌的 subId 换新会话：queued=true，只标记 newSessionPendingSessions=[subId]
    const resetSubPromise = app.inject({
      method: "POST",
      url: `/api/local/agents/${localAgentId}/new-session`,
      headers: ownerHeaders,
      payload: { roomId: "general", sessionId: subId },
    });
    const reqSub = (await worker.peer.next(
      (event) => event.type === "agent.new-session" && event.sessionId === subId,
    )) as Extract<ServerEvent, { type: "agent.new-session" }>;
    worker.peer.send({
      type: "agent.new-session.ack",
      requestId: reqSub.requestId,
      queued: true,
      sessionId: subId,
    });
    const resetSubRes = await resetSubPromise;
    expect(resetSubRes.statusCode).toBe(200);
    expect((resetSubRes.json() as { queued: boolean }).queued).toBe(true);
    const pendingPresence = (await rd.peer.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "worker" &&
        Boolean(event.participant.newSessionPendingSessions?.includes(subId)),
    )) as Extract<ServerEvent, { type: "presence.changed" }>;
    expect(pendingPresence.participant.newSessionPending).toBeUndefined();
    expect(pendingPresence.participant.newSessionPendingSessions).toEqual([subId]);

    // 3. 并发双会话分别创建独立 worktree，各自保持自己的焦点，互不覆盖
    rd.peer.send({
      type: "message.send",
      clientMessageId: "main-wt",
      content: "@worker 主对话建 worktree",
    });
    const mMain = (await worker.peer.next(
      (event) => event.type === "agent.mentioned" && !event.message.sessionId,
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    worker.peer.send({ type: "invocation.report", messageId: mMain.message.id, status: "running" });
    worker.peer.send({
      type: "agent.typing",
      active: true,
      turnsBySession: {
        main: [{ messageId: mMain.message.id, attempt: 1 }],
        [subId]: [{ messageId: mSub.message.id, attempt: 1 }],
      },
    });
    const agentHeaders = {
      authorization: "Bearer join-token",
      "x-hive-room": "general",
      "x-hive-agent-name": "worker",
    };
    expect(
      (
        await app.inject({
          url: `/api/agent/worktree?messageId=${mMain.message.id}`,
          headers: agentHeaders,
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          url: `/api/agent/worktree?messageId=${mSub.message.id}`,
          headers: agentHeaders,
        })
      ).statusCode,
    ).toBe(200);
    const mainMcp = await connectMcp("worker", "general", "main");
    const subMcp = await connectMcp("worker", "general", subId);
    const wtMain = await mainMcp.call("hive_worktree_create", { slug: "task-main" });
    const wtSub = await subMcp.call("hive_worktree_create", { slug: "task-sub" });
    expect(wtMain.isError, wtMain.content[0]?.text).not.toBe(true);
    expect(wtSub.isError, wtSub.content[0]?.text).not.toBe(true);
    const mainPath = wtMain.structuredContent!.worktree.path as string;
    const subPath = wtSub.structuredContent!.worktree.path as string;
    expect(mainPath).toBeTruthy();
    expect(subPath).toBeTruthy();
    expect(mainPath).not.toBe(subPath);
    closers.push(() => {
      rmSync(path.dirname(mainPath), { recursive: true, force: true });
    });

    // 两条新消息分别落入 main 和 subId，检查服务端为它们选中的运行目录各自沿用对应会话的 worktree
    rd.peer.send({
      type: "message.send",
      clientMessageId: "main-follow",
      content: "@worker 继续主对话改动",
    });
    rd.peer.send({
      type: "message.send",
      clientMessageId: "sub-follow",
      sessionId: subId,
      content: "@worker 继续子会话改动",
    });
    const mMain2 = (await worker.peer.next(
      (event) =>
        event.type === "agent.mentioned" && event.message.content.includes("继续主对话改动"),
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    const mSub2 = (await worker.peer.next(
      (event) =>
        event.type === "agent.mentioned" && event.message.content.includes("继续子会话改动"),
    )) as Extract<ServerEvent, { type: "agent.mentioned" }>;
    const mainSel = (
      await app.inject({
        url: `/api/agent/worktree?messageId=${mMain2.message.id}`,
        headers: agentHeaders,
      })
    ).json() as { worktree?: { path?: string } | null };
    const subSel = (
      await app.inject({
        url: `/api/agent/worktree?messageId=${mSub2.message.id}`,
        headers: agentHeaders,
      })
    ).json() as { worktree?: { path?: string } | null };
    expect(mainSel.worktree?.path).toBe(mainPath);
    expect(subSel.worktree?.path).toBe(subPath);

    // 4. applied 后清除该子会话的 pending 标记
    worker.peer.send({ type: "agent.new-session.applied", sessionId: subId });
    await rd.peer.next(
      (event) =>
        event.type === "presence.changed" &&
        event.participant.username === "worker" &&
        !event.participant.newSessionPendingSessions?.length,
    );
  });
});
