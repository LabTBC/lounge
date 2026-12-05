export const knowledgeFields = "id, title, keywords, body, updated_by, updated_at";
export const knowledgeSummaryFields = "id, title, keywords, updated_by, updated_at";
export const knowledgePageSize = 20;
export type KnowledgeSummary = { id: string; title: string; keywords: string; updated_by: string; updated_at: string };
export type KnowledgeEntry = KnowledgeSummary & { body: string };

export function normalizeKnowledgeText(value: string) {
  return value.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();
}

export function knowledgeTerms(query: string) {
  const text = normalizeKnowledgeText(query).trim();
  return text ? [...new Set(text.split(/\s+/u))] : [];
}

// The scope clause is a fixed server predicate. Room IDs and query terms are bound separately.
export function knowledgeSearch(terms: string[], scope = "1") {
  const matches = terms.map(() => "AND instr(search_text, ?) > 0").join(" ");
  return `SELECT ${knowledgeSummaryFields} FROM room_knowledge WHERE room = ? AND ${scope} ${matches}
    ORDER BY updated_at DESC, id LIMIT ${knowledgePageSize + 1}`;
}
