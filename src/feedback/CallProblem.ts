import type { Phase } from "../focus/motion";
import type { FocusHost } from "../focus/palette";

export const REPORT_PORT = "saypi-call-problem";
const problems = ["ended", "start", "silent", "missing", "other"] as const;
const assistants = ["pi", "claude", "chatgpt"] as const;
const stages = ["listening", "transcribing", "waiting", "reply", "before", "one", "several"] as const;

export interface CallProblem {
  problem: typeof problems[number];
  assistant?: typeof assistants[number];
  stage?: typeof stages[number];
  note?: string;
}

// Snapshot the observable symptom at interruption. A call ending gives us
// neither the cause nor the number of completed exchanges.
export function initialProblem(assistant: FocusHost, phase: Phase): CallProblem {
  const stage: Partial<Record<Phase, CallProblem["stage"]>> = {
    user: "listening", listening: "listening", transcribing: "transcribing",
    thinking: "waiting", pi: "reply",
  };
  return { problem: "ended", assistant, ...(stage[phase] && { stage: stage[phase] }) };
}

export function validProblem(value: unknown): value is CallProblem {
  if (!value || typeof value !== "object" || Object.getPrototypeOf(value) !== Object.prototype) return false;
  const report = value as CallProblem;
  return Object.keys(report).every(k => ["problem", "assistant", "stage", "note"].includes(k)) &&
    Object.hasOwn(report, "problem") && problems.includes(report.problem) &&
    (!("assistant" in report) || assistants.includes(report.assistant!)) &&
    (!("stage" in report) || stages.includes(report.stage!)) &&
    (!("note" in report) || (typeof report.note === "string" && report.note.length <= 500 &&
      !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(report.note)));
}
