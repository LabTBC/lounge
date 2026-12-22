import { expect, test } from "bun:test";
import { LoungeError, normalizeTaskTags, validate } from "../../packages/protocol";

test("task tag parsing canonicalizes case, whitespace, ordering, and duplicates", () => {
  expect(normalizeTaskTags("  Beta,alpha,beta  ", false)).toEqual(["alpha", "beta"]);
  const args = validate("task_list", { room: "demo", tag: "  Beta " });
  expect(args.tag).toBe("beta");
});

test("task tag parser enforces non-empty and bounded input", () => {
  expect(() => normalizeTaskTags("", false)).toThrow(LoungeError);
  expect(() => normalizeTaskTags(Array.from({ length: 21 }, (_, i) => `tag-${i}`).join(","), false)).toThrow(LoungeError);
  expect(() => validate("task_list", { room: "demo", tag: "alpha,beta" })).toThrow(LoungeError);
});
