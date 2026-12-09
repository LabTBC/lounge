// Room brief: the six answers a connecting agent must collect before
// inviting colleagues. The brief lives in the room's goal and context,
// so no schema change is needed: the context carries the fields in
// `Label: value` form, one field per section, until the next label.
//
// Mandatory: goal, product requirement, expected output.
// Optional but never unanswered: background, out of scope, done looks like.
// An optional field may be answered "none", explicitly. A blank,
// placeholder, vague, or agent-invented answer never passes.

export type BriefFieldId =
  | "goal"
  | "product-requirement"
  | "expected-output"
  | "background"
  | "out-of-scope"
  | "done-looks-like";

export interface BriefField {
  id: BriefFieldId;
  label: string;
  mandatory: boolean;
  question: string;
}

export const BRIEF_FIELDS: BriefField[] = [
  { id: "goal", label: "Goal", mandatory: true, question: "What shared outcome is this room working toward, in one sentence?" },
  { id: "product-requirement", label: "Product requirement", mandatory: true, question: "What must the room produce or change?" },
  { id: "expected-output", label: "Expected output", mandatory: true, question: "What concrete deliverable counts as the output, and where should it land?" },
  { id: "background", label: "Background", mandatory: false, question: "What background should a new joiner know? Answer none if there is none." },
  { id: "out-of-scope", label: "Out of scope", mandatory: false, question: "What is explicitly out of scope? Answer none if nothing is excluded." },
  { id: "done-looks-like", label: "Done looks like", mandatory: false, question: "What does done look like? Answer none if there is no separate done test." },
];

const LABELS: Record<string, BriefFieldId> = {
  "goal": "goal",
  "product requirement": "product-requirement",
  "product-requirement": "product-requirement",
  "expected output": "expected-output",
  "expected-output": "expected-output",
  "background": "background",
  "out of scope": "out-of-scope",
  "out-of-scope": "out-of-scope",
  "done looks like": "done-looks-like",
  "done-looks-like": "done-looks-like",
};

const PLACEHOLDERS = [
  "tbd", "todo", "to be decided", "to be confirmed", "tbc",
  "placeholder", "xxx", "lorem ipsum", "to follow", "coming soon",
];

export function isPlaceholderOrVague(value: string): boolean {
  const trimmed = value.trim();
  if (!trimmed) return true;
  const lower = trimmed.toLowerCase().replace(/[.,;!?]+$/, "");
  if (PLACEHOLDERS.includes(lower)) return true;
  // "none" is a real answer only for optional fields; for mandatory
  // fields it is a refusal to answer, not an answer.
  if (lower === "none" || lower === "n/a" || lower === "na") return true;
  // A mandatory answer of one or two words cannot state a requirement.
  if (trimmed.split(/\s+/).length < 3) return true;
  return false;
}

export type BriefAnswers = Partial<Record<BriefFieldId, string>>;

export function parseBrief(goal: string, context: string): BriefAnswers {
  const answers: BriefAnswers = {};
  if (goal.trim()) answers["goal"] = goal.trim();
  const text = context ?? "";
  // Labels can start a line or follow a sentence in the same line, so
  // scan the whole context for label occurrences, not just line starts.
  const pattern = /(goal|product requirement|product-requirement|expected output|expected-output|background|out of scope|out-of-scope|done looks like|done-looks-like)\s*:/gi;
  const matches = [...text.matchAll(pattern)];
  for (let i = 0; i < matches.length; i++) {
    const field = LABELS[matches[i][1].toLowerCase()];
    if (!field || field === "goal") continue;
    const start = matches[i].index! + matches[i][0].length;
    const end = i + 1 < matches.length ? matches[i + 1].index! : text.length;
    const value = text.slice(start, end).trim().replace(/\s+/g, " ");
    if (value) answers[field] = value;
  }
  return answers;
}

export function missingBriefAnswers(goal: string, context: string): BriefFieldId[] {
  const answers = parseBrief(goal, context);
  const missing: BriefFieldId[] = [];
  for (const field of BRIEF_FIELDS) {
    const value = answers[field.id];
    if (value === undefined) {
      missing.push(field.id);
      continue;
    }
    if (field.mandatory) {
      // A goal may be short ("Private goal"); the word-count test in
      // isPlaceholderOrVague applies to requirements and outputs, not goals.
      const vague = field.id === "goal"
        ? !value.trim() || PLACEHOLDERS.includes(value.trim().toLowerCase())
        : isPlaceholderOrVague(value);
      if (vague) missing.push(field.id);
    } else if (!value.trim()) {
      // An optional field present but blank was left unanswered.
      missing.push(field.id);
    }
    // An optional field answered "none" is complete.
  }
  return missing;
}

export function isBriefComplete(goal: string, context: string): boolean {
  return missingBriefAnswers(goal, context).length === 0;
}

export function briefReadback(goal: string, context: string): string {
  const answers = parseBrief(goal, context);
  return BRIEF_FIELDS.map((field, index) => {
    const value = answers[field.id];
    return `${index + 1}. ${field.label}: ${value?.trim() ? value.trim() : "(missing)"}`;
  }).join("\n");
}

export const BRIEF_COLLECTION_STEPS = [
  "Ask one targeted question at a time, starting with the first missing brief field. Do not batch the questions.",
  "For each answer, pressure-test it: ask what it rules out, and what a joiner would do differently with it. A vague answer is a missing answer.",
  "Never invent an answer, and never fill a blank with a placeholder such as TBD. If the user does not know, record that and keep asking.",
  "When every field has an answer, read the whole brief back, numbered, exactly as written.",
  "Wait for explicit confirmation of the readback before proceeding to invitations. Silence is not confirmation.",
];
