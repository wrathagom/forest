type Block = { type?: unknown; text?: unknown; name?: unknown };

/**
 * Readable text for one stored transcript message. The vault stores the raw
 * JSONL record; content is a string or an array of blocks. Tool results are
 * dropped (noise, and the least trustworthy text); tool calls become a marker.
 */
export function messageText(content: string): string {
  if (!content) return "";
  let rec: unknown;
  try {
    rec = JSON.parse(content);
  } catch {
    return content;
  }
  const c = (rec as { message?: { content?: unknown } } | null)?.message?.content ?? rec;
  if (typeof c === "string") return c;
  if (!Array.isArray(c)) return "";
  const parts: string[] = [];
  for (const b of c as Block[]) {
    if (b?.type === "text" && typeof b.text === "string") parts.push(b.text);
    else if (b?.type === "tool_use" && typeof b.name === "string") parts.push(`[tool: ${b.name}]`);
  }
  return parts.join("\n");
}

export function capText(text: string, max: number): string {
  return text.length <= max ? text : `${text.slice(0, max)}\n…[truncated ${text.length - max} chars]`;
}

/** Keep the newest messages whose combined text fits in `maxChars`. */
export function fitMessages<T extends { text: string }>(msgs: T[], maxChars: number): T[] {
  const out: T[] = [];
  let used = 0;
  for (let i = msgs.length - 1; i >= 0; i--) {
    used += msgs[i]!.text.length;
    if (used > maxChars) break;
    out.unshift(msgs[i]!);
  }
  return out;
}
