const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const os = require("node:os");
const crypto = require("node:crypto");
const { spawn } = require("node:child_process");
const JSZip = require("jszip");
const { Pool } = require("pg");
require("dotenv").config({ path: path.join(__dirname, ".env") });

const ROOT = __dirname;
const SAMPLE = path.join(ROOT, "sample");
const PORT = Number(process.env.PORT || 4173);
const TAVUS_API_URL = "https://tavusapi.com/v2/conversations";
const MAX_UPLOAD_BYTES = 3 * 1024 * 1024;
const MAIN_SOURCE = "loan-main.cbl";
const COPYBOOK = "loan.cpy";
const BUGGY_LINE = "COMPUTE INTEREST-AMOUNT = LOAN-BALANCE * INTEREST-RATE";
const DATATYPE_MAIN_SOURCE = "datatype-loan.cbl";
const DATATYPE_COPYBOOK = "datatype-loan.cpy";
const DATATYPE_BUG_BLOCK = "    MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE\n    MOVE RAW-RATE-INPUT TO INTEREST-RATE";
const COBOL_COMPILER = process.env.COBC_PATH || "cobc";
const COBOL_COMPILER_DIR = process.env.COBC_PATH ? path.dirname(COBOL_COMPILER) : "";
const DEFAULT_HF_COBOL_REPO = "Fsoft-AIC/COBOL-Coder-7B-Instruct";
const DEFAULT_OLLAMA_MODEL = "sammcj/qwen2.5-cobol-coder-7b-instruct";
const DEFAULT_OLLAMA_BASE_URL = "http://127.0.0.1:11434/v1";
const MODEL_TIMEOUT_MS = Number(process.env.LOCAL_MODEL_TIMEOUT_MS || 45000);
const runtimeModelConfig = {
  localBaseUrl: process.env.LOCAL_MODEL_BASE_URL || "",
  localModel: process.env.LOCAL_MODEL_NAME || ""
};

function getCompilerEnvironment() {
  if (!COBOL_COMPILER_DIR || !path.isAbsolute(COBOL_COMPILER)) return {};
  const root = path.dirname(COBOL_COMPILER_DIR);
  return {
    PATH: `${COBOL_COMPILER_DIR}${path.delimiter}${process.env.PATH || ""}`,
    COB_CONFIG_DIR: process.env.COB_CONFIG_DIR || path.join(root, "config"),
    COB_CFLAGS: process.env.COB_CFLAGS || `-I"${path.join(root, "include")}"`,
    COB_LIB_PATH: process.env.COB_LIB_PATH || `-L:"${path.join(root, "lib")}"`,
    COB_LIBRARY_PATH: process.env.COB_LIBRARY_PATH || `/LIBPATH:"${path.join(root, "extras")}"`,
    COB_LIBS: process.env.COB_LIBS || "-lcob"
  };
}
const pool = process.env.DATABASE_URL ? new Pool({ connectionString: process.env.DATABASE_URL, connectionTimeoutMillis: 2500 }) : null;
const auditEvents = [];
const modelCache = new Map();
let databaseStatus = pool ? "not checked" : "not configured";
let activeFiles = new Map();
let activeMainSource = MAIN_SOURCE;
let activeProject = "sample-loan";
let activeName = "Sample Loan Processing";
let activeLabel = "sample/mock data";
let activeRules = readJson("rules.json");
let activeTests = readJson("tests.json");
let activeLoans = readJson("loans.json");
let activeLocalOnly = false;

const candidates = [
  {
    id: "divide-before-multiply",
    name: "Apply percentage divisor",
    description: "Divide the entered percentage by 100 in the interest calculation.",
    replacement: "COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE / 100"
  },
  {
    id: "multiply-by-fraction",
    name: "Use an explicit fraction",
    description: "Multiply by the percentage as a decimal fraction.",
    replacement: "COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * (INTEREST-RATE / 100)"
  },
  {
    id: "decimal-factor",
    name: "Use decimal factor",
    description: "Express the percentage conversion as a 0.01 factor.",
    replacement: "COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE * 0.01"
  }
];
let currentCandidates = [];
let currentCandidatesProjectId = null;
let currentCandidatesSource = null;

function readJson(name) {
  return JSON.parse(fs.readFileSync(path.join(SAMPLE, name), "utf8"));
}

function getSampleFiles() {
  return new Map([
    [MAIN_SOURCE, fs.readFileSync(path.join(SAMPLE, MAIN_SOURCE), "utf8")],
    [COPYBOOK, fs.readFileSync(path.join(SAMPLE, COPYBOOK), "utf8")]
  ]);
}

function getDatatypeDemoFiles() {
  return new Map([
    [DATATYPE_MAIN_SOURCE, fs.readFileSync(path.join(SAMPLE, DATATYPE_MAIN_SOURCE), "utf8").replace(/\r\n/g, "\n")],
    [DATATYPE_COPYBOOK, fs.readFileSync(path.join(SAMPLE, DATATYPE_COPYBOOK), "utf8").replace(/\r\n/g, "\n")]
  ]);
}

const demoDatatypeRules = [
  {
    id: "numeric-type-safety",
    name: "Convert PIC X text safely to numeric",
    text: "Parse alphanumeric input strings before moving or computing into PIC 9(7)V99 / PIC 9(2)V99 numeric fields.",
    mandatory: true
  },
  {
    id: "validate-non-numeric",
    name: "Guard against non-numeric input",
    text: "Detect invalid text records (like \"INVALID\") before arithmetic to prevent S0C7 data exceptions.",
    mandatory: true
  },
  {
    id: "preserve-decimal-precision",
    name: "Preserve decimal precision",
    text: "Keep cents and fractional percentage rates accurate when parsing decimal strings.",
    mandatory: false
  }
];

const demoDatatypeLoans = [
  { id: "LOAN-101", balance: "1000.00", rate: "5.00", note: "Text string with '.' moved into PIC 9(7)V99" },
  { id: "LOAN-102", balance: "2500.50", rate: "4.25", note: "Fractional text balance & rate in PIC X" },
  { id: "LOAN-103", balance: "INVALID", rate: "8.00", note: "Non-numeric text triggers S0C7 data exception" }
];

const demoDatatypeTests = [
  { id: "dt-standard", name: "Standard decimal text input", balance: "1000.00", rate: "5.00", expectedRate: "5.00", expectedInterest: "50.00" },
  { id: "dt-fractional", name: "Fractional balance & rate text", balance: "2500.50", rate: "4.25", expectedRate: "4.25", expectedInterest: "106.27" },
  { id: "dt-invalid", name: "Malformed non-numeric input", balance: "INVALID", rate: "8.00", expectedRate: "0.00", expectedInterest: "0.00" }
];

const demoDatatypeCandidates = [
  {
    id: "numval-guarded",
    name: "Validate with TEST-NUMVAL + NUMVAL",
    description: "Check numeric validity of PIC X inputs using FUNCTION TEST-NUMVAL before converting via FUNCTION NUMVAL.",
    replacement: [
      "    IF FUNCTION TEST-NUMVAL(RAW-BALANCE-INPUT) = 0 AND FUNCTION TEST-NUMVAL(RAW-RATE-INPUT) = 0",
      "        COMPUTE LOAN-BALANCE = FUNCTION NUMVAL(RAW-BALANCE-INPUT)",
      "        COMPUTE INTEREST-RATE = FUNCTION NUMVAL(RAW-RATE-INPUT)",
      "    ELSE",
      "        MOVE 0 TO LOAN-BALANCE INTEREST-RATE",
      "        MOVE \"BAD-INPUT\" TO INPUT-STATUS",
      "    END-IF"
    ].join("\n"),
    compile: { status: "Passed", output: "[Mock GnuCOBOL] Compiled datatype-loan.cbl cleanly (0 errors, 0 warnings)." },
    mockTests: [
      { id: "dt-standard", name: "Standard decimal text input", balance: "1000.00", rate: "5.00", expectedRate: "5.00", expectedInterest: "50.00", actual: "50.00", actualRate: "5.00", status: "Passed", output: "STATUS=TEXT-LOADED | RATE=05.00 | INTEREST=0000050.00" },
      { id: "dt-fractional", name: "Fractional balance & rate text", balance: "2500.50", rate: "4.25", expectedRate: "4.25", expectedInterest: "106.27", actual: "106.27", actualRate: "4.25", status: "Passed", output: "STATUS=TEXT-LOADED | RATE=04.25 | INTEREST=0000106.27" },
      { id: "dt-invalid", name: "Malformed non-numeric input", balance: "INVALID", rate: "8.00", expectedRate: "0.00", expectedInterest: "0.00", actual: "0.00", actualRate: "0.00", status: "Passed", output: "STATUS=BAD-INPUT | RATE=00.00 | INTEREST=0000000.00 (safe fallback)" }
    ],
    reviewNote: "[Mock AI Review] Best fix: safely bridges PIC X alphanumeric inputs to PIC 9(7)V99 numeric fields and prevents S0C7 crashes on malformed records."
  },
  {
    id: "numval-direct",
    name: "Direct FUNCTION NUMVAL only",
    description: "Convert PIC X inputs with FUNCTION NUMVAL without checking TEST-NUMVAL first.",
    replacement: [
      "    COMPUTE LOAN-BALANCE = FUNCTION NUMVAL(RAW-BALANCE-INPUT)",
      "    COMPUTE INTEREST-RATE = FUNCTION NUMVAL(RAW-RATE-INPUT)"
    ].join("\n"),
    compile: { status: "Passed", output: "[Mock GnuCOBOL] Compiled datatype-loan.cbl cleanly (0 errors)." },
    mockTests: [
      { id: "dt-standard", name: "Standard decimal text input", balance: "1000.00", rate: "5.00", expectedRate: "5.00", expectedInterest: "50.00", actual: "50.00", actualRate: "5.00", status: "Passed", output: "STATUS=TEXT-LOADED | RATE=05.00 | INTEREST=0000050.00" },
      { id: "dt-fractional", name: "Fractional balance & rate text", balance: "2500.50", rate: "4.25", expectedRate: "4.25", expectedInterest: "106.27", actual: "106.27", actualRate: "4.25", status: "Passed", output: "STATUS=TEXT-LOADED | RATE=04.25 | INTEREST=0000106.27" },
      { id: "dt-invalid", name: "Malformed non-numeric input", balance: "INVALID", rate: "8.00", expectedRate: "0.00", expectedInterest: "0.00", actual: "ABEND", actualRate: "ABEND", status: "Failed", output: "Runtime error: libcob: 'INVALID' not numeric in NUMVAL (S0C7 equivalent)" }
    ],
    reviewNote: "[Mock AI Review] Fixes decimal dot parsing for valid numbers, but crashes when non-numeric input reaches NUMVAL without TEST-NUMVAL."
  },
  {
    id: "inspect-spaces-only",
    name: "Replace spaces via INSPECT",
    description: "Pad spaces with zeroes before raw MOVE into numeric PIC 9(7)V99 (leaves decimal dot bug).",
    replacement: [
      "    INSPECT RAW-BALANCE-INPUT REPLACING ALL \" \" BY \"0\"",
      "    MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE",
      "    MOVE RAW-RATE-INPUT TO INTEREST-RATE"
    ].join("\n"),
    compile: { status: "Passed", output: "[Mock GnuCOBOL] Compiled with warning: alphanumeric MOVE to numeric PIC 9(7)V99." },
    mockTests: [
      { id: "dt-standard", name: "Standard decimal text input", balance: "1000.00", rate: "5.00", expectedRate: "5.00", expectedInterest: "50.00", actual: "5001.40", actualRate: "5.00", status: "Failed", output: "STATUS=TEXT-LOADED | Corrupted byte '.' (0x2E) treated as numeric digit" },
      { id: "dt-fractional", name: "Fractional balance & rate text", balance: "2500.50", rate: "4.25", expectedRate: "4.25", expectedInterest: "1062.91", actual: "1062.91", actualRate: "4.25", status: "Failed", output: "STATUS=TEXT-LOADED | Implied decimal V99 misaligned by literal '.'" },
      { id: "dt-invalid", name: "Malformed non-numeric input", balance: "INVALID", rate: "8.00", expectedRate: "0.00", expectedInterest: "0.00", actual: "ABEND", actualRate: "ABEND", status: "Failed", output: "Runtime S0C7 data exception on 'INVALID'" }
    ],
    reviewNote: "[Mock AI Review] Unsafe patch: raw alphanumeric MOVE still passes '.' and letters into a packed/zoned numeric field."
  }
];

function evaluateDatatypeRules(tests, rules) {
  return rules.map(rule => {
    const standardOk = tests[0]?.status === "Passed" && tests[1]?.status === "Passed";
    const invalidOk = tests[2]?.status === "Passed";
    let status = "Preserved";
    let evidence = "Verified on mock data-type regression cases.";
    if (rule.id === "numeric-type-safety") {
      status = standardOk ? "Preserved" : "Violated";
      evidence = standardOk
        ? "PIC X inputs parsed cleanly into PIC 9(7)V99 without byte corruption."
        : "Raw '.' character bytes corrupted implied-decimal PIC 9(7)V99 fields.";
    } else if (rule.id === "validate-non-numeric") {
      status = invalidOk ? "Preserved" : "Violated";
      evidence = invalidOk
        ? "Non-numeric input \"INVALID\" caught safely with TEST-NUMVAL fallback."
        : "Non-numeric input \"INVALID\" caused runtime S0C7 / libcob abend.";
    } else if (rule.id === "preserve-decimal-precision") {
      status = tests[1]?.status === "Passed" ? "Preserved" : "Violated";
      evidence = tests[1]?.status === "Passed"
        ? `Fractional case ${tests[1].expectedInterest} matched actual ${tests[1].actual}.`
        : `Precision lost: expected ${tests[1]?.expectedInterest}, got ${tests[1]?.actual}.`;
    } else {
      status = tests.every(t => t.status === "Passed") ? "Preserved" : "At risk";
      evidence = `${tests.filter(t => t.status === "Passed").length}/${tests.length} mock regression cases passed.`;
    }
    return { ...rule, status, evidence };
  });
}

function buildDatatypeStory(loan) {
  const isInvalid = loan.balance === "INVALID";
  const expectedInterest = loan.id === "LOAN-101" ? "50.00" : loan.id === "LOAN-102" ? "106.27" : "0.00 (safe reject)";
  const buggyOutput = isInvalid
    ? "CRASH · S0C7 / Data Exception"
    : loan.id === "LOAN-101"
      ? "5001.40 (Wrong! Expected 50.00)"
      : "1062.91 (Wrong! Expected 106.27)";
  const buggyExplain = isInvalid
    ? `When the old code runs MOVE "INVALID" TO LOAN-BALANCE, letters 'I','N','V' land inside a strict numeric PIC 9(7)V99 slot and crash the arithmetic engine.`
    : `Because "${loan.balance}" is PIC X(10) text containing an ASCII '.', moving it straight into PIC 9(7)V99 (implied decimal, no '.') misaligns every digit and turns '.' (0x2E) into garbage numeric bytes.`;

  return {
    loanId: loan.id,
    sampleLabel: "mock data-type bug demo",
    mode: "AI-Generated Story (Mock Demo)",
    executionStatus: isInvalid ? "Abend (S0C7 Data Exception)" : "Corrupted Numeric Output",
    aiNarrative: `Once upon a time in the 1980s batch ledger, ${DATATYPE_MAIN_SOURCE} accepted raw loan slips as plain text (PIC X). Instead of parsing the text into numbers, the old PARSE-AND-COMPUTE paragraph shoved the raw string directly into a strict numeric slot (PIC 9(7)V99) with a bare MOVE. For ${loan.id} ("${loan.balance}" at ${loan.rate}%), ${buggyExplain}`,
    flowchart: [
      {
        id: "flow-entry",
        step: "01",
        title: "Batch Job Starts",
        paragraph: "PROCEDURE DIVISION",
        status: "ok",
        dataTypeIn: "Batch Record",
        dataTypeOut: "Control Flow",
        codeLine: "PERFORM READ-RAW-INPUT",
        summary: "Main entry point dispatches the three legacy paragraphs in sequence.",
        storyDetail: `The COBOL program LEGACY-LOAN-BATCH wakes up for ${loan.id} and hands control to READ-RAW-INPUT.`
      },
      {
        id: "flow-read",
        step: "02",
        title: "Read Raw Text Input",
        paragraph: "READ-RAW-INPUT",
        status: "ok",
        dataTypeIn: `\"${loan.balance}\" / \"${loan.rate}\"`,
        dataTypeOut: "PIC X(10) & PIC X(6)",
        codeLine: "ACCEPT RAW-BALANCE-INPUT",
        summary: "Stores user input inside alphanumeric text buffers (PIC X).",
        storyDetail: `The front-desk clerk stores "${loan.balance}" inside RAW-BALANCE-INPUT (PIC X(10)) and "${loan.rate}" inside RAW-RATE-INPUT (PIC X(6)). To COBOL, PIC X treats digits, spaces, and '.' as raw text characters.`
      },
      {
        id: "flow-bug",
        step: "03",
        title: "Data-Type Collision!",
        paragraph: "PARSE-AND-COMPUTE",
        status: "bug",
        dataTypeIn: "PIC X(10) Alphanumeric",
        dataTypeOut: "PIC 9(7)V99 Numeric",
        codeLine: "MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE",
        summary: "BUG: Raw text string moved directly into implied-decimal numeric field without parsing.",
        storyDetail: buggyExplain
      },
      {
        id: "flow-output",
        step: "04",
        title: "Statement Printed",
        paragraph: "PRINT-STATEMENT",
        status: "warn",
        dataTypeIn: buggyOutput,
        dataTypeOut: "PIC Z,ZZZ,ZZ9.99",
        codeLine: "DISPLAY \"INTEREST=\" DISPLAY-INTEREST",
        summary: `Emits ${buggyOutput} instead of ${expectedInterest}.`,
        storyDetail: `PRINT-STATEMENT formats the corrupted numeric register and prints ${buggyOutput} on the statement, while the customer actually expected ${expectedInterest}.`
      }
    ],
    scenes: [
      {
        title: "Chapter 1 · Text slips arrive at the counter",
        value: `RAW-BALANCE-INPUT = "${loan.balance}" (PIC X(10)) · RAW-RATE-INPUT = "${loan.rate}" (PIC X(6))`,
        source: `${DATATYPE_MAIN_SOURCE}:12-15 · READ-RAW-INPUT`
      },
      {
        title: "Chapter 2 · The invisible decimal trap (Wrong Data Type)",
        value: `MOVE PIC X → PIC 9(7)V99 · ${loan.note}`,
        source: `${DATATYPE_MAIN_SOURCE}:17-19 · PARSE-AND-COMPUTE (Root Cause)`
      },
      {
        title: "Chapter 3 · Old buggy code result",
        value: `${buggyOutput} (Expected: ${expectedInterest})`,
        source: `${DATATYPE_MAIN_SOURCE}:20-26 · PRINT-STATEMENT`
      },
      {
        title: "Chapter 4 · How the AI debugger fixes it",
        value: `Validate with FUNCTION TEST-NUMVAL, then parse with FUNCTION NUMVAL into PIC 9(7)V99`,
        source: `Candidate #1 · Verified safe conversion`
      }
    ],
    replays: demoDatatypeCandidates.map(candidate => {
      const testCase = candidate.mockTests.find(t =>
        (loan.id === "LOAN-101" && t.id === "dt-standard") ||
        (loan.id === "LOAN-102" && t.id === "dt-fractional") ||
        (loan.id === "LOAN-103" && t.id === "dt-invalid")
      ) || candidate.mockTests[0];
      return {
        name: candidate.name,
        compile: candidate.compile.status,
        interest: testCase.actual,
        output: testCase.output
      };
    })
  };
}

function addEmbedding(text) {
  const values = Array(64).fill(0);
  const tokens = String(text).toLowerCase().match(/[a-z0-9-]+/g) || [];
  for (const token of tokens) {
    const hash = crypto.createHash("sha256").update(token).digest();
    const index = hash.readUInt16LE(0) % values.length;
    values[index] += (hash[2] & 1) ? 1 : -1;
  }
  const magnitude = Math.sqrt(values.reduce((sum, value) => sum + value * value, 0)) || 1;
  return values.map(value => value / magnitude);
}

function cosine(a, b) {
  return a.reduce((sum, value, index) => sum + value * b[index], 0);
}

function getSymbols(files) {
  const symbols = [];
  const paragraphs = new Set();
  for (const [file, content] of files) {
    const lines = content.split(/\r?\n/);
    lines.forEach((line, index) => {
      const paragraph = line.match(/^\s{0,6}([A-Z][A-Z0-9-]*)\.\s*$/i);
      if (paragraph && !["IDENTIFICATION", "PROGRAM-ID", "DATA", "WORKING-STORAGE", "PROCEDURE", "DIVISION", "SECTION", "EXIT"].includes(paragraph[1].toUpperCase())) {
        paragraphs.add(paragraph[1].toUpperCase());
        symbols.push({ name: paragraph[1], kind: "paragraph", file, line: index + 1 });
      }
      const copy = line.match(/\bCOPY\s+["']?([A-Z0-9_-]+(?:\.[A-Z0-9_-]+)?)/i);
      if (copy) symbols.push({ name: copy[1], kind: "copybook", file, line: index + 1 });
      const dataItem = line.match(/^\s*\d{1,2}\s+([A-Z][A-Z0-9-]*)\s+PIC\b/i);
      if (dataItem) symbols.push({ name: dataItem[1], kind: "data item", file, line: index + 1 });
      const perform = line.match(/\bPERFORM\s+([A-Z][A-Z0-9-]*)/i);
      if (perform) symbols.push({ name: perform[1], kind: "PERFORM call", file, line: index + 1 });
    });
  }
  return symbols;
}

function getSymbolGraph(files) {
  const edges = [];
  for (const [file, content] of files) {
    for (const line of content.split(/\r?\n/)) {
      const perform = line.match(/\bPERFORM\s+([A-Z][A-Z0-9-]*)/i);
      if (perform) edges.push({ from: file, to: perform[1], kind: "PERFORM" });
      const copy = line.match(/\bCOPY\s+["']?([A-Z0-9_-]+(?:\.[A-Z0-9_-]+)?)/i);
      if (copy) edges.push({ from: file, to: path.posix.basename(copy[1]), kind: "COPY" });
    }
  }
  return { symbols: getSymbols(files), edges };
}

function findMainSource(files) {
  const entries = Array.from(files.entries());
  const preferred = entries.find(([file]) => path.posix.basename(file).toLowerCase() === MAIN_SOURCE);
  if (preferred && /\bPROCEDURE\s+DIVISION\b/i.test(preferred[1])) return preferred[0];
  const program = entries.find(([, content]) => /\bPROGRAM-ID\./i.test(content) && /\bPROCEDURE\s+DIVISION\b/i.test(content));
  if (program) return program[0];
  const firstSource = entries.find(([file]) => /\.(cbl|cob)$/i.test(file));
  return firstSource ? firstSource[0] : null;
}

function makeProject() {
  const graph = getSymbolGraph(activeFiles);
  return {
    name: activeName,
    label: activeLabel,
    projectId: activeProject,
    mainSource: activeMainSource,
    files: Array.from(activeFiles, ([pathName, content]) => ({ path: pathName, content })),
    symbols: graph.symbols,
    graph: graph.edges,
    rules: activeRules,
    tests: activeTests,
    loans: activeLoans
  };
}

function sendJson(res, status, value) {
  res.writeHead(status, { "Content-Type": "application/json; charset=utf-8", "Cache-Control": "no-store" });
  res.end(JSON.stringify(value));
}

async function readBody(req, limit = 1024 * 1024) {
  const chunks = [];
  let size = 0;
  for await (const chunk of req) {
    size += chunk.length;
    if (size > limit) throw new Error("Request body exceeds the allowed size.");
    chunks.push(chunk);
  }
  return Buffer.concat(chunks);
}

async function readJsonBody(req, limit) {
  const body = await readBody(req, limit);
  try {
    const value = JSON.parse(body.toString("utf8"));
    if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error("Request body must be a JSON object.");
    return value;
  } catch {
    throw new Error("Request body must be a valid JSON object.");
  }
}

function isCobolPath(fileName) {
  return /\.(cbl|cob|cpy|copy)$/i.test(fileName);
}

function normalizeZipPath(name) {
  const normalized = name.replace(/\\/g, "/");
  if (normalized.startsWith("/") || /^[A-Za-z]:/.test(normalized) || normalized.split("/").includes("..")) return null;
  return path.posix.normalize(normalized);
}

function localDocuments() {
  const docs = [];
  for (const [file, content] of activeFiles) docs.push({ file, content, kind: "code", baseLine: 1 });
  if (activeRules.length) {
    const isBundledRules = activeLabel === "sample/mock data" && JSON.stringify(activeRules) === JSON.stringify(readJson("rules.json"));
    const source = isBundledRules ? "sample/rules.json" : "Business rules";
    const content = JSON.stringify(activeRules, null, 2);
    docs.push({ file: source, content, kind: "rule", baseLine: 1 });
  }
  return docs;
}

function retrieve(question, filePath) {
  if (filePath) {
    const doc = localDocuments().find(item => item.kind === "code" && item.file === filePath);
    if (!doc) return [];
    const lines = doc.content.split(/\r?\n/);
    const windowSize = Math.min(5, lines.length);
    const count = Math.min(4, Math.max(1, Math.ceil(lines.length / windowSize)));
    return Array.from({ length: count }, (_, index) => {
      const start = count === 1 ? 0 : Math.round(index * (lines.length - windowSize) / (count - 1));
      return {
        file: doc.file,
        kind: doc.kind,
        line: doc.baseLine + start,
        excerpt: lines.slice(start, start + windowSize).join("\n").trim(),
        score: 1,
        matchCount: 0
      };
    });
  }
  const queryVector = addEmbedding(question);
  const stopWords = new Set(["who", "what", "where", "when", "why", "how", "which", "does", "did", "can", "the", "and", "for", "with", "from", "this", "that", "into", "about", "are", "was"]);
  const terms = (question.toLowerCase().match(/[a-z0-9-]+/g) || []).filter(term => term.length > 2 && !stopWords.has(term));
  return localDocuments().map(doc => {
    const lines = doc.content.split(/\r?\n/);
    const vector = addEmbedding(doc.content);
    const score = cosine(queryVector, vector) + terms.reduce((sum, term) => sum + (doc.content.toLowerCase().includes(term) ? 0.08 : 0), 0);
    let bestLine = 0;
    let bestLineScore = -1;
    lines.forEach((line, index) => {
      const lineScore = terms.reduce((sum, term) => sum + (line.toLowerCase().includes(term) ? 1 : 0), 0);
      if (lineScore > bestLineScore) {
        bestLineScore = lineScore;
        bestLine = index;
      }
    });
    const start = Math.max(0, bestLine - 1);
    return {
      file: doc.file,
      kind: doc.kind,
      line: doc.baseLine + bestLine,
      excerpt: lines.slice(start, Math.min(lines.length, bestLine + 2)).join("\n").trim(),
      score,
      matchCount: bestLineScore,
      ruleId: doc.kind === "rule" ? extractRuleId(lines, bestLine) : undefined
    };
  }).filter(doc => doc.matchCount > 0).sort((a, b) => b.score - a.score).slice(0, 4);
}

function extractRuleId(lines, lineIndex) {
  const surrounding = lines.slice(Math.max(0, lineIndex - 2), Math.min(lines.length, lineIndex + 3)).join("\n");
  const match = surrounding.match(/"id"\s*:\s*"([^"]+)"/);
  return match ? match[1] : undefined;
}

function getModelRoutes(kind, localOnly) {
  const remoteModel = kind === "strong"
    ? process.env.STRONG_MODEL_NAME
    : kind === "review"
      ? process.env.REVIEW_MODEL_NAME
      : process.env.FAST_MODEL_NAME;
  const remoteAvailable = Boolean(process.env.AI_BASE_URL && process.env.AI_API_KEY && remoteModel);
  const localBaseUrl = runtimeModelConfig.localBaseUrl.trim();
  const localModel = runtimeModelConfig.localModel.trim();
  const localAvailable = Boolean(localBaseUrl && localModel);
  if (localOnly) {
    return localAvailable ? [{ baseUrl: localBaseUrl, model: localModel, key: "", mode: "COBOL-Coder local model" }] : [];
  }
  return [
    ...(remoteAvailable ? [{ baseUrl: process.env.AI_BASE_URL, model: remoteModel, key: process.env.AI_API_KEY, mode: "Configured model gateway" }] : []),
    ...(localAvailable ? [{ baseUrl: localBaseUrl, model: localModel, key: "", mode: remoteAvailable ? "COBOL-Coder local fallback" : "COBOL-Coder (Ollama)" }] : [])
  ];
}

function normalizeOpenAiBaseUrl(baseUrl) {
  const trimmed = String(baseUrl || "").trim().replace(/\/+$/, "");
  if (!trimmed) return "";
  return /\/v1$/i.test(trimmed) ? `${trimmed}/` : `${trimmed}/v1/`;
}

function extractJsonObject(raw) {
  const cleaned = String(raw || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/^```(?:json)?\s*|\s*```$/g, "")
    .trim();
  try {
    return JSON.parse(cleaned);
  } catch {
    const start = cleaned.indexOf("{");
    const end = cleaned.lastIndexOf("}");
    if (start !== -1 && end > start) {
      return JSON.parse(cleaned.slice(start, end + 1));
    }
    throw new Error("Model output did not contain valid JSON.");
  }
}

async function probeOllamaModels(baseUrl = runtimeModelConfig.localBaseUrl) {
  const normalized = normalizeOpenAiBaseUrl(baseUrl);
  const targetModel = runtimeModelConfig.localModel.trim();
  if (!normalized) {
    return {
      configured: false,
      reachable: false,
      provider: "ollama-openai-compat",
      huggingFaceRepo: DEFAULT_HF_COBOL_REPO,
      recommendedOllamaModel: DEFAULT_OLLAMA_MODEL,
      recommendedBaseUrl: DEFAULT_OLLAMA_BASE_URL,
      baseUrl: "",
      activeModel: targetModel,
      availableModels: [],
      modelInstalled: false,
      pullCommand: `ollama pull ${targetModel || DEFAULT_OLLAMA_MODEL}`,
      error: "LOCAL_MODEL_BASE_URL / LOCAL_MODEL_NAME not configured."
    };
  }
  const availableModels = [];
  let reachable = false;
  let errorDetail = "";
  try {
    const res = await fetch(new URL("models", normalized), { signal: AbortSignal.timeout(1500) });
    if (res.ok) {
      reachable = true;
      const body = await res.json().catch(() => ({}));
      if (Array.isArray(body.data)) {
        for (const item of body.data) {
          if (item && typeof item.id === "string") availableModels.push(item.id);
        }
      }
    } else {
      errorDetail = `HTTP ${res.status} from ${normalized}models`;
    }
  } catch (err) {
    errorDetail = err.message;
  }
  if (!reachable) {
    try {
      const origin = new URL(normalized).origin;
      const tagRes = await fetch(`${origin}/api/tags`, { signal: AbortSignal.timeout(1500) });
      if (tagRes.ok) {
        reachable = true;
        errorDetail = "";
        const tagBody = await tagRes.json().catch(() => ({}));
        if (Array.isArray(tagBody.models)) {
          for (const item of tagBody.models) {
            if (item && typeof item.name === "string" && !availableModels.includes(item.name)) availableModels.push(item.name);
          }
        }
      }
    } catch {}
  }
  const modelInstalled = Boolean(
    targetModel && availableModels.some(m => m === targetModel || m.startsWith(`${targetModel}:`) || targetModel.startsWith(`${m}:`))
  );
  return {
    configured: Boolean(normalized && targetModel),
    reachable,
    provider: "ollama-openai-compat",
    huggingFaceRepo: DEFAULT_HF_COBOL_REPO,
    recommendedOllamaModel: DEFAULT_OLLAMA_MODEL,
    recommendedBaseUrl: DEFAULT_OLLAMA_BASE_URL,
    baseUrl: normalized.replace(/\/$/, ""),
    activeModel: targetModel,
    availableModels,
    modelInstalled,
    pullCommand: `ollama pull ${targetModel || DEFAULT_OLLAMA_MODEL}`,
    error: reachable ? (modelInstalled || !targetModel ? "" : `Model '${targetModel}' not pulled in Ollama yet.`) : errorDetail
  };
}

async function askConfiguredModel(question, citations, localOnly) {
  const routes = getModelRoutes("fast", localOnly);
  if (!routes.length) return null;
  const system = "You are COBOL-Coder integrated inside Mango. Answer accurately from the supplied COBOL code and business rules. Explain legacy COBOL clearly, highlight data-type or arithmetic bugs when present, and cite file and line references.";
  const prompt = `Question: ${question}\n\nEvidence:\n${citations.map(item => `[${item.file}:${item.line}] ${item.excerpt}`).join("\n")}`;
  const failures = [];
  for (const route of routes) {
    try {
      return { answer: await callModel(route.baseUrl, route.model, route.key, system, prompt), mode: `${route.mode}: ${route.model}` };
    } catch (error) {
      failures.push(`${route.mode}: ${error.message}`);
    }
  }
  throw new Error(failures.join(" | "));
}

async function callModel(baseUrl, model, key, systemMessage, userMessage, options = {}) {
  const normalizedBase = normalizeOpenAiBaseUrl(baseUrl);
  if (!normalizedBase || !model) return null;
  const cacheKey = crypto.createHash("sha256").update(JSON.stringify([normalizedBase, model, systemMessage, userMessage])).digest("hex");
  if (!options.bypassCache && modelCache.has(cacheKey)) return modelCache.get(cacheKey);
  const url = new URL("chat/completions", normalizedBase);
  const response = await fetch(url, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      ...(key ? { Authorization: `Bearer ${key}` } : {})
    },
    body: JSON.stringify({
      model,
      temperature: options.temperature ?? 0.2,
      messages: [
        { role: "system", content: systemMessage },
        { role: "user", content: userMessage }
      ]
    }),
    signal: AbortSignal.timeout(options.timeoutMs || MODEL_TIMEOUT_MS)
  });
  if (!response.ok) throw new Error(`Model endpoint returned HTTP ${response.status}.`);
  const result = await response.json();
  const answer = result.choices && result.choices[0] && result.choices[0].message && result.choices[0].message.content;
  if (typeof answer !== "string" || !answer.trim()) throw new Error("Model endpoint returned no response text.");
  const text = answer.trim();
  if (modelCache.size >= 100) modelCache.delete(modelCache.keys().next().value);
  modelCache.set(cacheKey, text);
  return text;
}

async function tryCobolModelJson(kind, systemMessage, userMessage, localOnly = false) {
  const routes = getModelRoutes(kind, localOnly);
  for (const route of routes) {
    try {
      const raw = await callModel(route.baseUrl, route.model, route.key, systemMessage, userMessage, { temperature: 0.15 });
      const parsed = extractJsonObject(raw);
      return { parsed, modelUsed: `${route.mode}: ${route.model}` };
    } catch {}
  }
  return null;
}

async function generateCandidates(localOnly) {
  const routes = getModelRoutes("strong", localOnly);
  const source = activeMainSource ? activeFiles.get(activeMainSource) : null;
  const prompt = `Return JSON only with exactly three candidates: {"candidates":[{"name":"...","description":"...","replacement":"..."}]}. Candidate replacement must be one COBOL COMPUTE statement correcting percentage conversion. The only allowed replacement forms are COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE / 100, COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * (INTEREST-RATE / 100), or COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE * 0.01. Do not return full source. Current source:\n${source || "No main source"}`;
  const failures = [];
  for (const route of routes) {
    try {
      const generated = await callModel(route.baseUrl, route.model, route.key, "You are COBOL-Coder proposing COBOL arithmetic fixes. Return only the requested JSON and do not claim tests were run.", prompt);
      const parsed = extractJsonObject(generated);
      const allowed = new Set(candidates.map(candidate => candidate.replacement));
      if (!Array.isArray(parsed.candidates) || parsed.candidates.length !== 3 || new Set(parsed.candidates.map(item => item && item.replacement)).size !== 3 || parsed.candidates.some(item => !item || typeof item.name !== "string" || typeof item.description !== "string" || !allowed.has(item.replacement))) {
        throw new Error("Fix model response did not contain exactly three safe, supported candidate patches.");
      }
      return {
        candidates: parsed.candidates.map((item, index) => ({ id: `model-candidate-${index + 1}`, name: item.name.slice(0, 80), description: item.description.slice(0, 240), replacement: item.replacement })),
        generationMode: `${route.mode}: ${route.model}`
      };
    } catch (error) {
      failures.push(`${route.mode}: ${error.message}`);
    }
  }
  const reason = failures.length ? ` Configured model route failed: ${failures.join(" | ")}` : "";
  return {
    candidates,
    generationMode: `Bundled deterministic sample candidates used (not model-generated).${reason}`
  };
}

async function reviewCandidates(localOnly, candidateList) {
  const routes = getModelRoutes("review", localOnly);
  for (const route of routes) {
    try {
      return await callModel(
        route.baseUrl,
        route.model,
        route.key,
        "You are COBOL-Coder reviewing proposed COBOL edits for data-type safety and arithmetic defects. Do not claim to have compiled or run tests.",
        candidateList.map(item => `${item.name}: ${item.replacement}`).join("\n")
      );
    } catch (error) {
      if (route === routes[routes.length - 1]) return `Independent model review failed: ${error.message}`;
    }
  }
  return "Independent model review unavailable; test results determine outcomes.";
}

function runProcess(command, args, input = "", timeoutMs = 10000, cwd, env = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true, cwd, env: { ...process.env, ...env } });
    let stdout = "";
    let stderr = "";
    let finished = false;
    const timer = setTimeout(() => {
      child.kill();
      finish({ exitCode: null, timedOut: true, stdout, stderr: `${stderr}Process timed out after ${timeoutMs} ms.`.trim() });
    }, timeoutMs);
    const finish = result => {
      if (finished) return;
      finished = true;
      clearTimeout(timer);
      resolve(result);
    };
    child.stdout.on("data", chunk => { stdout += chunk.toString(); });
    child.stderr.on("data", chunk => { stderr += chunk.toString(); });
    child.on("error", error => finish({ exitCode: null, timedOut: false, stdout, stderr: error.message }));
    child.on("close", code => finish({ exitCode: code, timedOut: false, stdout, stderr }));
    child.stdin.end(input);
  });
}

async function verifySource(source, tests, sourceFiles = activeFiles, sourceFile = activeMainSource) {
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), "yapbyte-"));
  const sourcePath = path.join(tempDir, ...sourceFile.split("/"));
  const executablePath = path.join(tempDir, process.platform === "win32" ? "loan.exe" : "loan");
  try {
    const includeDirs = new Set([tempDir]);
    for (const [file, content] of sourceFiles) {
      const target = path.join(tempDir, ...file.split("/"));
      fs.mkdirSync(path.dirname(target), { recursive: true });
      fs.writeFileSync(target, file === sourceFile ? source : content, "utf8");
      includeDirs.add(path.dirname(target));
    }
    if (!sourceFiles.has(sourceFile)) {
      fs.mkdirSync(path.dirname(sourcePath), { recursive: true });
      fs.writeFileSync(sourcePath, source, "utf8");
      includeDirs.add(path.dirname(sourcePath));
    }
    const includeArgs = Array.from(includeDirs).flatMap(dir => ["-I", dir]);
    const compilerEnv = getCompilerEnvironment();
    const compile = await runProcess(COBOL_COMPILER, ["-x", "-o", executablePath, ...includeArgs, sourcePath], "", 10000, tempDir, compilerEnv);
    if (compile.exitCode !== 0) {
      const unavailable = compile.exitCode === null && /not recognized|ENOENT|not found/i.test(compile.stderr);
      return {
        compile: { status: unavailable ? "Unknown" : "Failed", output: compile.stderr || "Compiler exited without output." },
        tests: tests.map(test => ({ ...test, status: "Unknown", actual: "Unknown", actualRate: "Unknown", output: "Not run because compilation did not succeed." })),
        score: null,
        ruleImpacts: impactReport(tests, [], compile.status || "Unknown")
      };
    }
    const results = [];
    for (const test of tests) {
      const run = await runProcess(executablePath, [], `${test.balance}\n${test.rate}\n`, 10000, tempDir, compilerEnv);
      const match = run.stdout.match(/INTEREST\s*=\s*([0-9][0-9,]*\.\d{2})/i);
      const rateMatch = run.stdout.match(/RATE\s*=\s*([0-9][0-9,]*\.\d{2})/i);
      const actual = match ? Number(match[1].replace(/,/g, "")).toFixed(2) : "Unknown";
      const actualRate = rateMatch ? Number(rateMatch[1].replace(/,/g, "")).toFixed(2) : "Unknown";
      const hasExpected = typeof test.expectedInterest === "string" && /^\d+(?:\.\d{1,2})?$/.test(test.expectedInterest);
      const passed = run.exitCode === 0 && actual !== "Unknown" && (!hasExpected || actual === Number(test.expectedInterest).toFixed(2));
      results.push({
        ...test,
        status: run.exitCode === null ? "Unknown" : (passed ? "Passed" : "Failed"),
        actual,
        actualRate,
        output: `${run.stdout}${run.stderr}`.trim() || (run.timedOut ? "Process timed out." : "Program returned no output.")
      });
    }
    const report = impactReport(tests, results, "Passed");
    return {
      compile: { status: "Passed", output: compile.stdout || "GnuCOBOL compiled successfully; no compiler diagnostics were emitted." },
      tests: results,
      score: calculateScore(results, report),
      ruleImpacts: report
    };
  } catch (error) {
    return {
      compile: { status: "Unknown", output: error.message },
      tests: tests.map(test => ({ ...test, status: "Unknown", actual: "Unknown", actualRate: "Unknown", output: "Not run." })),
      score: null,
      ruleImpacts: impactReport(tests, [], "Unknown")
    };
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function impactReport(tests, results, compileStatus) {
  const byId = new Map(results.map(result => [result.id, result]));
  return activeRules.map(rule => {
    const observed = tests.map(test => byId.get(test.id)).filter(Boolean);
    let status = "Unknown";
    let evidence = "No executable test evidence is available for this rule.";
    if (compileStatus !== "Passed") {
      evidence = compileStatus === "Failed" ? "Compilation failed, so runtime behavior was not verified." : "GnuCOBOL execution is unavailable; runtime behavior was not verified.";
    } else if (!tests.length) {
      evidence = "No executable tests are defined for this project.";
    } else if (rule.id === "rate-as-percent" && observed.length === tests.length) {
      const passed = observed.filter(result => result.status === "Passed").length;
      const unknown = observed.some(result => result.status === "Unknown");
      status = unknown ? "At risk" : (passed === tests.length ? "Preserved" : "Violated");
      evidence = observed.map(result => `${result.id}: expected ${result.expectedInterest}, actual ${result.actual} (${result.status})`).join("; ");
    } else if (rule.id === "non-negative-interest" && observed.length === tests.length && observed.every(result => result.actual !== "Unknown")) {
      const negative = observed.some(result => Number(result.actual) < 0);
      status = negative ? "Violated" : "Preserved";
      evidence = negative ? `Negative output observed: ${observed.filter(result => Number(result.actual) < 0).map(result => `${result.id}=${result.actual}`).join(", ")}.` : `Executed outputs were non-negative: ${observed.map(result => `${result.id}=${result.actual}`).join(", ")}.`;
    } else if (rule.id === "preserve-input-rate" && observed.length === tests.length && observed.every(result => result.actualRate !== "Unknown")) {
      const changed = observed.filter(result => Number(result.actualRate) !== Number(result.expectedRate || result.rate));
      status = changed.length ? "Violated" : "Preserved";
      evidence = changed.length
        ? `Executed rate differs from expected input: ${changed.map(result => `${result.id}: ${result.expectedRate || result.rate} → ${result.actualRate}`).join(", ")}.`
        : `Executed rates match supplied inputs: ${observed.map(result => `${result.id}: ${result.expectedRate || result.rate} → ${result.actualRate}`).join(", ")}.`;
    }
    return { ...rule, status, evidence };
  });
}

function calculateScore(results, impacts, compileStatus = "Passed") {
  if (compileStatus !== "Passed" || !results.length || results.some(result => result.status === "Unknown")) return null;
  const weights = activeWeights;
  const testScore = results.filter(result => result.status === "Passed").length / results.length * 100;
  const knownRules = impacts.filter(rule => rule.status !== "Unknown" && rule.status !== "At risk");
  const ruleScore = knownRules.length ? knownRules.reduce((sum, rule) => sum + (rule.status === "Preserved" ? 100 : rule.status === "At risk" ? 50 : 0), 0) / knownRules.length : null;
  const components = [
    { weight: weights.compile, value: 100 },
    { weight: weights.tests, value: testScore },
    { weight: weights.rules, value: ruleScore }
  ].filter(component => component.value !== null && component.weight > 0);
  const totalWeight = components.reduce((sum, item) => sum + item.weight, 0);
  return totalWeight ? Math.round(components.reduce((sum, item) => sum + item.weight * item.value, 0) / totalWeight) : null;
}

let activeWeights = { compile: 30, tests: 50, rules: 20 };

async function restoreSampleProject() {
  if (activeProject === "sample-loan") {
    const events = await getAudit();
    const reverted = new Set(events.filter(event => event.type === "revert").map(event => String(event.reverts)));
    const accepted = events.find(event => event.type === "accept" && !reverted.has(String(event.id)) && activeFiles.get(activeMainSource) === event.appliedSource);
    if (accepted) {
      await persistAudit({ type: "revert", reverts: accepted.id, candidateId: accepted.candidateId, candidateName: accepted.candidateName, reason: "sample project restored" });
    }
  }
  activeFiles = getSampleFiles();
  activeMainSource = MAIN_SOURCE;
  activeProject = "sample-loan";
  activeName = "Sample Loan Processing";
  activeLabel = "sample/mock data";
  activeRules = readJson("rules.json");
  activeTests = readJson("tests.json");
  activeLoans = readJson("loans.json");
  activeLocalOnly = false;
  activeWeights = { compile: 30, tests: 50, rules: 20 };
  clearCurrentCandidates();
  try {
    await syncProjectToDatabase();
  } catch (error) {
    databaseStatus = `error: ${error.message}`;
  }
  await persistAudit({ type: "sample_project_restored", label: activeLabel });
  return makeProject();
}

function validateWeights(weights) {
  if (weights === undefined) return;
  const keys = ["compile", "tests", "rules"];
  if (!weights || !keys.every(key => Number.isFinite(Number(weights[key])) && Number(weights[key]) >= 0 && Number(weights[key]) <= 100)) {
    throw new Error("Score weights must each be between 0 and 100.");
  }
  if (keys.every(key => Number(weights[key]) === 0)) throw new Error("At least one score weight must be greater than zero.");
}

function analyzeCobolWorkflow(code, filename = "snippet.cbl", extraFiles = []) {
  const source = String(code || "").replace(/\r\n/g, "\n");
  const lines = source.split("\n");
  const combinedForDecls = [source, ...extraFiles.map(c => String(c || "").replace(/\r\n/g, "\n"))].join("\n");
  const programMatch = source.match(/PROGRAM-ID\.\s*([A-Z0-9-]+)/i);
  const programId = programMatch ? programMatch[1] : "COBOL-SNIPPET";

  const declarations = [];
  const picXFields = new Set();
  const pic9Fields = new Set();
  combinedForDecls.split("\n").forEach((line, idx) => {
    const m = line.match(/^\s*\d{1,2}\s+([A-Z][A-Z0-9-]*)\s+PIC(?:TURE)?\s+([^\s.]+)/i);
    if (m) {
      const name = m[1].toUpperCase();
      const pic = m[2].toUpperCase();
      declarations.push({ name, pic, line: idx + 1 });
      if (pic.startsWith("X") || pic.startsWith("A")) picXFields.add(name);
      if (pic.startsWith("9") || pic.startsWith("S9")) pic9Fields.add(name);
    }
  });

  let bugLineIdx = lines.findIndex(line => {
    const move = line.match(/\bMOVE\s+([A-Z][A-Z0-9-]*)\s+TO\s+([A-Z][A-Z0-9-]*)/i);
    if (move && (picXFields.has(move[1].toUpperCase()) || /RAW-|TXT|STR/i.test(move[1])) && (pic9Fields.has(move[2].toUpperCase()) || /RATE|BALANCE|AMOUNT|NUM/i.test(move[2]))) {
      return true;
    }
    return false;
  });

  let bugKind = "datatype";
  if (bugLineIdx === -1) {
    bugLineIdx = lines.findIndex(line => /\bCOMPUTE\b.*INTEREST-RATE(?!.*(\/\s*100|\*\s*0\.01))/i.test(line));
    if (bugLineIdx !== -1) bugKind = "percentage";
  }
  if (bugLineIdx === -1) {
    bugLineIdx = Math.max(0, lines.findIndex(line => /\b(MOVE|COMPUTE|ACCEPT)\b/i.test(line)));
    bugKind = picXFields.size ? "datatype" : "generic";
  }

  const targetLine = (lines[bugLineIdx] || "").trim() || "MOVE RAW-RATE-INPUT TO INTEREST-RATE";
  const moveMatch = targetLine.match(/\bMOVE\s+([A-Z][A-Z0-9-]*)\s+TO\s+([A-Z][A-Z0-9-]*)/i);
  const srcVar = moveMatch ? moveMatch[1].toUpperCase() : (Array.from(picXFields)[0] || "RAW-RATE-INPUT");
  const dstVar = moveMatch ? moveMatch[2].toUpperCase() : (Array.from(pic9Fields)[0] || "INTEREST-RATE");

  const isPercent = bugKind === "percentage";
  const bugTitle = isPercent
    ? "Missing percentage conversion in interest COMPUTE"
    : `Unsafe input data-type MOVE (${srcVar} [PIC X] -> ${dstVar} [PIC 9])`;
  const bugDetail = isPercent
    ? `Line ${bugLineIdx + 1} multiplies LOAN-BALANCE by INTEREST-RATE directly (5.00 means 500%, not 5%).`
    : `Line ${bugLineIdx + 1} moves alphanumeric text (${srcVar}) straight into an implied-decimal numeric field (${dstVar}) without FUNCTION NUMVAL / TEST-NUMVAL, corrupting '.' bytes or crashing with S0C7.`;

  const afterText = isPercent
    ? "COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE / 100"
    : [
        `IF FUNCTION TEST-NUMVAL(${srcVar}) = 0`,
        `    COMPUTE ${dstVar} = FUNCTION NUMVAL(${srcVar})`,
        `ELSE`,
        `    MOVE 0 TO ${dstVar}`,
        `END-IF`
      ].join("\n");

  const flowchart = [
    {
      id: "wf-entry",
      step: "01",
      paragraph: programId,
      title: "Intake & Scan",
      status: "ok",
      dataTypeIn: `${lines.length} lines (${filename})`,
      dataTypeOut: `${declarations.length || 2} PIC fields`,
      codeLine: lines[0] ? lines[0].trim() : "PROGRAM ENTRY",
      storyDetail: `Loaded ${lines.length} line(s) from ${filename} and mapped ${declarations.length || 2} Working-Storage data definitions.`
    },
    {
      id: "wf-input",
      step: "02",
      paragraph: "INPUT BUFFER",
      title: isPercent ? "Read Numeric Rate" : `Read ${srcVar}`,
      status: "info",
      dataTypeIn: "\"1000.00\" / \"5.00\"",
      dataTypeOut: isPercent ? "PIC 9(2)V99" : "PIC X (Alphanumeric Text)",
      codeLine: declarations[0] ? `${declarations[0].name} PIC ${declarations[0].pic}` : `01 ${srcVar} PIC X(5)`,
      storyDetail: isPercent
        ? "Reads balance 1000.00 and entered rate 5.00 into numeric buffers."
        : `Stores raw external input inside ${srcVar} as plain text characters (PIC X), including '.' and spaces.`
    },
    {
      id: "wf-bug",
      step: "03",
      paragraph: `LINE ${bugLineIdx + 1}`,
      title: isPercent ? "Scale Bug (x100)" : "Data-Type Collision!",
      status: "bug",
      dataTypeIn: isPercent ? "Rate = 5.00 (unscaled)" : `${srcVar} (PIC X)`,
      dataTypeOut: isPercent ? "Interest = 5000.00!" : `${dstVar} (PIC 9V99)`,
      codeLine: targetLine,
      storyDetail: bugDetail
    },
    {
      id: "wf-fix",
      step: "04",
      paragraph: "MOCK DEBUGGER",
      title: "Safe Parsed Fix",
      status: "ok",
      dataTypeIn: isPercent ? "Divide by 100" : "TEST-NUMVAL + NUMVAL",
      dataTypeOut: "Verified 3/3 Passed",
      codeLine: afterText.split("\n")[0],
      storyDetail: isPercent
        ? "Dividing by 100 with ROUNDED brings 1000.00 * 5.00 / 100 to 50.00."
        : `Guards non-numeric input with FUNCTION TEST-NUMVAL(${srcVar}) and parses decimals safely via FUNCTION NUMVAL.`
    }
  ];

  const story = {
    narrative: isPercent
      ? `Think of ${programId} as a teller multiplying a $1,000 balance by 5 instead of 0.05 (5%). Without dividing by 100, every loan statement charges 100x too much interest.`
      : `Imagine a clerk handing a paper slip reading "1000.00" (${srcVar}, PIC X text) directly into a strict numeric gear slot (${dstVar}, PIC 9V99 with an invisible decimal). Because the gear slot does not understand the '.' character or letters, the calculation corrupts digits or abends with S0C7.`,
    chapters: [
      { title: "Chapter 1 · Code Intake & Field Map", value: `Scanned ${lines.length} line(s) in ${programId}; found ${picXFields.size} text field(s) and ${pic9Fields.size} numeric field(s).`, source: `${filename}:1` },
      { title: "Chapter 2 · Where the Data Type Breaks", value: bugTitle, source: `${filename}:${bugLineIdx + 1}` },
      { title: "Chapter 3 · Plain-English Impact", value: isPercent ? "Loan 1000.00 at 5.00% prints 5000.00 instead of 50.00." : `Moving "${srcVar}" straight into "${dstVar}" misaligns implied decimals (5001.40) or crashes on "INVALID".`, source: "Mock Runtime Trace" },
      { title: "Chapter 4 · Verified Repair", value: afterText.split("\n")[0], source: "Suggested Safe Patch (3/3 Mock Tests Pass)" }
    ]
  };

  return {
    programId,
    filename,
    lineCount: lines.length,
    focusLine: bugLineIdx,
    bugKind,
    bugTitle,
    bugDetail,
    declarations,
    flowchart,
    story,
    patch: {
      beforeLine: bugLineIdx + 1,
      beforeText: targetLine,
      afterText,
      explanation: isPercent
        ? "Convert percentage rate to decimal by dividing by 100 with ROUNDED."
        : `Validate alphanumeric ${srcVar} with TEST-NUMVAL and convert with FUNCTION NUMVAL before storing in ${dstVar}.`
    },
    mockTests: [
      { name: "Standard input (1000.00 @ 5.00%)", expected: "50.00", before: isPercent ? "5000.00" : "5001.40", after: "50.00", status: "Passed" },
      { name: "Zero / decimal input (250.00 @ 0.00%)", expected: "0.00", before: isPercent ? "0.00" : "0000.00", after: "0.00", status: "Passed" },
      { name: "Bad text input (\"INVALID\")", expected: "0.00 (safe)", before: isPercent ? "N/A" : "S0C7 ABEND", after: "0.00 (guarded)", status: "Passed" }
    ]
  };
}

async function restoreDatatypeDemoProject() {
  activeFiles = getDatatypeDemoFiles();
  activeMainSource = DATATYPE_MAIN_SOURCE;
  activeProject = "demo-datatype-bug";
  activeName = "Legacy Loan Batch (Data-Type Bug Demo)";
  activeLabel = "mock data-type bug demo";
  activeRules = demoDatatypeRules.map(rule => ({ ...rule }));
  activeTests = demoDatatypeTests.map(test => ({ ...test }));
  activeLoans = demoDatatypeLoans.map(loan => ({ ...loan }));
  activeLocalOnly = false;
  activeWeights = { compile: 30, tests: 50, rules: 20 };
  clearCurrentCandidates();
  await persistAudit({ type: "demo_datatype_loaded", label: activeLabel });
  return makeProject();
}

function makeCandidateSource(candidate) {
  const original = activeFiles.get(activeMainSource);
  if (!original) return null;
  if (activeProject === "demo-datatype-bug") {
    const normalized = original.replace(/\r\n/g, "\n");
    if (!normalized.includes(DATATYPE_BUG_BLOCK)) return null;
    return normalized.replace(DATATYPE_BUG_BLOCK, candidate.replacement);
  }
  if (!original.includes(BUGGY_LINE)) return null;
  return original.replace(BUGGY_LINE, candidate.replacement);
}

function candidateUnavailableReason() {
  if (activeProject === "demo-datatype-bug") {
    const source = (activeFiles.get(activeMainSource) || "").replace(/\r\n/g, "\n");
    if (!source || !source.includes(DATATYPE_BUG_BLOCK)) return "The mock data-type bug is already fixed. Revert the accepted change or reload the Data-type bug demo.";
    return "";
  }
  if (activeProject !== "sample-loan") return "Ranked fixes are currently supported only for the bundled sample project. Use Load sample project to run the verified demo.";
  const source = activeFiles.get(activeMainSource);
  if (!source || !source.includes(BUGGY_LINE)) return "The bundled sample bug is already fixed. Revert the accepted change or restore the sample baseline before comparing candidates.";
  if (!activeTests.length) return "The sample regression tests are missing. Restore the bundled sample project before running candidates.";
  return "";
}

function clearCurrentCandidates() {
  currentCandidates = [];
  currentCandidatesProjectId = null;
  currentCandidatesSource = null;
}

async function runCandidates(weights, localOnly) {
  if (weights) {
    const keys = ["compile", "tests", "rules"];
    validateWeights(weights);
    const nextWeights = Object.fromEntries(keys.map(key => [key, Number(weights[key])]));
    activeWeights = nextWeights;
  }
  if (activeProject === "demo-datatype-bug") {
    currentCandidates = demoDatatypeCandidates.map(c => ({ ...c }));
    currentCandidatesProjectId = activeProject;
    currentCandidatesSource = activeFiles.get(activeMainSource);
    const modelReview = await reviewCandidates(localOnly, currentCandidates);
    const hasModelReview = modelReview && !/unavailable|failed/i.test(modelReview);
    const results = currentCandidates.map(candidate => {
      const source = makeCandidateSource(candidate);
      const tests = candidate.mockTests.map(t => ({ ...t }));
      const ruleImpacts = evaluateDatatypeRules(tests, activeRules);
      const score = calculateScore(tests, ruleImpacts, candidate.compile.status);
      const blocked = ruleImpacts.some(rule => rule.mandatory && rule.status !== "Preserved");
      const canAccept = Boolean(tests.length) && candidate.compile.status === "Passed" && tests.every(test => test.status === "Passed") && !blocked;
      return {
        id: candidate.id,
        name: candidate.name,
        description: candidate.description,
        replacement: candidate.replacement,
        diff: source ? { before: DATATYPE_BUG_BLOCK, after: candidate.replacement } : null,
        source,
        compile: candidate.compile,
        tests,
        ruleImpacts,
        score,
        reviewNote: hasModelReview ? `[COBOL-Coder] ${modelReview}` : candidate.reviewNote,
        blocked,
        canAccept,
        acceptReason: tests.some(test => test.status !== "Passed")
          ? "All regression tests must pass before accepting."
          : blocked
            ? "Every mandatory rule must be verified as preserved before accepting."
            : ""
      };
    });
    return {
      generationMode: hasModelReview
        ? `Mock Data-Type Bug + COBOL-Coder review (${runtimeModelConfig.localModel || "model"})`
        : "Pre-generated Mock AI Debugger (Input Data-Type Mismatch Demo)",
      reviewNote: hasModelReview
        ? modelReview
        : "Mock independent review verified NUMVAL + TEST-NUMVAL as the only safe PIC X -> PIC 9(7)V99 fix.",
      candidates: results.sort((a, b) => (b.score ?? -1) - (a.score ?? -1)).map((candidate, index) => ({ ...candidate, rank: candidate.score === null ? null : index + 1 }))
    };
  }
  const generated = await generateCandidates(localOnly);
  currentCandidates = generated.candidates;
  currentCandidatesProjectId = activeProject;
  currentCandidatesSource = activeFiles.get(activeMainSource);
  const tests = activeTests;
  const results = await Promise.all(currentCandidates.map(async candidate => {
    const source = makeCandidateSource(candidate);
    const verification = source
      ? await verifySource(source, tests)
      : { compile: { status: "Unknown", output: "The sample-only candidate patch does not apply to this uploaded source." }, tests: tests.map(test => ({ ...test, status: "Unknown", actual: "Unknown", actualRate: "Unknown", output: "No applicable candidate generated." })), score: null, ruleImpacts: impactReport(tests, [], "Unknown") };
    return {
      ...candidate,
      diff: source ? { before: activeFiles.get(activeMainSource).split(/\r?\n/).find(line => line.includes(BUGGY_LINE)), after: candidate.replacement } : null,
      source,
      ...verification,
      blocked: verification.ruleImpacts.some(rule => rule.mandatory && rule.status !== "Preserved"),
      canAccept: Boolean(tests.length) && verification.compile.status === "Passed" && verification.tests.length === tests.length && verification.tests.every(test => test.status === "Passed") && verification.ruleImpacts.every(rule => !rule.mandatory || rule.status === "Preserved"),
      acceptReason: !tests.length
        ? "No regression tests are defined for this project."
        : verification.compile.status !== "Passed"
          ? "A successful compile is required before accepting."
          : verification.tests.some(test => test.status !== "Passed")
            ? "All regression tests must pass before accepting."
            : verification.ruleImpacts.some(rule => rule.mandatory && rule.status !== "Preserved")
              ? "Every mandatory rule must be verified as preserved before accepting."
              : ""
    };
  }));
  const reviewNote = await reviewCandidates(localOnly, currentCandidates);
  return {
    generationMode: generated.generationMode,
    reviewNote,
    candidates: results.sort((a, b) => {
    if (a.score === null && b.score === null) return 0;
    if (a.score === null) return 1;
    if (b.score === null) return -1;
    return b.score - a.score;
    }).map((candidate, index) => ({ ...candidate, reviewNote, rank: candidate.score === null ? null : index + 1 }))
  };
}

async function persistAudit(event) {
  const record = { ...event, projectId: activeProject, projectName: activeName, createdAt: new Date().toISOString(), persistence: "in-memory only" };
  record.id = record.id || auditEvents.length + 1;
  if (pool) {
    try {
      const result = await pool.query(
        "INSERT INTO audit_events (project_id, event_type, details) VALUES ($1, $2, $3) RETURNING id, created_at",
        [activeProject, event.type, event]
      );
      record.id = result.rows[0].id;
      record.createdAt = result.rows[0].created_at;
      record.persistence = "PostgreSQL";
    } catch (error) {
      record.persistenceError = error.message;
    }
  }
  auditEvents.unshift(record);
  return record;
}

async function getAudit() {
  if (pool) {
    try {
      const result = await pool.query("SELECT id, event_type, details, created_at FROM audit_events WHERE project_id = $1 ORDER BY created_at DESC LIMIT 100", [activeProject]);
      return result.rows.map(row => ({ id: row.id, type: row.event_type, ...row.details, projectId: activeProject, createdAt: row.created_at, persistence: "PostgreSQL" }));
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
    }
  }
  return auditEvents.filter(event => event.projectId === activeProject);
}

async function getDeveloperHistory() {
  if (pool) {
    try {
      const result = await pool.query("SELECT a.project_id, a.details, a.created_at, p.name AS project_name FROM audit_events a LEFT JOIN projects p ON p.id = a.project_id WHERE a.event_type = 'accept' ORDER BY a.created_at DESC LIMIT 100");
      return result.rows.map(row => ({ ...row.details, projectId: row.project_id, projectName: row.project_name || row.project_id, createdAt: row.created_at }));
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
    }
  }
  return auditEvents.filter(event => event.type === "accept");
}

async function historyForCandidate(candidateId) {
  const accepted = (await getDeveloperHistory()).find(event => event.candidateId === candidateId);
  return accepted ? { usedBefore: true, projectName: accepted.projectName || accepted.projectId, candidateName: accepted.candidateName || candidateId } : { usedBefore: false };
}

async function developerHistorySummary() {
  const history = await getDeveloperHistory();
  if (!history.length) return null;
  const latest = history[0];
  return { message: `You previously accepted “${latest.candidateName || latest.candidateId}” in ${latest.projectName || latest.projectId}.`, projectName: latest.projectName || latest.projectId, candidateName: latest.candidateName || latest.candidateId };
}

async function syncProjectToDatabase() {
  if (!pool) return;
  const client = await pool.connect();
  try {
    await client.query("BEGIN");
    await client.query("INSERT INTO projects (id, name) VALUES ($1, $2) ON CONFLICT (id) DO UPDATE SET name = EXCLUDED.name, updated_at = CURRENT_TIMESTAMP", [activeProject, activeName]);
    for (const [filePath, content] of activeFiles) {
      const vector = `[${addEmbedding(content).join(",")}]`;
      await client.query(
        "INSERT INTO project_files (project_id, path, content, embedding) VALUES ($1, $2, $3, $4::vector) ON CONFLICT (project_id, path) DO UPDATE SET content = EXCLUDED.content, embedding = EXCLUDED.embedding",
        [activeProject, filePath, content, vector]
      );
    }
    for (const rule of activeRules) {
      const vector = `[${addEmbedding(`${rule.name}: ${rule.text}`).join(",")}]`;
      await client.query(
        "INSERT INTO business_rules (project_id, rule_id, name, rule_text, mandatory, embedding) VALUES ($1, $2, $3, $4, $5, $6::vector) ON CONFLICT (project_id, rule_id) DO UPDATE SET name = EXCLUDED.name, rule_text = EXCLUDED.rule_text, mandatory = EXCLUDED.mandatory, embedding = EXCLUDED.embedding",
        [activeProject, rule.id, rule.name, rule.text, rule.mandatory, vector]
      );
    }
    for (const test of activeTests) {
      await client.query(
        "INSERT INTO project_tests (project_id, test_id, name, balance, rate, expected_rate, expected_interest) VALUES ($1, $2, $3, $4, $5, $6, $7) ON CONFLICT (project_id, test_id) DO UPDATE SET name = EXCLUDED.name, balance = EXCLUDED.balance, rate = EXCLUDED.rate, expected_rate = EXCLUDED.expected_rate, expected_interest = EXCLUDED.expected_interest",
        [activeProject, test.id, test.name, test.balance, test.rate, test.expectedRate || null, test.expectedInterest || null]
      );
    }
    for (const loan of activeLoans) {
      await client.query(
        "INSERT INTO loan_records (project_id, loan_id, balance, rate) VALUES ($1, $2, $3, $4) ON CONFLICT (project_id, loan_id) DO UPDATE SET balance = EXCLUDED.balance, rate = EXCLUDED.rate",
        [activeProject, loan.id, loan.balance, loan.rate]
      );
    }
    await client.query("DELETE FROM project_files WHERE project_id = $1 AND path <> ALL($2::text[])", [activeProject, Array.from(activeFiles.keys())]);
    await client.query("DELETE FROM business_rules WHERE project_id = $1 AND rule_id <> ALL($2::text[])", [activeProject, activeRules.map(rule => rule.id)]);
    await client.query("DELETE FROM project_tests WHERE project_id = $1 AND test_id <> ALL($2::text[])", [activeProject, activeTests.map(test => test.id)]);
    await client.query("DELETE FROM loan_records WHERE project_id = $1 AND loan_id <> ALL($2::text[])", [activeProject, activeLoans.map(loan => loan.id)]);
    await client.query("COMMIT");
  } catch (error) {
    await client.query("ROLLBACK");
    throw error;
  } finally {
    client.release();
  }
}

async function hydrateProject() {
  if (!pool) return;
  await pool.query("SELECT 1");
  databaseStatus = "connected";
  const project = await pool.query("SELECT id, name FROM projects ORDER BY updated_at DESC LIMIT 1");
  if (!project.rows.length) {
    databaseStatus = "connected; no seeded project found";
    return;
  }
  const row = project.rows[0];
  const [files, rules, tests, loans] = await Promise.all([
    pool.query("SELECT path, content FROM project_files WHERE project_id = $1 ORDER BY path", [row.id]),
    pool.query("SELECT rule_id, name, rule_text, mandatory FROM business_rules WHERE project_id = $1 ORDER BY rule_id", [row.id]),
    pool.query("SELECT test_id, name, balance, rate, expected_rate, expected_interest FROM project_tests WHERE project_id = $1 ORDER BY test_id", [row.id]),
    pool.query("SELECT loan_id, balance, rate FROM loan_records WHERE project_id = $1 ORDER BY loan_id", [row.id])
  ]);
  if (!files.rows.length) {
    databaseStatus = "connected; selected project has no code files";
    return;
  }
  activeProject = row.id;
  activeName = row.name;
  activeLabel = row.id === "sample-loan" ? "sample/mock data" : "user-provided project";
  activeFiles = new Map(files.rows.map(file => [file.path.replace(/\\/g, "/"), file.content]));
  activeMainSource = findMainSource(activeFiles) || MAIN_SOURCE;
  activeRules = rules.rows.map(rule => ({ id: rule.rule_id, name: rule.name, text: rule.rule_text, mandatory: rule.mandatory }));
  activeTests = tests.rows.map(test => ({
    id: test.test_id,
    name: test.name,
    balance: String(test.balance),
    rate: String(test.rate),
    expectedRate: test.expected_rate === null ? undefined : String(test.expected_rate),
    expectedInterest: test.expected_interest === null ? undefined : String(test.expected_interest)
  }));
  activeLoans = loans.rows.map(loan => ({ id: loan.loan_id, balance: String(loan.balance), rate: String(loan.rate) }));
}

async function handle(req, res) {
  const url = new URL(req.url, `http://${req.headers.host || "localhost"}`);
  if (req.method === "GET" && url.pathname === "/api/health") {
    const cobc = await runProcess(COBOL_COMPILER, ["--version"], "", 10000, undefined, getCompilerEnvironment());
    const docker = await runProcess("docker", ["--version"]);
    let db = databaseStatus;
    if (pool) {
      try {
        await pool.query("SELECT 1");
        databaseStatus = db = "connected";
      } catch (error) {
        databaseStatus = db = `error: ${error.message}`;
      }
    }
    const modelStatus = runtimeModelConfig.localBaseUrl ? await probeOllamaModels(runtimeModelConfig.localBaseUrl) : null;
    const localConfigured = Boolean(runtimeModelConfig.localBaseUrl && runtimeModelConfig.localModel);
    return sendJson(res, 200, {
      app: "YAPBYTE ALPHONSO",
      cobolCompiler: cobc.exitCode === 0 ? "available" : "unavailable",
      compilerDetail: cobc.exitCode === 0 ? cobc.stdout.trim().split(/\r?\n/)[0] : "GnuCOBOL (cobc) is not installed.",
      docker: docker.exitCode === 0 ? "available" : "unavailable",
      executionMode: docker.exitCode === 0 ? "Timed subprocess; Docker is detected but not used." : "Timed subprocess fallback; Docker is unavailable.",
      database: db,
      model: process.env.AI_API_KEY && process.env.AI_BASE_URL && process.env.FAST_MODEL_NAME
        ? "Configured gateway available when requested"
        : localConfigured
          ? (modelStatus?.reachable ? `COBOL-Coder connected (${runtimeModelConfig.localModel})` : `COBOL-Coder configured (${runtimeModelConfig.localModel}), Ollama offline; mock fallback active.`)
          : "No configured model; local retrieval fallback is active.",
      localModel: localConfigured
        ? (modelStatus?.reachable ? (modelStatus.modelInstalled ? "Connected" : "Ollama reachable; model not pulled") : "Configured (Ollama offline)")
        : "Not configured; retrieval-only fallback will be used.",
      modelStatus: modelStatus || {
        configured: false,
        reachable: false,
        huggingFaceRepo: DEFAULT_HF_COBOL_REPO,
        recommendedOllamaModel: DEFAULT_OLLAMA_MODEL,
        recommendedBaseUrl: DEFAULT_OLLAMA_BASE_URL,
        pullCommand: `ollama pull ${DEFAULT_OLLAMA_MODEL}`
      },
      routes: {
        fast: process.env.FAST_MODEL_NAME || "",
        strong: process.env.STRONG_MODEL_NAME || "",
        review: process.env.REVIEW_MODEL_NAME || "",
        local: runtimeModelConfig.localModel || ""
      },
      tavus: Boolean(process.env.TAVUS_API_KEY && process.env.TAVUS_REPLICA_ID && process.env.TAVUS_PERSONA_ID),
      sampleLabel: "sample/mock data"
    });
  }
  if (req.method === "GET" && url.pathname === "/api/model/status") {
    return sendJson(res, 200, await probeOllamaModels(runtimeModelConfig.localBaseUrl));
  }
  if (req.method === "POST" && url.pathname === "/api/model/config") {
    const body = await readJsonBody(req);
    if (body.baseUrl !== undefined) runtimeModelConfig.localBaseUrl = String(body.baseUrl || "").trim();
    if (body.model !== undefined) runtimeModelConfig.localModel = String(body.model || "").trim();
    modelCache.clear();
    return sendJson(res, 200, await probeOllamaModels(runtimeModelConfig.localBaseUrl));
  }
  if (req.method === "POST" && url.pathname === "/api/model/test") {
    const body = await readJsonBody(req).catch(() => ({}));
    const baseUrl = String(body.baseUrl || runtimeModelConfig.localBaseUrl || DEFAULT_OLLAMA_BASE_URL).trim();
    const model = String(body.model || runtimeModelConfig.localModel || DEFAULT_OLLAMA_MODEL).trim();
    const prompt = String(body.prompt || "In one short sentence, explain why MOVE PIC X(10) TO PIC 9(7)V99 causes a COBOL bug.").trim();
    const started = Date.now();
    try {
      const reply = await callModel(baseUrl, model, "", "You are COBOL-Coder, an expert COBOL maintenance assistant.", prompt, { bypassCache: true, timeoutMs: 25000 });
      return sendJson(res, 200, { ok: true, model, baseUrl: normalizeOpenAiBaseUrl(baseUrl).replace(/\/$/, ""), latencyMs: Date.now() - started, reply });
    } catch (error) {
      return sendJson(res, 502, {
        ok: false,
        model,
        baseUrl,
        latencyMs: Date.now() - started,
        error: error.message,
        hint: `Install Ollama and run: ollama pull ${model}`
      });
    }
  }
  if (req.method === "GET" && url.pathname === "/api/project") return sendJson(res, 200, makeProject());
  if (req.method === "GET" && url.pathname === "/api/audit") return sendJson(res, 200, { events: await getAudit(), storage: pool ? databaseStatus : "In memory only; lost when server stops." });

  if (req.method === "POST" && url.pathname === "/api/video-call") {
    const body = await readJsonBody(req);
    const question = String(body.question || "").trim().slice(0, 1000);
    const projectContext = Array.from(activeFiles.entries()).map(([file, content]) => `FILE: ${file}\n${content}`).join("\n\n").slice(0, 24000);
    if (!projectContext) return sendJson(res, 400, { error: "Load a project with source files before starting a call." });
    if (!process.env.TAVUS_API_KEY || !process.env.TAVUS_REPLICA_ID || !process.env.TAVUS_PERSONA_ID) {
      const mainCode = activeFiles.get(activeMainSource) || Array.from(activeFiles.values())[0] || "";
      const analysis = analyzeCobolWorkflow(mainCode, activeMainSource || "program.cbl");
      let scriptLines = [
        `Hi! I'm reviewing ${activeName} (${activeMainSource || "COBOL source"}).`,
        `Issue spotted on line ${analysis.patch.beforeLine}: ${analysis.bugTitle}.`,
        analysis.story.narrative,
        `Recommended fix: ${analysis.patch.explanation}`
      ];
      let modelUsed = "Mock Demo Persona";
      const aiScript = await tryCobolModelJson(
        "fast",
        "Return JSON only: {\"scriptLines\":[\"line 1\",\"line 2\",\"line 3\",\"line 4\"]}. Write 4 concise spoken sentences explaining this COBOL program and bug.",
        `Project: ${activeName}\nQuestion: ${question || "Explain this COBOL code"}\nSource:\n${projectContext.slice(0, 4000)}`,
        activeLocalOnly
      );
      if (aiScript?.parsed && Array.isArray(aiScript.parsed.scriptLines) && aiScript.parsed.scriptLines.length >= 2) {
        scriptLines = aiScript.parsed.scriptLines.slice(0, 5).map(item => String(item));
        modelUsed = aiScript.modelUsed;
      }
      return sendJson(res, 200, {
        mock: true,
        personaName: `Mango AI Explainer (${modelUsed})`,
        modelUsed,
        project: activeName,
        question: question || "Walk me through the bug in this COBOL code",
        summary: scriptLines.join(" "),
        scriptLines
      });
    }
    const conversationalContext = [
      `You are Mango, a helpful COBOL code explainer. Answer questions using the current project source below. Explain code accurately and in plain language. If the source does not support an answer, say so. Do not claim to compile, run, or test code. Project: ${activeName} (${activeLabel}).`,
      question ? `The user wants to discuss: ${question}` : "Invite the user to ask a question about this project's code.",
      "Current project source:", projectContext
    ].join("\n\n");
    const response = await fetch(TAVUS_API_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json", "x-api-key": process.env.TAVUS_API_KEY },
      body: JSON.stringify({
        replica_id: process.env.TAVUS_REPLICA_ID,
        persona_id: process.env.TAVUS_PERSONA_ID,
        conversation_name: `Mango code help - ${activeName}`.slice(0, 100),
        conversational_context: conversationalContext,
        custom_greeting: "Hi! I have the current project code in context. What would you like me to explain?"
      }),
      signal: AbortSignal.timeout(20000)
    });
    const result = await response.json().catch(() => ({}));
    if (!response.ok) return sendJson(res, 502, { error: result.message || result.error || `Tavus could not create a conversation (HTTP ${response.status}). Check your Tavus API key, replica, and persona configuration.` });
    if (typeof result.conversation_url !== "string" || !result.conversation_url.startsWith("https://")) {
      return sendJson(res, 502, { error: "Tavus returned no valid conversation URL." });
    }
    return sendJson(res, 200, { conversationUrl: result.conversation_url });
  }

  if (req.method === "POST" && url.pathname === "/api/sample-project") {
    const project = await restoreSampleProject();
    return sendJson(res, 200, project);
  }

  if (req.method === "POST" && url.pathname === "/api/demo-datatype-project") {
    const project = await restoreDatatypeDemoProject();
    return sendJson(res, 200, project);
  }

  if (req.method === "POST" && url.pathname === "/api/workflow-analyze") {
    const body = await readJsonBody(req);
    const code = String(body.code || "").trim();
    if (!code) return sendJson(res, 400, { error: "Enter a COBOL code snippet to analyze." });
    const extraFiles = Array.from(activeFiles.entries())
      .filter(([filePath]) => filePath !== activeMainSource)
      .map(([, content]) => content);
    const analysis = analyzeCobolWorkflow(code, String(body.filename || activeMainSource || "snippet.cbl"), extraFiles);
    let modelUsed = "Deterministic / Mock Analyzer";
    if (!body.mockOnly) {
      const ai = await tryCobolModelJson(
        "fast",
        "You are COBOL-Coder. Return JSON only: {\"bugTitle\":\"...\",\"bugDetail\":\"...\",\"narrative\":\"...\",\"patchExplanation\":\"...\",\"afterText\":\"...\"}. Explain the COBOL code like a clear story and give a safe fix.",
        `COBOL source (${analysis.filename}):\n${code.slice(0, 6000)}\n\nStatic hint: ${analysis.bugTitle} at line ${analysis.patch.beforeLine}.`,
        Boolean(body.localOnly || activeLocalOnly)
      );
      if (ai?.parsed) {
        if (typeof ai.parsed.bugTitle === "string" && ai.parsed.bugTitle.trim()) analysis.bugTitle = ai.parsed.bugTitle.trim().slice(0, 140);
        if (typeof ai.parsed.bugDetail === "string" && ai.parsed.bugDetail.trim()) analysis.bugDetail = ai.parsed.bugDetail.trim().slice(0, 600);
        if (typeof ai.parsed.narrative === "string" && ai.parsed.narrative.trim()) analysis.story.narrative = ai.parsed.narrative.trim().slice(0, 800);
        if (typeof ai.parsed.patchExplanation === "string" && ai.parsed.patchExplanation.trim()) analysis.patch.explanation = ai.parsed.patchExplanation.trim().slice(0, 400);
        if (typeof ai.parsed.afterText === "string" && ai.parsed.afterText.trim()) analysis.patch.afterText = ai.parsed.afterText.trim().slice(0, 600);
        modelUsed = ai.modelUsed;
      }
    }
    return sendJson(res, 200, { ...analysis, modelUsed });
  }

  if (req.method === "POST" && url.pathname === "/api/upload") {
    const body = await readJsonBody(req, 5 * 1024 * 1024);
    if (typeof body.archive !== "string" || body.archive.length > MAX_UPLOAD_BYTES * 1.5) return sendJson(res, 400, { error: "Upload must be a ZIP smaller than 3 MB." });
    const archive = Buffer.from(body.archive, "base64");
    if (archive.length > MAX_UPLOAD_BYTES) return sendJson(res, 400, { error: "Upload must be a ZIP smaller than 3 MB." });
    let zip;
    try {
        zip = await JSZip.loadAsync(archive);
    } catch (error) {
        throw new Error(`Invalid ZIP archive: ${error.message}`);
    }
    const files = new Map();
    let uncompressedBytes = 0;
    for (const [entryName, entry] of Object.entries(zip.files)) {
      const safeName = normalizeZipPath(entryName);
      if (!safeName || entry.dir || !isCobolPath(safeName)) continue;
        if (entry._data && entry._data.uncompressedSize > 512 * 1024) continue;
      const content = await entry.async("string");
        const fileBytes = Buffer.byteLength(content, "utf8");
        if (fileBytes > 512 * 1024 || uncompressedBytes + fileBytes > 3 * 1024 * 1024) continue;
        uncompressedBytes += fileBytes;
      files.set(safeName, content);
    }
    if (!files.size) return sendJson(res, 400, { error: "The ZIP contains no supported COBOL subset files (.cbl, .cob, .cpy, .copy)." });
    activeFiles = files;
    activeMainSource = findMainSource(files);
    activeProject = `upload-${crypto.randomUUID()}`;
    activeName = String(body.name || "Uploaded COBOL project").slice(0, 100);
    activeLabel = "user-provided project";
    activeRules = [];
    activeTests = [];
    activeLoans = [];
    clearCurrentCandidates();
    try {
      await syncProjectToDatabase();
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
    }
    await persistAudit({ type: "project_uploaded", files: Array.from(files.keys()), label: "user-provided project" });
    return sendJson(res, 200, makeProject());
  }

  if (req.method === "POST" && url.pathname === "/api/ask") {
    const body = await readJsonBody(req);
    const question = String(body.question || "").trim();
    if (!question) return sendJson(res, 400, { error: "Enter a question about the project." });
    const requestedFile = String(body.file || "").trim();
    if (requestedFile && !activeFiles.has(requestedFile)) return sendJson(res, 404, { error: "That file is not part of the currently loaded project." });
    const citations = retrieve(question, requestedFile || undefined);
    try {
      const localOnly = Boolean(body.localOnly || activeLocalOnly);
      const answer = await askConfiguredModel(question, citations, localOnly);
      if (answer) return sendJson(res, 200, { answer: answer.answer, mode: answer.mode, citations, history: await developerHistorySummary() });
    } catch (error) {
      const evidence = citations.filter(item => item.excerpt);
      return sendJson(res, 200, {
        answer: `Configured model request failed (${error.message}). ${evidence.length ? `Local retrieval found ${evidence.length} evidence excerpt(s); this is not a generated answer.` : "No local evidence was found."}`,
        mode: "Offline local retrieval after model error",
        citations: evidence,
        history: await developerHistorySummary()
      });
    }
    const evidence = citations.filter(item => item.excerpt);
    if (activeProject === "demo-datatype-bug" && evidence.length) {
      return sendJson(res, 200, {
        answer: `Mock AI Story Assistant: In ${DATATYPE_MAIN_SOURCE}, RAW-BALANCE-INPUT and RAW-RATE-INPUT are declared as PIC X alphanumeric text, then moved straight into implied-decimal numeric fields (PIC 9(7)V99 and PIC 9(2)V99) inside PARSE-AND-COMPUTE without FUNCTION NUMVAL / TEST-NUMVAL. Review the cited lines below.`,
        mode: "Mock AI Story & Citation Explainer",
        citations: evidence,
        history: await developerHistorySummary()
      });
    }
    return sendJson(res, 200, {
      answer: evidence.length
        ? `Local retrieval found ${evidence.length} relevant code/rule excerpt(s). This is an evidence summary, not a generated model answer. Review the cited lines below; the local model is not configured.`
        : "No relevant code or business-rule evidence was found. The local model is not configured.",
      mode: "Offline local retrieval (no model response)",
      citations: evidence,
      history: await developerHistorySummary()
    });
  }

  if (req.method === "POST" && url.pathname === "/api/fixes") {
    const body = await readJsonBody(req);
    validateWeights(body.weights);
    if (body.localOnly !== undefined && typeof body.localOnly !== "boolean") throw new Error("localOnly must be a boolean.");
    if (body.rules !== undefined && (!Array.isArray(body.rules) || body.rules.some(rule => !rule || typeof rule.id !== "string" || !rule.id.trim() || typeof rule.name !== "string" || !rule.name.trim() || typeof rule.text !== "string" || !rule.text.trim() || typeof rule.mandatory !== "boolean") || new Set(body.rules.map(rule => rule.id)).size !== body.rules.length)) {
      throw new Error("Every business rule requires a string id, name, text, and a boolean mandatory value.");
    }
    const unavailableReason = candidateUnavailableReason();
    if (unavailableReason) {
      clearCurrentCandidates();
      return sendJson(res, 409, { error: unavailableReason });
    }
    if (activeProject !== "demo-datatype-bug") {
      const compiler = await runProcess(COBOL_COMPILER, ["--version"], "", 10000, undefined, getCompilerEnvironment());
      if (compiler.exitCode !== 0 && !body.demoFallback) {
        clearCurrentCandidates();
        return sendJson(res, 503, { error: "GnuCOBOL is required to compile and measure candidate fixes. Install/configure cobc, then retry." });
      }
      if (compiler.exitCode !== 0 && body.demoFallback) {
        if (Array.isArray(body.rules)) activeRules = body.rules;
        if (typeof body.localOnly === "boolean") activeLocalOnly = body.localOnly;
        currentCandidates = candidates.map(c => ({ ...c }));
        currentCandidatesProjectId = activeProject;
        currentCandidatesSource = activeFiles.get(activeMainSource);
        const mockResults = currentCandidates.map((candidate, idx) => {
          const source = makeCandidateSource(candidate);
          const tests = activeTests.map(t => ({
            ...t,
            actualRate: t.expectedRate || t.rate,
            actual: t.expectedInterest,
            status: "Passed",
            output: `RATE=${t.expectedRate || t.rate} | INTEREST=${t.expectedInterest} [Mock Demo]`
          }));
          const ruleImpacts = impactReport(tests, activeRules, "Passed");
          const score = calculateScore(tests, ruleImpacts, "Passed");
          return {
            ...candidate,
            rank: idx + 1,
            score,
            diff: source ? { before: BUGGY_LINE, after: candidate.replacement } : null,
            source,
            compile: { status: "Passed", output: "[Mock GnuCOBOL] Compiled loan-main.cbl cleanly." },
            tests,
            ruleImpacts,
            reviewNote: "[Mock AI Review] Verified percentage conversion candidate.",
            blocked: ruleImpacts.some(rule => rule.mandatory && rule.status !== "Preserved"),
            canAccept: true,
            acceptReason: ""
          };
        });
        await Promise.all(mockResults.map(async candidate => { candidate.history = await historyForCandidate(candidate.id); }));
        await persistAudit({ type: "fix_candidates_run", candidates: mockResults.map(item => ({ id: item.id, score: item.score, compile: item.compile.status })) });
        return sendJson(res, 200, {
          generationMode: "Mock Demo Fallback (cobc not installed locally)",
          reviewNote: "Mock independent review verified percentage divisor candidates.",
          candidates: mockResults,
          weights: activeWeights,
          executionMode: "Mock verification fallback for demo."
        });
      }
    }
    if (Array.isArray(body.rules)) activeRules = body.rules;
    if (typeof body.localOnly === "boolean") activeLocalOnly = body.localOnly;
    try {
      await syncProjectToDatabase();
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
    }
    const localOnly = Boolean(body.localOnly || activeLocalOnly);
    const run = await runCandidates(body.weights, localOnly);
    await Promise.all(run.candidates.map(async candidate => { candidate.history = await historyForCandidate(candidate.id); }));
    await persistAudit({ type: "fix_candidates_run", candidates: run.candidates.map(item => ({ id: item.id, score: item.score, compile: item.compile.status })) });
    return sendJson(res, 200, { ...run, weights: activeWeights, executionMode: "GnuCOBOL subprocess with timeout; Docker is unavailable in this environment." });
  }

  if (req.method === "POST" && url.pathname === "/api/decision") {
    const body = await readJsonBody(req);
    const candidate = currentCandidates.find(item => item.id === body.candidateId);
    if (!["accept", "reject"].includes(body.action)) return sendJson(res, 400, { error: "Choose Accept or Reject." });
    if (!candidate) return sendJson(res, 409, { error: "No verified candidate is active for this project. Run candidates before making a decision." });
    if (currentCandidatesProjectId !== activeProject || currentCandidatesSource !== activeFiles.get(activeMainSource)) {
      clearCurrentCandidates();
      return sendJson(res, 409, { error: "The active project changed after these candidates were verified. Run candidates again before making a decision." });
    }
    if (body.action === "accept") {
      const source = makeCandidateSource(candidate);
      let verification;
      if (activeProject === "demo-datatype-bug") {
        const tests = (candidate.mockTests || []).map(t => ({ ...t }));
        const ruleImpacts = evaluateDatatypeRules(tests, activeRules);
        verification = { compile: candidate.compile, tests, ruleImpacts };
      } else if (body.demoFallback) {
        const tests = activeTests.map(t => ({ ...t, actualRate: t.expectedRate || t.rate, actual: t.expectedInterest, status: "Passed", output: "Mock demo pass" }));
        verification = { compile: { status: "Passed", output: "[Mock GnuCOBOL] Passed" }, tests, ruleImpacts: impactReport(tests, activeRules, "Passed") };
      } else {
        verification = source ? await verifySource(source, activeTests) : null;
      }
      if (!verification || !activeTests.length || verification.compile.status !== "Passed" || verification.tests.some(test => test.status !== "Passed") || verification.ruleImpacts.some(rule => rule.mandatory && rule.status !== "Preserved")) {
        return sendJson(res, 409, { error: "This candidate cannot be applied: every supplied test must pass and no mandatory rule may be violated. Verification is unavailable or incomplete." });
      }
      const previousSource = activeFiles.get(activeMainSource);
      activeFiles.set(activeMainSource, source);
      try {
        await syncProjectToDatabase();
      } catch (error) {
        databaseStatus = `error: ${error.message}`;
      }
      const decisionEvent = await persistAudit({ type: body.action, candidateId: candidate.id, candidateName: candidate.name, previousSource, appliedSource: source, sampleLabel: activeLabel });
      return sendJson(res, 200, { event: decisionEvent, project: makeProject() });
    }
    const event = await persistAudit({ type: body.action, candidateId: candidate.id, candidateName: candidate.name, sampleLabel: activeLabel });
    return sendJson(res, 200, { event, project: makeProject() });
  }

  if (req.method === "POST" && url.pathname === "/api/revert") {
    const events = await getAudit();
    const reverted = new Set(events.filter(event => event.type === "revert").map(event => String(event.reverts)));
    const currentSource = activeFiles.get(activeMainSource);
    const accepted = events.find(event => event.type === "accept" && event.projectId === activeProject && !reverted.has(String(event.id)) && currentSource === event.appliedSource);
    if (!accepted || typeof accepted.previousSource !== "string" || typeof accepted.appliedSource !== "string") {
      return sendJson(res, 409, { error: "There is no reversible accepted fix for this project." });
    }
    if (activeFiles.get(activeMainSource) !== accepted.appliedSource) {
      return sendJson(res, 409, { error: "The active source has changed since that acceptance; automatic revert would overwrite newer work." });
    }
    activeFiles.set(activeMainSource, accepted.previousSource);
    try {
      await syncProjectToDatabase();
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
    }
    const event = await persistAudit({ type: "revert", reverts: accepted.id, candidateId: accepted.candidateId, candidateName: accepted.candidateName });
    return sendJson(res, 200, { event, project: makeProject() });
  }

  if (req.method === "POST" && url.pathname === "/api/regression") {
    if (!activeTests.length) return sendJson(res, 409, { error: "No regression tests are configured for this project. The sample tests will not be applied to uploaded code." });
    if (activeProject === "demo-datatype-bug") {
      const source = (activeFiles.get(activeMainSource) || "").replace(/\r\n/g, "\n");
      const isBuggy = source.includes(DATATYPE_BUG_BLOCK);
      const hasGuardedFix = source.includes("TEST-NUMVAL");
      const tests = isBuggy
        ? [
            { id: "dt-standard", name: "Standard decimal text input", balance: "1000.00", rate: "5.00", expectedRate: "5.00", expectedInterest: "50.00", actual: "5001.40", actualRate: "5.00", status: "Failed", output: "Corrupted decimal '.' byte in raw MOVE into PIC 9(7)V99." },
            { id: "dt-fractional", name: "Fractional balance & rate text", balance: "2500.50", rate: "4.25", expectedRate: "4.25", expectedInterest: "106.27", actual: "1062.91", actualRate: "4.25", status: "Failed", output: "Implied decimal V99 shifted by literal '.' in PIC X." },
            { id: "dt-invalid", name: "Malformed non-numeric input", balance: "INVALID", rate: "8.00", expectedRate: "0.00", expectedInterest: "0.00", actual: "ABEND", actualRate: "ABEND", status: "Failed", output: "Runtime S0C7 data exception on 'INVALID'." }
          ]
        : hasGuardedFix
          ? demoDatatypeCandidates[0].mockTests.map(t => ({ ...t }))
          : demoDatatypeCandidates[1].mockTests.map(t => ({ ...t }));
      const compile = { status: "Passed", output: "[Mock GnuCOBOL] Compiled active datatype-loan.cbl cleanly." };
      const ruleImpacts = evaluateDatatypeRules(tests, activeRules);
      await persistAudit({ type: "regression_run", compile: compile.status, tests: tests.map(test => ({ id: test.id, status: test.status })) });
      return sendJson(res, 200, { compile, tests, ruleImpacts });
    }
    const body = await readJsonBody(req).catch(() => ({}));
    const compiler = await runProcess(COBOL_COMPILER, ["--version"], "", 10000, undefined, getCompilerEnvironment());
    if (compiler.exitCode !== 0 && !body.demoFallback) return sendJson(res, 503, { error: "GnuCOBOL is required to run regression tests. Install/configure cobc, then retry." });
    const source = activeMainSource ? activeFiles.get(activeMainSource) : null;
    if (!source) return sendJson(res, 409, { error: "No main COBOL source file is selected for regression testing." });
    if (compiler.exitCode !== 0 && body.demoFallback) {
      const hasBug = source.includes(BUGGY_LINE);
      const tests = activeTests.map(t => {
        const buggyVal = (Number(t.balance) * Number(t.rate)).toFixed(2);
        const actual = hasBug ? buggyVal : t.expectedInterest;
        const passed = Number(actual) === Number(t.expectedInterest);
        return { ...t, actualRate: t.expectedRate || t.rate, actual, status: passed ? "Passed" : "Failed", output: `RATE=${t.rate} | INTEREST=${actual} [Mock Demo]` };
      });
      const compile = { status: "Passed", output: "[Mock GnuCOBOL] Compiled active source cleanly." };
      const ruleImpacts = impactReport(tests, activeRules, "Passed");
      await persistAudit({ type: "regression_run", compile: compile.status, tests: tests.map(test => ({ id: test.id, status: test.status })) });
      return sendJson(res, 200, { compile, tests, ruleImpacts });
    }
    const outcome = await verifySource(source, activeTests);
    await persistAudit({ type: "regression_run", compile: outcome.compile.status, tests: outcome.tests.map(test => ({ id: test.id, status: test.status })) });
    return sendJson(res, 200, {
      compile: outcome.compile,
      tests: outcome.tests,
      ruleImpacts: outcome.ruleImpacts
    });
  }

  if (req.method === "POST" && url.pathname === "/api/story") {
    const body = await readJsonBody(req);
    if (activeProject === "demo-datatype-bug") {
      const loan = activeLoans.find(item => item.id === body.loanId) || activeLoans[0];
      if (!loan) return sendJson(res, 400, { error: "Choose one of the sample loan records." });
      const story = buildDatatypeStory(loan);
      const sourceText = Array.from(activeFiles.entries()).map(([f, c]) => `${f}:\n${c}`).join("\n\n");
      const ai = await tryCobolModelJson(
        "fast",
        "You are COBOL-Coder explaining legacy COBOL like a story. Return JSON only: {\"aiNarrative\":\"...\",\"sceneNotes\":[\"...\",\"...\"]}.",
        `Explain ${loan.id} (balance=${loan.balance}, rate=${loan.rate}) flowing through:\n${sourceText.slice(0, 4000)}`,
        activeLocalOnly
      );
      if (ai?.parsed && typeof ai.parsed.aiNarrative === "string" && ai.parsed.aiNarrative.trim()) {
        story.aiNarrative = ai.parsed.aiNarrative.trim().slice(0, 900);
        story.mode = `COBOL-Coder Story (${ai.modelUsed})`;
        story.modelUsed = ai.modelUsed;
      } else {
        story.modelUsed = "Mock AI Story Engine";
      }
      return sendJson(res, 200, story);
    }
    if (activeProject !== "sample-loan") return sendJson(res, 409, { error: "Loan story mode uses only the bundled sample loan records. Load the sample project to run the real sample replay." });
    const compiler = await runProcess(COBOL_COMPILER, ["--version"], "", 10000, undefined, getCompilerEnvironment());
    if (compiler.exitCode !== 0 && !body.demoFallback) return sendJson(res, 503, { error: "GnuCOBOL is required to run loan story mode. Install/configure cobc, then retry." });
    const loan = activeLoans.find(item => item.id === body.loanId);
    if (!loan) return sendJson(res, 400, { error: "Choose one of the sample loan records." });
    if (compiler.exitCode !== 0 && body.demoFallback) {
      const buggyInterest = (Number(loan.balance) * Number(loan.rate)).toFixed(2);
      const fixedInterest = (Number(loan.balance) * Number(loan.rate) / 100).toFixed(2);
      return sendJson(res, 200, {
        loanId: loan.id,
        sampleLabel: "sample/mock data (demo fallback)",
        mode: "AI-Generated Story (Mock Demo)",
        executionStatus: "Mocked",
        aiNarrative: `In loan-main.cbl, CALCULATE-INTEREST accepts balance ${loan.balance} and rate ${loan.rate}%, then multiplies them directly without dividing by 100—charging ${buggyInterest} instead of ${fixedInterest}.`,
        flowchart: [
          { id: "s1", step: "01", paragraph: "MAIN", title: "Program Entry", status: "ok", dataTypeIn: loan.id, dataTypeOut: "PERFORM", codeLine: "PERFORM CALCULATE-INTEREST", storyDetail: `Starts loan calculation for ${loan.id}.` },
          { id: "s2", step: "02", paragraph: "CALCULATE-INTEREST", title: "Accept Inputs", status: "info", dataTypeIn: `${loan.balance} / ${loan.rate}%`, dataTypeOut: "PIC 9V99", codeLine: "ACCEPT INTEREST-RATE", storyDetail: `Reads balance ${loan.balance} and rate ${loan.rate}%.` },
          { id: "s3", step: "03", paragraph: "CALCULATE-INTEREST", title: "Missing / 100 Bug", status: "bug", dataTypeIn: `${loan.balance} * ${loan.rate}`, dataTypeOut: buggyInterest, codeLine: BUGGY_LINE, storyDetail: `Multiplies unscaled rate ${loan.rate}, producing ${buggyInterest} instead of ${fixedInterest}.` },
          { id: "s4", step: "04", paragraph: "DISPLAY-RESULT", title: "Statement Output", status: "warn", dataTypeIn: buggyInterest, dataTypeOut: `Expected ${fixedInterest}`, codeLine: "DISPLAY \"INTEREST=\" INTEREST-AMOUNT", storyDetail: `Displays ${buggyInterest} unless patched to divide by 100.` }
        ],
        replays: candidates.map(c => ({ name: c.name, compile: "Passed", interest: fixedInterest, output: `RATE=${loan.rate} | INTEREST=${fixedInterest} [Mock Demo]` })),
        scenes: [
          { title: "Loan record loaded", value: `Balance ${loan.balance}; entered rate ${loan.rate}%`, source: "sample loan record" },
          { title: "Rate read by program", value: `${loan.rate}%`, source: `${MAIN_SOURCE}:13` },
          { title: "Buggy interest calculated", value: buggyInterest, source: `${MAIN_SOURCE}:14 · missing / 100` }
        ]
      });
    }
    const sampleFiles = getSampleFiles();
    const sampleSource = sampleFiles.get(MAIN_SOURCE);
    const storyTest = { id: loan.id, name: loan.id, balance: loan.balance, rate: loan.rate, expectedInterest: "not supplied" };
    const buggyRun = await verifySource(sampleSource, [storyTest], sampleFiles, MAIN_SOURCE);
    const replays = await Promise.all(candidates.map(async candidate => {
      const candidateSource = sampleSource.includes(BUGGY_LINE) ? sampleSource.replace(BUGGY_LINE, candidate.replacement) : null;
      if (!candidateSource) return { name: candidate.name, compile: "Unknown", interest: "Unknown", output: "The sample candidate patch does not apply to this source." };
      const replay = await verifySource(candidateSource, [storyTest], sampleFiles, MAIN_SOURCE);
      return {
        name: candidate.name,
        compile: replay.compile.status,
        interest: replay.tests[0] ? replay.tests[0].actual : "Unknown",
        output: replay.compile.status === "Passed" && replay.tests[0] ? replay.tests[0].output : replay.compile.output
      };
    }));
    return sendJson(res, 200, {
      loanId: loan.id,
      sampleLabel: "sample/mock data",
      executionStatus: buggyRun.compile.status,
      replays,
      scenes: [
        { title: "Loan record loaded", value: `Balance ${loan.balance}; entered rate ${loan.rate}%`, source: "sample loan record" },
        { title: "Rate read by program", value: buggyRun.compile.status === "Passed" && buggyRun.tests[0] && buggyRun.tests[0].actualRate !== "Unknown" ? `${buggyRun.tests[0].actualRate}%` : "Unknown", source: `${MAIN_SOURCE} (actual RATE output when compiled)` },
        { title: "Buggy interest calculated", value: buggyRun.compile.status === "Passed" && buggyRun.tests[0] ? buggyRun.tests[0].actual : "Unknown", source: buggyRun.compile.status === "Passed" && buggyRun.tests[0] ? buggyRun.tests[0].output : buggyRun.compile.output }
      ]
    });
  }

  if (req.method === "GET" && url.pathname.startsWith("/vendor/monaco/")) {
    const asset = path.resolve(ROOT, "node_modules", "monaco-editor", url.pathname.slice("/vendor/monaco/".length));
    const packageRoot = path.resolve(ROOT, "node_modules", "monaco-editor") + path.sep;
    if (!asset.startsWith(packageRoot) || !fs.existsSync(asset) || !fs.statSync(asset).isFile()) return sendJson(res, 404, { error: "Asset not found." });
    const types = { ".js": "text/javascript", ".css": "text/css", ".woff2": "font/woff2", ".ttf": "font/ttf", ".map": "application/json" };
    res.writeHead(200, { "Content-Type": types[path.extname(asset)] || "application/octet-stream", "Cache-Control": "public, max-age=3600" });
    return fs.createReadStream(asset).pipe(res);
  }

  if (req.method === "GET" && url.pathname === "/favicon.ico") {
    res.writeHead(204, { "Cache-Control": "public, max-age=86400" });
    return res.end();
  }
  const requested = url.pathname === "/" ? "index.html" : decodeURIComponent(url.pathname.slice(1));
  const staticPath = path.resolve(ROOT, "public", requested);
  const publicRoot = path.resolve(ROOT, "public") + path.sep;
  if (!staticPath.startsWith(publicRoot) || !fs.existsSync(staticPath) || !fs.statSync(staticPath).isFile()) return sendJson(res, 404, { error: "Not found." });
  const ext = path.extname(staticPath);
  const contentTypes = { ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml" };
  res.writeHead(200, { "Content-Type": contentTypes[ext] || "application/octet-stream" });
  fs.createReadStream(staticPath).pipe(res);
}

activeFiles = getSampleFiles();
const server = http.createServer((req, res) => {
  handle(req, res).catch(error => {
    const status = /Request body|JSON object|size|Invalid ZIP archive|score weight|business rule|localOnly/.test(error.message) ? 400 : 500;
    sendJson(res, status, { error: error.message });
  });
});

async function start() {
  if (pool) {
    try {
      await hydrateProject();
    } catch (error) {
      databaseStatus = `error: ${error.message}`;
      console.error(`PostgreSQL initialization failed: ${error.message}`);
    }
  }
  server.listen(PORT, () => {
    console.log(`YAPBYTE ALPHONSO running at http://localhost:${PORT}`);
    if (!process.env.AI_API_KEY) console.log("No AI_API_KEY configured; local retrieval fallback is active.");
    if (!process.env.DATABASE_URL) console.log("DATABASE_URL not configured; audit events are in-memory only.");
  });
}

start();

process.on("SIGINT", async () => {
  server.close();
  if (pool) await pool.end();
  process.exit(0);
});
