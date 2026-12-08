import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { validate } from "../../packages/protocol";

const brief = {
  room: "brief-test", name: "Brief test", goal: "Ship a change together",
  "product-requirement": "Build the change together in one room",
  "expected-output": "A reviewed pull request merged to main",
  background: "The team needs one shared place", "out-of-scope": "none",
  "done-looks-like": "The change is merged and the room agrees",
};

describe("mandatory room brief", () => {
  test("omitting any one of the three required answers keeps creation in Draft and names the missing field", () => {
    for (const field of ["goal", "product-requirement", "expected-output"] as const) {
      const args = { ...brief };
      delete (args as Record<string, unknown>)[field];
      assert.throws(() => validate("room_create", args), /Missing --/);
      try { validate("room_create", args); } catch (error) {
        assert.match((error as Error).message, new RegExp(`Missing --${field}`));
      }
    }
  });
  test("a blank, placeholder, or vague answer does not pass", () => {
    for (const [field, value] of [
      ["goal", "TBD"], ["product-requirement", "tbc"], ["expected-output", "x"],
      ["goal", "Ship it"], ["background", "placeholder text here"],
    ] as const) {
      assert.throws(() => validate("room_create", { ...brief, [field]: value }), /placeholder|at least 12 characters/);
    }
  });
  test("none is an answer for background, out of scope, and done looks like, never for the required three", () => {
    assert.doesNotThrow(() => validate("room_create", brief));
    assert.throws(() => validate("room_create", { ...brief, "product-requirement": "none" }), /placeholder/);
  });
  test("a copied goal does not count as a product requirement", () => {
    assert.throws(() => validate("room_create", { ...brief, "product-requirement": brief.goal }), /says more than the goal/);
  });
  test("supplying all three allows the creator to continue", () => {
    assert.doesNotThrow(() => validate("room_create", brief));
  });
});
