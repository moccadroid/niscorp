import type { OutputTransport, ResponseMode } from './resolve';
import type { Question } from '../types';

export const RESPOND_DESCRIPTION =
  'Finish the task. Call this EXACTLY ONCE, ALONE in its own turn, with your final envelope: ' +
  '{ response?: string (human-facing text), data (the payload), reasoning?: string (why) }. ' +
  'Calling this ends the run.';

// What an adapter puts in place of what its provider's API has no form for.
export const laterSystemMessage = (content: string): string => `<system-reminder>\n${content}\n</system-reminder>`;
export const EMPTY_USER_MESSAGE = '(empty message)';
export const unparsedArguments = (args: string): Record<string, unknown> => ({ INVALID_JSON: args });

export type ProtocolSpec = {
  transport: OutputTransport;
  responseMode: ResponseMode;
  hasData: boolean;
  hasTools: boolean;
  injectSchemaDoc: boolean;
};

const EMIT_WITH_TOOLS = (shape: string, note: string): string =>
  `FINISH PROTOCOL: Use your tools as needed. To finish, your ENTIRE final message must be ONLY the JSON envelope ${shape} — raw JSON, no prose around it, no code fences.${note} A message without tool calls is treated as your final envelope.`;

const EMIT_TOOLLESS = (shape: string, note: string): string =>
  `FINISH PROTOCOL: Your ENTIRE final message must be ONLY the JSON envelope ${shape} — raw JSON, no prose around it, no code fences.${note}`;

const NATIVE = (shape: string, note: string): string =>
  `FINISH PROTOCOL: To finish, reply with no tool calls; your reply is the JSON envelope ${shape}.${note}`;

const RESPOND = (shape: string, note: string): string =>
  `FINISH PROTOCOL: To finish, call the \`respond\` tool ALONE in its own turn with the envelope ${shape} as its arguments — or reply with ONLY that JSON envelope as your entire message.${note}`;

// Key order matters: a model writes JSON in the order it is shown, so `reasoning` comes
// first, before the answer it explains.
const envelopeShape = (spec: ProtocolSpec): string => {
  if (!spec.hasData) return '{ "reasoning"?: string, "response": string }';
  return spec.responseMode === 'required'
    ? '{ "reasoning"?: string, "response": string, "data": <the payload> }'
    : '{ "reasoning"?: string, "response"?: string, "data": <the payload> }';
};

export const finishProtocol = (spec: ProtocolSpec): string => {
  const shape = envelopeShape(spec);
  const note = spec.hasData && spec.injectSchemaDoc ? ' `data` must match the OUTPUT SCHEMA above.' : '';
  switch (spec.transport) {
    case 'emit':
      return spec.hasTools ? EMIT_WITH_TOOLS(shape, note) : EMIT_TOOLLESS(shape, note);
    case 'native':
      return NATIVE(shape, note);
    case 'respond':
      return RESPOND(shape, note);
  }
};

// The caller replaces `{issues}` with the evidence.
const RESPOND_TERMINATION =
  'You did not finish. Either call the `respond` tool with your final envelope ({ response?, data, reasoning? }), or reply with ONLY that JSON envelope as your entire message — no surrounding prose.';

const RESPOND_INVALID =
  'Your output was invalid: {issues}. Either call `respond`, or reply with ONLY the corrected JSON envelope — no prose.';

const CONTENT_TERMINATION =
  'You did not finish. Reply with ONLY the JSON envelope ({ response?, data, reasoning? }) as your entire message — no surrounding prose, no code fences.';

const CONTENT_INVALID =
  'Your output was invalid: {issues}. Reply with ONLY the corrected JSON envelope as your entire message.';

export const corrections = (transport: OutputTransport): { termination: string; invalidOutput: string } =>
  transport === 'respond'
    ? { termination: RESPOND_TERMINATION, invalidOutput: RESPOND_INVALID }
    : { termination: CONTENT_TERMINATION, invalidOutput: CONTENT_INVALID };

export const bareSchemaPrompt = (jsonSchema: string): string =>
  `OUTPUT SCHEMA: your final reply must be ONLY a JSON value matching this schema — raw JSON, no prose, no code fences:\n${jsonSchema}`;

export const bareSchemaCorrection = (issues: string): string =>
  `Your output was invalid: ${issues}. Reply with ONLY the corrected JSON value matching the OUTPUT SCHEMA.`;

export const decisionEmulationPrompt = (state: string): string =>
  `Answer every field of the OUTPUT SCHEMA about the STATE below. Each field's description is the question and lists everything you may answer with.\nSTATE:\n${state}`;

export const decisionImageLabel = (id: string): string => `Image ${id}:`;

export const decisionQuestionDescription = (question: Question): string => {
  if (question.type === 'choice') return `${question.instructions} Options: ${JSON.stringify(question.criteria)}`;
  if (question.type === 'score') {
    return `${question.instructions} Answer with the index of the level that fits. Levels, lowest first: ${JSON.stringify(question.criteria)}`;
  }
  return question.criteria === undefined
    ? question.instructions
    : `${question.instructions} Meaning: ${JSON.stringify(question.criteria)}`;
};
