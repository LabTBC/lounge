import { runMcp } from "./mcp";
import { LoungeError, operations, validate } from "./protocol";
import { call, serve } from "./transport";

function flags(tokens: string[], properties: Record<string, { type?: string }>) {
  const result: Record<string, string | boolean> = Object.create(null);
  for (let i = 0; i < tokens.length; i++) {
    const flag = tokens[i];
    const equals = flag.indexOf("=");
    const key = flag.slice(2, equals < 0 ? undefined : equals);
    if (!flag.startsWith("--") || !Object.hasOwn(properties, key) || Object.hasOwn(result, key)) {
      throw new LoungeError("invalid_request", `Unexpected argument: ${flag}`);
    }
    if (properties[key].type === "boolean" && equals < 0) {
      result[key] = true;
      continue;
    }
    const value = equals >= 0 ? flag.slice(equals + 1) : tokens[++i];
    if (value === undefined || (equals < 0 && value.startsWith("--"))) {
      throw new LoungeError("invalid_request", `Missing value for --${key}`);
    }
    result[key] = value;
  }
  return result;
}

async function main([group, action, ...rest]: string[]) {
  if (!group || group === "help" || group === "--help" || action === "--help" || rest.includes("--help")) {
    console.log("Usage: lounge serve | status | stop | mcp [--actor ID]\n\nRoom and task commands (JSON output):");
    for (const [key, { summary, schema }] of Object.entries(operations)) {
      const args = Object.entries(schema.properties).map(([name, prop]) => {
        const arg = prop.type === "boolean" ? `--${name}` : `--${name} VALUE`;
        return schema.required.includes(name) ? arg : `[${arg}]`;
      });
      console.log(`  lounge ${key.replace("_", " ")} ${args.join(" ")}\n    ${summary}`);
    }
    return;
  }

  if (group === "mcp") {
    const args = flags(action ? [action, ...rest] : [], { actor: { type: "string" } });
    return runMcp(args.actor as string | undefined);
  }
  if (["serve", "status", "stop"].includes(group)) {
    flags(action ? [action, ...rest] : [], {});
    if (group === "serve") return serve();
    console.log(JSON.stringify(await call(group === "status" ? "ping" : "stop")));
    return;
  }

  const method = `${group}_${action}`;
  if (!Object.hasOwn(operations, method)) throw new LoungeError("invalid_request", "Unknown command. Run lounge --help.");
  const { schema } = operations[method as keyof typeof operations];
  const args = flags(rest, schema.properties);
  validate(method, args);
  console.log(JSON.stringify(await call(method, args)));
}

try {
  await main(process.argv.slice(2));
} catch (error) {
  const code = error instanceof LoungeError ? error.code : "client_error";
  console.error(JSON.stringify({ code, message: error instanceof Error ? error.message : String(error) }));
  process.exitCode = code === "conflict" ? 3 : 1;
}
