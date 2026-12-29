import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { registerBroadcast } from "../src/tools/broadcast.js";
import { registerSendMessage } from "../src/tools/send-message.js";

// Exercise the real SDK HTTP serialization without requiring a package build.
vi.mock("../src/client.js", async () => {
  const { LineHarness } = await import("../../sdk/src/index.js");
  return {
    getClient: () => new LineHarness({
      apiUrl: "https://worker.invalid",
      apiKey: "synthetic-unused",
    }),
  };
});

const key = "11111111-1111-4111-8111-111111111111";
const messageArgs = { friendId: "synthetic-friend", content: "hello" };
const broadcastArgs = {
  title: "Synthetic broadcast",
  messageType: "text",
  messageContent: "hello",
};
const audiences = [
  { targetType: "all" },
  { targetType: "tag", targetTagId: "synthetic-tag" },
  {
    targetType: "segment",
    segmentConditions: JSON.stringify({ operator: "AND", rules: [] }),
  },
];
let client: Client;
let server: McpServer;
let requests: Array<{ path: string; method: string; key: string | null; body: any }>;
let messages: Map<string, { messageId: string }>;
let broadcasts: Map<string, any>;
let deliveries: number;
let failSend: boolean;

beforeEach(async () => {
  requests = [];
  messages = new Map();
  broadcasts = new Map();
  deliveries = 0;
  failSend = false;
  // A synthetic API implements the existing worker contracts: keyed message
  // replay, broadcast IDs from keys, and status-guarded broadcast sends.
  vi.stubGlobal("fetch", vi.fn(async (url: string, init: RequestInit) => {
    const path = new URL(url).pathname;
    const idem = new Headers(init.headers).get("Idempotency-Key");
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path, method: init.method!, key: idem, body });
    if (path.endsWith("/messages")) {
      let result = idem ? messages.get(idem) : undefined;
      if (!result) {
        result = { messageId: `message-${++deliveries}` };
        if (idem) messages.set(idem, result);
      }
      return Response.json({ success: true, data: result });
    }
    if (path === "/api/broadcasts") {
      const id = idem ?? `broadcast-${broadcasts.size + 1}`;
      let broadcast = broadcasts.get(id);
      if (broadcast && broadcast.messageContent !== body.messageContent) {
        return Response.json({ error: "Idempotency-Key was already used with a different request" }, { status: 409 });
      }
      if (!broadcast) {
        broadcast = { ...body, id, status: body.scheduledAt ? "scheduled" : "draft" };
        broadcasts.set(id, broadcast);
      }
      return Response.json({ success: true, data: broadcast });
    }
    const id = path.split("/")[3];
    if (init.method === "DELETE") {
      broadcasts.delete(id);
      return Response.json({ success: true, data: null });
    }
    if (path.endsWith("/send") || path.endsWith("/send-segment")) {
      const broadcast = broadcasts.get(id);
      if (broadcast.status !== "draft" && broadcast.status !== "scheduled") {
        return Response.json({ error: "Broadcast is already sent or sending" }, { status: 409 });
      }
      broadcast.status = "sending";
      deliveries++;
      // Model a lost HTTP response after the API accepted the send.
      if (failSend) throw new Error("Synthetic lost reply");
      return Response.json({ success: true, data: broadcast });
    }
    throw new Error(`Unexpected synthetic request: ${path}`);
  }));
  server = new McpServer({ name: "send-tests", version: "1.0.0" });
  registerSendMessage(server);
  registerBroadcast(server);
  client = new Client({ name: "synthetic-client", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);
  await client.connect(clientTransport);
});

afterEach(async () => {
  await client.close();
  await server.close();
  vi.unstubAllGlobals();
});

it("exposes optional keys and retry guidance in the MCP tool schemas", async () => {
  const { tools } = await client.listTools();
  for (const tool of tools) {
    expect(tool.inputSchema.properties).toHaveProperty("idempotencyKey");
    expect(tool.inputSchema.required ?? []).not.toContain("idempotencyKey");
    expect(tool.description).toMatch(/without.*key.*duplicat/i);
  }
});

it("replays a keyed message after the client loses the MCP reply", async () => {
  const args = { ...messageArgs, idempotencyKey: key, isTest: true, trackLinks: false };
  const first = await client.callTool({ name: "send_message", arguments: args });
  const replay = await client.callTool({ name: "send_message", arguments: args });
  expect(first.isError).toBeUndefined();
  expect(replay).toEqual(first);
  expect(deliveries).toBe(1);
  expect(requests).toHaveLength(2);
  for (const request of requests) {
    expect(request.key).toBe(key);
    expect(request.body).toEqual({ messageType: "text", content: "【テスト配信】\nhello", trackLinks: false });
  }
});

it.each(audiences)("reuses the keyed broadcast for $targetType after a lost MCP reply", async (audience) => {
  const args = { ...broadcastArgs, ...audience, idempotencyKey: key, trackLinks: false };
  const first = await client.callTool({ name: "broadcast", arguments: args });
  const replay = await client.callTool({ name: "broadcast", arguments: args });
  expect(first.isError).toBeUndefined();
  expect(replay).toEqual(first);
  expect(deliveries).toBe(1);
  expect(broadcasts.size).toBe(1);
  expect(requests.filter(r => r.path === "/api/broadcasts")).toEqual([
    expect.objectContaining({ key, body: expect.objectContaining({ trackLinks: false }) }),
    expect.objectContaining({ key, body: expect.objectContaining({ trackLinks: false }) }),
  ]);
  expect(requests.every(r => !r.body || !("idempotencyKey" in r.body))).toBe(true);
  expect(requests.filter(r => r.path.endsWith("/send") || r.path.endsWith("/send-segment"))).toHaveLength(1);
});

it.each(audiences.slice(0, 2))("does not create a second scheduled $targetType broadcast", async (audience) => {
  const args = { ...broadcastArgs, ...audience, idempotencyKey: key, scheduledAt: "2030-01-01T00:00:00Z" };
  await client.callTool({ name: "broadcast", arguments: args });
  const replay = await client.callTool({ name: "broadcast", arguments: args });
  expect(replay.isError).toBeUndefined();
  expect(broadcasts.size).toBe(1);
  expect(requests).toHaveLength(2);
  expect(requests.every(r => r.key === key)).toBe(true);
  expect(deliveries).toBe(0);
});

it.each([
  { name: "send_message", args: messageArgs },
  ...audiences.map(audience => ({ name: "broadcast", args: { ...broadcastArgs, ...audience } })),
])("preserves independent unkeyed calls to $name", async ({ name, args }) => {
  await client.callTool({ name, arguments: args });
  const result = await client.callTool({ name, arguments: args });
  expect(result.isError).toBeUndefined();
  expect(deliveries).toBe(2);
  expect(requests.every(r => r.key === null)).toBe(true);
});

it.each([
  { name: "send_message", args: messageArgs, invalidKey: "" },
  { name: "send_message", args: messageArgs, invalidKey: "x".repeat(256) },
  { name: "broadcast", args: broadcastArgs, invalidKey: "not-a-uuid" },
])("rejects invalid keys for $name before calling the API", async ({ name, args, invalidKey }) => {
  const result = await client.callTool({ name, arguments: { ...args, idempotencyKey: invalidKey } });
  expect(result.isError).toBe(true);
  expect(requests).toHaveLength(0);
});

it("retains a keyed segment broadcast after an ambiguous send failure", async () => {
  const args = { ...broadcastArgs, ...audiences[2], idempotencyKey: key };
  failSend = true;
  const failed = await client.callTool({ name: "broadcast", arguments: args });
  expect(failed.isError).toBe(true);
  expect(requests.some(r => r.method === "DELETE")).toBe(false);
  failSend = false;
  const replay = await client.callTool({ name: "broadcast", arguments: args });
  expect(replay.isError).toBeUndefined();
  expect(deliveries).toBe(1);
});

it("continues a keyed draft when the create reply was lost before sending", async () => {
  broadcasts.set(key, { ...broadcastArgs, id: key, status: "draft" });
  const result = await client.callTool({ name: "broadcast", arguments: { ...broadcastArgs, idempotencyKey: key } });
  expect(result.isError).toBeUndefined();
  expect(deliveries).toBe(1);
});

it("returns a completed keyed broadcast without sending again", async () => {
  broadcasts.set(key, { ...broadcastArgs, id: key, status: "sent" });
  const result = await client.callTool({ name: "broadcast", arguments: { ...broadcastArgs, idempotencyKey: key } });
  expect(result.isError).toBeUndefined();
  expect(deliveries).toBe(0);
  expect(requests).toHaveLength(1);
});

it.each([
  { name: "send_message", args: messageArgs },
  { name: "broadcast", args: broadcastArgs },
])("allows the same content as a new intended $name with a different key", async ({ name, args }) => {
  for (const idempotencyKey of [key, "22222222-2222-4222-8222-222222222222"]) {
    const result = await client.callTool({ name, arguments: { ...args, idempotencyKey } });
    expect(result.isError).toBeUndefined();
  }
  expect(deliveries).toBe(2);
});

it.each(audiences)("keeps a keyed $targetType broadcast across concurrent retries", async (audience) => {
  const args = { ...broadcastArgs, ...audience, idempotencyKey: key };
  const results = await Promise.all([
    client.callTool({ name: "broadcast", arguments: args }),
    client.callTool({ name: "broadcast", arguments: args }),
  ]);
  expect(results.some(result => !result.isError)).toBe(true);
  expect(deliveries).toBe(1);
  expect(broadcasts.size).toBe(1);
  expect(requests.some(r => r.method === "DELETE")).toBe(false);
  const replay = await client.callTool({ name: "broadcast", arguments: args });
  expect(replay.isError).toBeUndefined();
  expect(deliveries).toBe(1);
});

it.each([
  { name: "send_message", args: messageArgs, status: 409 },
  { name: "send_message", args: messageArgs, status: 422 },
  { name: "broadcast", args: broadcastArgs, status: 409 },
])("propagates $name API conflicts without retrying with a new key", async ({ name, args, status }) => {
  const fetchMock = vi.fn(async () => Response.json({ error: "Synthetic key conflict" }, { status }));
  vi.stubGlobal("fetch", fetchMock);
  const result = await client.callTool({ name, arguments: { ...args, idempotencyKey: key } });
  expect(result.isError).toBe(true);
  expect(JSON.stringify(result)).toContain("Synthetic key conflict");
  expect(fetchMock).toHaveBeenCalledTimes(1);
});

it.each(audiences.slice(1))("does not recreate a $targetType broadcast when URL tracking changes the stored body", async (audience) => {
  const args = { ...broadcastArgs, ...audience, messageContent: "https://example.invalid/original", idempotencyKey: key };
  const first = await client.callTool({ name: "broadcast", arguments: args });
  expect(first.isError).toBeUndefined();
  // The worker's queued sender persists shortened URLs. Its existing create
  // comparison then rejects even an unchanged retry; preserve that conflict.
  broadcasts.get(key).messageContent = "https://example.invalid/t/synthetic";
  const replay = await client.callTool({ name: "broadcast", arguments: args });
  expect(replay.isError).toBe(true);
  expect(JSON.stringify(replay)).toContain("already used with a different request");
  expect(deliveries).toBe(1);
  expect(broadcasts.size).toBe(1);
  expect(requests).toHaveLength(3);
  expect(requests.filter(r => r.path === "/api/broadcasts").every(r => r.key === key)).toBe(true);
  expect(requests.some(r => r.method === "DELETE")).toBe(false);
});
