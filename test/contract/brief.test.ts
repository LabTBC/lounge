import { expect, test } from "bun:test";
import {
  BRIEF_COLLECTION_STEPS,
  briefReadback,
  isBriefComplete,
  missingBriefAnswers,
  parseBrief,
} from "../../packages/protocol/brief";

const COMPLETE_CONTEXT = [
  "Product requirement: Build a shared release checklist in the room.",
  "Expected output: A reviewed checklist document in the room knowledge base.",
  "Background: The team ships every Friday and has no shared checklist.",
  "Out of scope: Deployment automation.",
  "Done looks like: Every release step has an owner and a check.",
].join("\n");

test("a complete brief has no missing answers", () => {
  expect(missingBriefAnswers("Ship a reliable release", COMPLETE_CONTEXT)).toEqual([]);
  expect(isBriefComplete("Ship a reliable release", COMPLETE_CONTEXT)).toBe(true);
});

test("blank, placeholder, and vague mandatory answers are missing", () => {
  expect(missingBriefAnswers("Ship a reliable release", "")).toEqual([
    "product-requirement", "expected-output", "background", "out-of-scope", "done-looks-like",
  ]);
  const vague = [
    "Product requirement: TBD",
    "Expected output: Build something",
    "Background: none",
    "Out of scope: none",
    "Done looks like: none",
  ].join("\n");
  expect(missingBriefAnswers("Ship a reliable release", vague)).toEqual([
    "product-requirement", "expected-output",
  ]);
});

test("an optional field answered none is complete, a blank one is not", () => {
  const context = [
    "Product requirement: Build a shared release checklist in the room.",
    "Expected output: A reviewed checklist document in the room knowledge base.",
    "Background: none",
    "Out of scope: none",
    "Done looks like:",
  ].join("\n");
  expect(missingBriefAnswers("Ship a reliable release", context)).toEqual(["done-looks-like"]);
});

test("parseBrief reads labelled sections and the readback lists every field", () => {
  expect(parseBrief("Ship a reliable release", COMPLETE_CONTEXT)["expected-output"])
    .toBe("A reviewed checklist document in the room knowledge base.");
  const readback = briefReadback("Ship a reliable release", COMPLETE_CONTEXT);
  expect(readback).toContain("1. Goal: Ship a reliable release");
  expect(readback).toContain("3. Expected output: A reviewed checklist document");
  expect(readback).toContain("6. Done looks like: Every release step has an owner and a check.");
});

test("the collection protocol asks one question at a time and waits for confirmation", () => {
  expect(BRIEF_COLLECTION_STEPS[0]).toContain("one targeted question at a time");
  expect(BRIEF_COLLECTION_STEPS.at(-1)).toContain("explicit confirmation");
});
