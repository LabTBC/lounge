// Minimal, escape-first markdown renderer for task stories. Block support:
// headings (# to ######), bullet lists (-, *, +), ordered lists (1. or 1)),
// and paragraphs (blank-line separated, single newlines become <br>). Inline
// support: [text](url) links, **bold**, and `code`. Raw HTML never passes
// through: every fragment is escaped before tags are added, and link targets
// must be http(s), mailto, or site-relative — everything else renders as
// plain text. No images: the worker CSP (default-src 'none') could not load
// them anyway.
const esc = (value: string) => value.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

const safeUrl = (url: string) => /^(https?:\/\/|mailto:|\/)/i.test(url) ? url : null;

function inline(text: string) {
  // Lift code spans out first so link and bold patterns never touch their contents.
  const codes: string[] = [];
  let work = text.replace(/`([^`]+)`/g, (_, code: string) => {
    codes.push(code);
    return `\u0000${codes.length - 1}\u0000`;
  });
  work = work.replace(/\[([^\]]+)\]\(([^)\s]+)\)/g, (match: string, label: string, url: string) => {
    const href = safeUrl(url);
    if (!href) return label;
    return /^https?:\/\//i.test(href)
      ? `<a href="${href}" target="_blank" rel="noopener noreferrer">${label}</a>`
      : `<a href="${href}">${label}</a>`;
  });
  work = work.replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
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
  while (index < lines.length) {
    const line = lines[index].trim();
    if (!line) {
      flush();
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
