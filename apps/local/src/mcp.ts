import { createInterface } from "node:readline";
import { LoungeError, operations, serverInstructions } from "../../../packages/protocol";
import { call } from "./transport";

const versions = ["2025-11-25", "2025-06-18", "2025-03-26", "2024-11-05"];

export async function runMcp(actor?: string) {
  const tools = Object.entries(operations).map(([name, { summary, schema, outputSchema }]) => {
    const { actor: _actor, ...properties } = schema.properties as Record<string, object>;
    return {
      name, description: summary,
      inputSchema: actor ? { ...schema, properties, required: schema.required.filter(key => key !== "actor") } : schema,
      ...(outputSchema ? { outputSchema } : {}),
    };
  });

  const send = (message: object) => console.log(JSON.stringify({ jsonrpc: "2.0", ...message }));
  for await (const line of createInterface({ input: process.stdin, crlfDelay: Infinity })) {
    let req;
    try {
      req = JSON.parse(line);
    } catch {
      send({ id: null, error: { code: -32700, message: "Invalid JSON" } });
      continue;
    }
    if (req?.jsonrpc !== "2.0" || typeof req.method !== "string") {
      send({ id: null, error: { code: -32600, message: "Invalid request" } });
      continue;
    }
    if (!Object.hasOwn(req, "id")) continue;

    const { id, params } = req;
    switch (req.method) {
      case "initialize":
        send({ id, result: {
          protocolVersion: versions.includes(params?.protocolVersion) ? params.protocolVersion : versions[0],
          capabilities: { tools: {} },
          instructions: serverInstructions("local"),
          serverInfo: { name: "lounge", version: "0.1.0" },
        } });
        break;
      case "ping":
        send({ id, result: {} });
        break;
      case "tools/list":
        send({ id, result: { tools } });
        break;
      case "tools/call": {
        if (typeof params?.name !== "string" || !Object.hasOwn(operations, params.name)) {
          send({ id, error: { code: -32602, message: "Unknown Lounge tool" } });
          break;
        }
        try {
          const schema = operations[params.name as keyof typeof operations].schema;
          const args = params.arguments ?? {};
          const input = actor && Object.hasOwn(schema.properties, "actor") &&
            typeof args === "object" && !Array.isArray(args) ? { ...args, actor } : args;
          const result = await call(params.name, input);
          send({ id, result: { content: [{ type: "text", text: JSON.stringify(result) }] } });
        } catch (error) {
          const failure = error instanceof LoungeError ? { code: error.code, message: error.message } :
            { code: "client_error", message: String(error) };
          send({ id, result: { isError: true, content: [{ type: "text", text: JSON.stringify(failure) }] } });
        }
        break;
      }
      default:
        send({ id, error: { code: -32601, message: "Method not found" } });
    }
  }
}
