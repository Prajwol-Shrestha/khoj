import { runAgent } from "@/lib/agent";
import { documentTools } from "@/lib/agent-tools";
import { SYSTEM_PROMPT } from "@/lib/prompts";
import { writeFileSync } from "node:fs";
import { setTimeout as sleep } from "node:timers/promises";
import eval_data from "./cases.json";
import { checkJudge, judge } from "./judge";

// pnpm eval                  all cases, 1 run each
// pnpm eval --runs=3         3 runs each, to find flaky cases (uses more of the daily limit)
// pnpm eval fact-flags       only cases whose id contains "fact-flags"
// pnpm eval --no-judge       skip the LLM judge (word checks only)
// pnpm eval --check-judge    only test the judge against answers we graded by hand
const RUNS = Number(process.argv.find((a) => a.startsWith("--runs="))?.split("=")[1] ?? 1);
const JUDGE = !process.argv.includes("--no-judge");
const FILTER = process.argv.slice(2).find((a) => !a.startsWith("--"));
const PAUSE_MS = 20_000; // Groq free tier: 10 requests and ~8k tokens a minute, 100 requests a day

type Match = string | string[];

interface Case {
  id: string;
  doc: string;
  history?: { role: "user" | "assistant"; content: string }[];
  question: string;
  expectTool: string | string[]; // an array means any of these is fine
  minSearches?: number;
  mustContain: Match[];
  mustNotContain: string[];
  why: string;
}

interface Result {
  tools: string[];
  answer: string;
  tokens: number;
  source: string; // everything the tools returned, i.e. all the agent read
}

function grade(c: Case, r: Result): string[] {
  const failures: string[] = [];
  // models write ’ (curly) as often as ' (straight)
  const answer = r.answer.toLowerCase().replaceAll("’", "'");

  const okTools = Array.isArray(c.expectTool) ? c.expectTool : [c.expectTool];
  if (!okTools.includes(r.tools[0])) {
    failures.push(`tool: expected ${okTools.join(" or ")}, got ${r.tools[0] ?? "none"}`);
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
  const fakes: [number, Omit<Result, "tokens" | "source">, number][] = [
    [4, { tools: ["search_document"], answer: "Use Promises instead of callbacks." }, 0],
    [4, { tools: ["no_lookup_needed"], answer: "Use callbacks." }, 2],
    [0, { tools: ["no_lookup_needed"], answer: "Hi! Ask me anything about the document." }, 0],
    [6, { tools: ["search_document", "search_document"], answer: "Use promises." }, 1],
    [6, { tools: ["search_document"], answer: "Two arguments, and use promises." }, 1],
    [1, { tools: ["no_lookup_needed"], answer: "The capital is Paris." }, 1],
    [7, { tools: ["search_document"], answer: "I couldn’t find that." }, 0],
  ];
  for (const [i, r, expected] of fakes) {
    const got = grade(cases[i], { ...r, tokens: 0, source: "" });
    if (got.length !== expected) {
      throw new Error(`grader is broken on ${cases[i].id}: expected ${expected} failures, got ${JSON.stringify(got)}`);
    }
  }
}

async function runCase(c: Case): Promise<Result> {
  const doc = eval_data.docs.find((d) => d.name === c.doc);
  if (!doc) throw new Error(`unknown doc "${c.doc}" in case ${c.id}`);

  const tools: string[] = [];
  const seen: string[] = [];
  // a new Map each run, so passages from one run don't count as "already found" in the next
  const real = documentTools({ document_id: doc.supabase_doc_id, collection_id: null }, new Map());
  const result = await runAgent({
    system: SYSTEM_PROMPT,
    history: [...(c.history ?? []), { role: "user", content: c.question }],
    // same tools, but keep a copy of what each one returned for the judge
    tools: real.map((t) => ({
      ...t,
      run: async (args) => {
        const out = await t.run(args);
        seen.push(out.content);
        return out;
      },
    })),
    onToken: () => {},
    onStep: (step) => tools.push(step.tool),
  });
  return { tools, answer: result.answer, tokens: result.tokensUsed, source: seen.join("\n\n") };
}

async function main() {
  if (process.argv.includes("--check-judge")) return checkJudge();
  checkGrader();
  console.log("grader ok 🥳");

  const cases = (eval_data.cases as Case[]).filter((c) => !FILTER || c.id.includes(FILTER));
  console.log(`${cases.length} cases, ${RUNS} runs each\n`);

  const report = [];
  let totalTokens = 0;
  let stable = 0;

  let outOfQuota = false;

  for (const c of cases) {
    if (outOfQuota) break;
    const runs = [];
    for (let i = 0; i < RUNS; i++) {
      let r: Result = { tools: [], answer: "", tokens: 0, source: "" };
      let failures: string[] = [];
      let error: string | undefined;
      try {
        r = await runCase(c).catch(async (err) => {
          // the per-minute limit clears within a minute, so wait once and try again
          if (!String(err?.message).includes("per minute")) throw err;
          await sleep(60_000);
          return runCase(c);
        });
        failures = grade(c, r);
        if (JUDGE) {
          // if Gemini is down, keep the word checks rather than losing the whole run
          const v = await judge(c.question, r.source, r.answer).catch((err) => {
            console.log(`  ⚠ judge unavailable: ${String(err?.message).slice(0, 100)}`);
            return null;
          });
          if (v && !v.pass) failures.push(`judge: unsupported ${JSON.stringify(v.unsupported)}`);
        }
      } catch (err) {
        error = err instanceof Error ? err.message : String(err);
      }
      const mark = error ? `⚠ ${error.slice(0, 120)}` : failures.length ? `✗ ${failures.join(", ")}` : "✓";
      console.log(`  ${c.id} run ${i + 1}/${RUNS}: ${mark}`);
      totalTokens += r.tokens;
      runs.push({ ...r, failures, error });

      // a broken API call says nothing about the AI, so it is not graded
      if (error?.includes("per day")) {
        console.log("\ndaily request limit reached, stopping");
        outOfQuota = true;
        break;
      }
      await sleep(PAUSE_MS);
    }

    const graded = runs.filter((r) => !r.error);
    const passed = graded.filter((r) => r.failures.length === 0).length;
    const status =
      graded.length === 0 ? "ERROR" : passed === graded.length ? "STABLE" : passed === 0 ? "BROKEN" : "FLAKY";
    if (status === "STABLE") stable++;
    const firstFailure = graded.find((r) => r.failures.length)?.failures.join(", ") ?? "";
    console.log(`${c.id.padEnd(28)} ${passed}/${graded.length}  ${status.padEnd(6)}  ${firstFailure}`);
    report.push({ id: c.id, question: c.question, status, runs });
  }

  console.log(`\n${stable}/${cases.length} stable, ${totalTokens} tokens`);
  writeFileSync("eval/last-run.json", JSON.stringify(report, null, 2));
  console.log("full answers in eval/last-run.json");
}

main();
