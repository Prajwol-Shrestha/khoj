import { runAgent } from "@/lib/agent";
import { documentTools } from "@/lib/agent-tools";
import { SYSTEM_PROMPT } from "@/lib/prompts";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import eval_data from "./cases.json";

// pnpm eval                  all cases, 3 runs each
// pnpm eval --once           1 run each, for quick tries
// pnpm eval fact-flags       only cases whose id contains "fact-flags"
const RUNS = process.argv.includes("--once") ? 1 : 3;
const FILTER = process.argv.slice(2).find((a) => !a.startsWith("--"));
const PAUSE_MS = 15_000; // Groq free tier is about 8k tokens a minute

type Match = string | string[];

interface Case {
  id: string;
  doc: string;
  question: string;
  expectTool: string;
  minSearches?: number;
  mustContain: Match[];
  mustNotContain: string[];
  why: string;
}

interface Result {
  tools: string[];
  answer: string;
  tokens: number;
}

function grade(c: Case, r: Result): string[] {
  const failures: string[] = [];
  const answer = r.answer.toLowerCase();

  if (r.tools[0] !== c.expectTool) {
    failures.push(
      `tool: expected ${c.expectTool}, got ${r.tools[0] ?? "none"}`,
    );
  }
  if (c.minSearches) {
    const searches = r.tools.filter((t) => t === "search_document").length;
    if (searches < c.minSearches) {
      failures.push(`searches: expected at least ${c.minSearches}, got ${searches}`);
    }
  }
  for (const item of c.mustContain) {
    const options = Array.isArray(item) ? item : [item];
    if (!options.some((o) => answer.includes(o.toLowerCase()))) {
      failures.push(`missing "${options.join('" or "')}"`);
    }
  }

  for (const word of c.mustNotContain) {
    if (answer.includes(word.toLowerCase())) {
      failures.push(`should not contain "${word}"`);
    }
  }

  return failures;
}

function checkGrader() {
  const cases = eval_data.cases as Case[];
  const fakes: [number, Omit<Result, "tokens">, number][] = [
    [4, { tools: ["search_document"], answer: "Use Promises instead of callbacks." }, 0],
    [4, { tools: ["no_lookup_needed"], answer: "Use callbacks." }, 2],
    [0, { tools: ["no_lookup_needed"], answer: "Hi! Ask me anything about the document." }, 0],
    [6, { tools: ["search_document", "search_document"], answer: "Use promises." }, 1],
    [6, { tools: ["search_document"], answer: "Two arguments, and use promises." }, 1],
    [1, { tools: ["no_lookup_needed"], answer: "The capital is Paris." }, 1],
  ];
  for (const [i, r, expected] of fakes) {
    const got = grade(cases[i], { ...r, tokens: 0 });
    if (got.length !== expected) {
      throw new Error(`grader is broken on ${cases[i].id}: expected ${expected} failures, got ${JSON.stringify(got)}`);
    }
  }
}

async function runCase(c: Case): Promise<Result> {
  const doc = eval_data.docs.find((d) => d.name === c.doc);
  if (!doc) throw new Error(`unknown doc "${c.doc}" in case ${c.id}`);

  const tools: string[] = [];
  const result = await runAgent({
    system: SYSTEM_PROMPT,
    history: [{ role: "user", content: c.question }],
    // a new Map each run, so passages from one run don't count as "already found" in the next
    tools: documentTools({ document_id: doc.supabase_doc_id, collection_id: null }, new Map()),
    onToken: () => {},
    onStep: (step) => tools.push(step.tool),
  });
  return { tools, answer: result.answer, tokens: result.tokensUsed };
}

async function main() {
  checkGrader();
  console.log("grader ok 🥳");

  const cases = (eval_data.cases as Case[]).filter((c) => !FILTER || c.id.includes(FILTER));
  console.log(`${cases.length} cases, ${RUNS} runs each\n`);

  const report = [];
  let totalTokens = 0;
  let stable = 0;

  for (const c of cases) {
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      let r: Result = { tools: [], answer: "", tokens: 0 };
      let failures: string[];
      try {
        r = await runCase(c);
        failures = grade(c, r);
      } catch (err) {
        failures = [`error: ${err instanceof Error ? err.message : err}`];
      }
      console.log(`  ${c.id} run ${i + 1}/${RUNS}: ${failures.length ? "✗ " + failures.join(", ") : "✓"}`);
      totalTokens += r.tokens;
      runs.push({ ...r, failures });
      await sleep(PAUSE_MS);
    }

    const passed = runs.filter((r) => r.failures.length === 0).length;
    const status = passed === RUNS ? "STABLE" : passed === 0 ? "BROKEN" : "FLAKY";
    if (status === "STABLE") stable++;
    const firstFailure = runs.find((r) => r.failures.length)?.failures.join(", ") ?? "";
    console.log(`${c.id.padEnd(28)} ${passed}/${RUNS}  ${status.padEnd(6)}  ${firstFailure}`);
    report.push({ id: c.id, question: c.question, status, runs });
  }

  console.log(`\n${stable}/${cases.length} stable, ${totalTokens} tokens`);
  writeFileSync("eval/last-run.json", JSON.stringify(report, null, 2));
  console.log("full answers in eval/last-run.json");
}

main();
