// The original /compact focus cap applies independently to each addition.
export const COMPACTION_INSTRUCTION_LIMIT = 600;

const additional = "The user asked summaries to keep in particular: ";

const builtIn = (wordLimit: string) => [
  "Summarize this conversation so it can continue without the original messages.",
  // Requests marked done or open: listed bare, a request already carried out read to the next reply as the task at hand.
  "Use these headings, leaving out any with nothing under it: Requests (each marked done or open), Decisions, Files and what changed, Commands and results, Findings, Still to do.",
  "Keep names, numbers, file paths and the user's preferences exactly as written.",
  "When an earlier summary is given, keep its points unless the conversation changed them.",
  `Write in the conversation's language, in short bullet points, at most about ${wordLimit}.`,
];

export const compactionInstructionPreview = {
  prompt: builtIn("{N} words, depending on the model's context").join(" "),
  additional: `${additional}…`,
};

export function compactionPrompt(words: number, instructions: string | undefined, focus: string | undefined) {
  const extra = instructions?.trim().slice(0, COMPACTION_INSTRUCTION_LIMIT);
  const oneTime = focus?.trim().slice(0, COMPACTION_INSTRUCTION_LIMIT);
  return [
    ...builtIn(`${words} words`),
    extra ? `${additional}${extra}` : "",
    oneTime ? `The user asked this summary to keep in particular: ${oneTime}` : "",
  ].filter(Boolean).join(" ");
}
