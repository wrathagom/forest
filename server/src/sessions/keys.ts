import type { MenuQuestion } from "./waiting";

export const KEY_ENTER = "\r";
export const KEY_RIGHT = "\x1b[C";

/**
 * Make reply text safe to type into a TUI: it can only ever be message text.
 * Drops escape sequences and C0/C1 control characters (ESC, Ctrl-C, Ctrl-D, …)
 * and DEL; normalises CR/CRLF to LF, which Claude Code reads as Ctrl+J (newline);
 * turns tabs into spaces.
 */
export function sanitizeReplyText(text: string): string {
  return text
    .replace(/\x1b\[[0-9;?]*[ -\/]*[@-~]/g, "") // CSI sequences (arrows, etc.)
    .replace(/\r\n?/g, "\n")
    .replace(/\t/g, " ")
    .replace(/[\x00-\x09\x0b-\x1f\x7f\u0080-\u009f]/g, "")
    .trim();
}

/**
 * Claude Code treats a large burst of input as a paste: the first ~1KB of a long
 * reply became a "[Pasted text]" block and only the rest read as the person's own
 * words, so the session thought the message arrived cut off. Typing in pieces this
 * size, a short pause apart, keeps all of it ordinary typing (verified against
 * Claude Code v2.1.310).
 */
export const TYPE_CHUNK_CHARS = 256;
export const TYPE_CHUNK_DELAY_MS = 20;

/** Split text into pieces of at most `size` code points, so an emoji is never cut in half. */
export function typingChunks(text: string, size: number): string[] {
  const points = Array.from(text);
  const out: string[] = [];
  for (let i = 0; i < points.length; i += size) out.push(points.slice(i, i + size).join(""));
  return out;
}

/**
 * Claude Code's input box runs a line starting with `!` as a shell command, `/`
 * as a slash command and `#` as a memory note, whatever the permission mode.
 */
export const COMMAND_PREFIX_ERROR = "replies can't start with '!', '/' or '#' — those run shell, slash or memory commands";
export function startsWithCommand(text: string): boolean {
  return /^[!\/#]/.test(text);
}

export type MenuAnswers = Record<string, string | string[]>;

/**
 * The PTY writes that answer an AskUserQuestion menu (verified against Claude
 * Code v2.1.302 — see the MCP plan's spike results):
 *  - single-select: the option's 1-based digit; free text is digit N+1
 *    ("Type something"), the text, Enter.
 *  - multi-select: a digit per option (toggles), then Right to the review tab.
 *  - more than one question, or any multi-select: a final Enter on the review
 *    tab ("Submit answers" is focused). A lone single-select submits itself.
 */
export function menuKeySequence(questions: MenuQuestion[], answers: MenuAnswers): string[] {
  if (questions.length === 0) throw new Error("no menu questions are pending");
  const keys: string[] = [];
  for (const q of questions) {
    const ans = answers[q.question];
    if (ans === undefined) throw new Error(`missing an answer for "${q.question}"`);
    const list = Array.isArray(ans) ? ans : [ans];
    const indexOf = (label: string): number => {
      const exact = q.options.indexOf(label);
      if (exact >= 0) return exact;
      const want = label.trim().toLowerCase();
      return q.options.findIndex((o) => o.toLowerCase() === want);
    };
    if (!q.multiSelect) {
      if (list.length !== 1) throw new Error(`"${q.question}" takes exactly one answer`);
      const label = list[0]!;
      const i = indexOf(label);
      if (i >= 0) {
        keys.push(String(i + 1));
      } else {
        const text = sanitizeReplyText(label).replace(/\n+/g, " ");
        if (!text) throw new Error(`empty answer for "${q.question}"`);
        if (startsWithCommand(text)) throw new Error(`"${q.question}": ${COMMAND_PREFIX_ERROR}`);
        keys.push(String(q.options.length + 1), text, KEY_ENTER);
      }
    } else {
      if (list.length === 0) throw new Error(`pick at least one option for "${q.question}"`);
      const seen = new Set<number>();
      for (const label of list) {
        const i = indexOf(label);
        if (i < 0) {
          throw new Error(`"${label}" is not an option for "${q.question}" (free text isn't supported for multi-select)`);
        }
        if (!seen.has(i)) {
          seen.add(i);
          keys.push(String(i + 1));
        }
      }
      keys.push(KEY_RIGHT);
    }
  }
  if (questions.length > 1 || questions.some((q) => q.multiSelect)) keys.push(KEY_ENTER);
  return keys;
}
