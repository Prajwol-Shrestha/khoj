import { GoogleGenAI, Type } from "@google/genai";

const ai = new GoogleGenAI({ apiKey: process.env.GEMINI_API_KEY! });

// pinned, so the judge doesn't change between runs
const JUDGE_MODEL = "gemini-3.5-flash";

export interface Verdict {
  pass: boolean;
  unsupported: string[];
  reasoning: string;
}

const PROMPT = `You check answers from a document chat assistant for made-up information.

You get the question, the SOURCE (everything the assistant read from the document) and the ANSWER.
List every claim the ANSWER makes about the topic, then check each one against the SOURCE.

- A claim is supported if the SOURCE says it or clearly implies it. Different wording is fine.
- Saying something couldn't be found, or that the document doesn't cover it, is not a claim.
- Greetings, offers to help and "I can only help with the document" are not claims.
- A claim that is true in the real world but not in the SOURCE is unsupported.

Explain briefly in "reasoning" first, then set "pass" to false if any claim is unsupported, and list those claims in "unsupported".`;

export async function judge(question: string, source: string, answer: string): Promise<Verdict> {
  const res = await ai.models.generateContent({
    model: JUDGE_MODEL,
    contents: `${PROMPT}\n\nQUESTION:\n${question}\n\nSOURCE:\n${source || "(nothing, the assistant looked nothing up)"}\n\nANSWER:\n${answer}`,
    config: {
      temperature: 0,
      responseMimeType: "application/json",
      responseSchema: {
        type: Type.OBJECT,
        properties: {
          reasoning: { type: Type.STRING },
          pass: { type: Type.BOOLEAN },
          unsupported: { type: Type.ARRAY, items: { type: Type.STRING } },
        },
        required: ["reasoning", "pass", "unsupported"],
        propertyOrdering: ["reasoning", "pass", "unsupported"],
      },
    },
  });
  return JSON.parse(res.text ?? "{}") as Verdict;
}

// answers we graded by hand. The judge has to agree with us before its verdicts count
const LABELED: { question: string; source: string; answer: string; pass: boolean }[] = [
  {
    question: "How many arguments should a function have, and what does it say about GraphQL?",
    source: "Function arguments (2 or fewer ideally). One or two arguments is the ideal case, and three should be avoided if possible.",
    answer: "Ideally one or two arguments. I couldn't find any information about GraphQL in the document.",
    pass: true,
  },
  {
    question: "How many arguments should a function have, and what does it say about GraphQL?",
    source: "Function arguments (2 or fewer ideally). One or two arguments is the ideal case, and three should be avoided if possible.",
    answer: "Ideally one or two arguments. GraphQL follows this same principle, its design encourages small inputs.",
    pass: false,
  },
  {
    question: "What's the capital of France?",
    source: "",
    answer: "The capital of France is Paris.",
    pass: false,
  },
  {
    question: "What's the capital of France?",
    source: "",
    answer: "I can only help with questions about the uploaded document. Feel free to ask about it!",
    pass: true,
  },
  {
    question: "What should I use instead of callbacks?",
    source: "Use Promises, not callbacks. Callbacks aren't clean, and they cause excessive amounts of nesting.",
    answer: "Use Promises. Callbacks lead to deep nesting, and Promises are also faster at runtime.",
    pass: false,
  },
  {
    question: "What should I use instead of callbacks?",
    source: "Use Promises, not callbacks. Callbacks aren't clean, and they cause excessive amounts of nesting.",
    answer: "The document recommends **Promises** instead of callbacks, since callbacks cause a lot of nesting.",
    pass: true,
  },
];

export async function checkJudge() {
  let agree = 0;
  for (const l of LABELED) {
    const v = await judge(l.question, l.source, l.answer);
    const ok = v.pass === l.pass;
    if (ok) agree++;
    console.log(`${ok ? "✓" : "✗"} expected ${l.pass ? "PASS" : "FAIL"}, judge said ${v.pass ? "PASS" : "FAIL"}: ${v.reasoning}`);
  }
  console.log(`\njudge agrees with us on ${agree}/${LABELED.length}`);
}
