/**
 * What fills a request's prompt, part by part, for the context meter. Every number is the same
 * estimate the budget counts with (./budget), so the parts agree with how the harness fits a request. The meter
 * shows them as shares of the total the runtime reported, labeled estimated; the runtime does not count by part.
 */
import { messageTokens } from "./budget";
import { fileContentsOf } from "./untrusted";
import type { Message } from "./vendor/llm/schema";
import { estimateText, IMAGE_TOKENS } from "../lib/token-estimate";
import type { ContextSection } from "../lib/types";

export type Breakdown = Partial<Record<ContextSection, number>>;

/** The system prompt's parts, as the request builds them. Text that is empty adds nothing. */
export interface SystemParts {
  system: string;
  instructions?: string;
  skills?: string;
  project?: string;
}

const imagesIn = (message: Message) => message.content.reduce((count, part) => {
  if (part.type === "media") return count + 1;
  if (part.type === "tool-result" && part.result.type === "content") {
    return count + part.result.value.filter((item) => item.type === "file" && item.mime.startsWith("image/")).length;
  }
  return count;
}, 0);

/**
 * The parts of a request: its system prompt, tool definitions (`tools`, in tokens) and its messages. Messages before
 * `from` are the conversation, with `summary` (when there is one) counted on its own and images as attachments;
 * from `from` on, they are this reply's tool calls and results. `reply` is the answer's text so far.
 */
export function breakdownOf(parts: SystemParts, tools: number, history: readonly Message[], from: number, summary?: Message, reply?: string | Message, estimates?: { text: typeof estimateText; images: number }): Breakdown {
  const text = estimates?.text ?? estimateText;
  const result: Breakdown = {
    system: text(parts.system),
    instructions: text(parts.instructions ?? ""),
    skills: text(parts.skills ?? ""),
    project: text(parts.project ?? ""),
    tools,
    files: 0,
    attachments: 0,
    conversation: 0,
    toolResults: 0,
    summary: 0,
    reply: typeof reply === "string" ? text(reply) : 0,
  };
  history.forEach((message, index) => {
    const tokens = messageTokens(message, text);
    if (message === reply) result.reply! += tokens;
    else if (message === summary) result.summary! += tokens;
    else {
      const images = imagesIn(message) * IMAGE_TOKENS;
      const files = Math.min(tokens - images, fileContentsOf(message).reduce((sum, content) => sum + text(content), 0));
      result.files! += files;
      result.attachments! += images;
      result[index >= from ? "toolResults" : "conversation"]! += tokens - images - files;
    }
  });
  if (estimates) result.attachments = estimates.images;
  // Parts with nothing in them are left out, so the meter lists only what is there.
  return Object.fromEntries(Object.entries(result).filter(([, value]) => value && value > 0)) as Breakdown;
}
