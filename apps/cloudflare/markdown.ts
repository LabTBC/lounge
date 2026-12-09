// Minimal, escape-first markdown renderer for task stories. Block support:
// headings (# to ######), bullet lists (-, *, +), ordered lists (1. or 1)),
// fenced code blocks (```), GFM pipe tables, and paragraphs (blank-line
// separated, single newlines become <br>). Inline
// support: [text](url) links, ![alt](url) images, **bold**, and `code`. Raw HTML never passes
// through: every fragment is escaped before tags are added, and link targets
// must be http(s), mailto, or site-relative — everything else renders as
// plain text. Images use only http(s) or site-relative URLs and become
// clickable previews; callers opt into image loading with a narrow CSP.
const esc = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

const safeUrl = (url: string) => /^(https?:\/\/|mailto:|\/(?![\\/]))/i.test(url) ? url : null;
const safeImageUrl = (url: string) => /^(https?:\/\/|\/(?![\\/]))/i.test(url) ? url : null;

function inline(text: string) {
  // Lift code spans out first so link and bold patterns never touch their contents.
  const codes: string[] = [];
  let work = text.replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  work = work.replace(/!\[([^\]]*)\]\(([^)\s]+)\)/g, (_match: string, alt: string, url: string) => {
    const src = safeImageUrl(url);
    if (!src) return alt;
    const label = alt ? `Open image: ${alt}` : "Open image";
    return `<a class="markdown-image-link" href="${src}" target="_blank" rel="noopener noreferrer" aria-label="${label}">`
      + `<img class="markdown-image" src="${src}" alt="${alt}" loading="lazy" decoding="async"></a>`;
  });
  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (_match: string, label: string, url: string) => {
    const href = safeUrl(url);
    if (!href) return label;
    return /^https?:\/\//i.test(href)
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : `<a href="${href}">${label}</a>`;
  });
  work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
  // biome-ignore lint/suspicious/noControlCharactersInRegex: internal code-span sentinel, never present in user input
  return work.replace(/\u0000(\d+)\u0000/g, (_, index: string) => `<code>${codes[Number(index)]}</code>`);
}

export function markdownHtml(source: string) {
  const lines = source.replace(/\r\n?/g, "\n").split("\n");
  const blocks: string[] = [];
  let paragraph: string[] = [];
  const flush = () => {
    if (paragraph.length) blocks.push(`<p>${paragraph.map(inline).join("<br>")}</p>`);
    paragraph = [];
  };
  let index = 0;
  let fenceOpen = false;
  let fenceLines: string[] = [];
  while (index < lines.length) {
    const rawLine = lines[index];
    const line = rawLine.trim();
    if (fenceOpen) {
      if (/^```/.test(line)) {
        fenceOpen = false;
        blocks.push(`<pre><code>${fenceLines.join("\n")}</code></pre>`);
        fenceLines = [];
      } else {
        fenceLines.push(esc(rawLine));
      }
      index++;
      continue;
    }
    if (!line) {
      flush();
      index++;
      continue;
    }
    if (/^```/.test(line)) {
      flush();
      fenceOpen = true;
      index++;
      continue;
    }
    const heading = /^(#{1,6})\s+(.+)$/.exec(line);
    if (heading) {
      flush();
      const level = Math.min(heading[1].length + 1, 5);
      blocks.push(`<h${level}>${inline(esc(heading[2]))}</h${level}>`);
      index++;
      continue;
    }
    const table = tableBlock(lines, index);
    if (table) {
      flush();
      const [next, rows] = table;
      const cells = (row: string, tag: "th" | "td") =>
        `<tr>${row.slice(1, -1).split("|").map(cell => `<${tag}>${inline(esc(cell.trim()))}</${tag}>`).join("")}</tr>`;
      const [head, ...body] = rows;
      blocks.push(`<table><thead>${cells(head, "th")}</thead>${
        body.length ? `<tbody>${body.map(row => cells(row, "td")).join("")}</tbody>` : ""}</table>`);
      index = next;
      continue;
    }
    const bullet = /^[-*+]\s+(.+)$/.exec(line);
    if (bullet) {
      flush();
      const items = [`<li>${inline(esc(bullet[1]))}</li>`];
      index++;
      while (index < lines.length) {
        const item = /^[-*+]\s+(.+)$/.exec(lines[index].trim());
        if (!item) break;
        items.push(`<li>${inline(esc(item[1]))}</li>`);
        index++;
      }
      blocks.push(`<ul>${items.join("")}</ul>`);
      continue;
    }
    const ordered = /^\d{1,9}[.)]\s+(.+)$/.exec(line);
    if (ordered) {
      flush();
      const items = [`<li>${inline(esc(ordered[1]))}</li>`];
      index++;
      while (index < lines.length) {
        const item = /^\d{1,9}[.)]\s+(.+)$/.exec(lines[index].trim());
        if (!item) break;
        items.push(`<li>${inline(esc(item[1]))}</li>`);
        index++;
      }
      blocks.push(`<ol>${items.join("")}</ol>`);
      continue;
    }
    paragraph.push(esc(line));
    index++;
  }
  flush();
  return blocks.join("");
}

// A GFM pipe table: consecutive |...| lines whose second row is a separator
// like |---|---|. Returns the index after the table and its raw rows.
function tableBlock(lines: string[], start: number): [number, string[]] | null {
  const isRow = (line: string) => {
    const trimmed = line.trim();
    return trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length >= 3;
  };
  const separator = (line: string) => {
    const cells = line.trim().slice(1, -1).split("|").map(cell => cell.trim());
    return cells.length > 0 && cells.every(cell => /^:?-+:?$/.test(cell));
  };
  if (start + 1 >= lines.length || !isRow(lines[start]) || !separator(lines[start + 1])) return null;
  const rows: string[] = [lines[start].trim()];
  let index = start + 2;
  while (index < lines.length && isRow(lines[index])) {
    rows.push(lines[index].trim());
    index++;
  }
  return [index, rows];
}
