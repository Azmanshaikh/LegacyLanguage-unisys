const assert = require("node:assert/strict");
const { spawn } = require("node:child_process");
const http = require("node:http");
const fs = require("node:fs");
const path = require("node:path");
const { after, before, test } = require("node:test");
const JSZip = require("jszip");

const root = path.resolve(__dirname, "..");
let child;
let baseUrl;
let compilerAvailable = false;

async function findFreePort() {
  const listener = http.createServer();
  await new Promise((resolve, reject) => {
    listener.once("error", reject);
    listener.listen(0, "127.0.0.1", resolve);
  });
  const port = listener.address().port;
  await new Promise((resolve, reject) => listener.close(error => error ? reject(error) : resolve()));
  return port;
}

async function waitForServer() {
  const deadline = Date.now() + 15000;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) throw new Error(`Prototype process exited with code ${child.exitCode}.`);
    try {
      const response = await fetch(`${baseUrl}/api/health`);
      if (response.ok) return response.json();
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 150));
  }
  throw new Error("Prototype server did not start within 15 seconds.");
}

async function post(route, body) {
  const response = await fetch(`${baseUrl}${route}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  return { status: response.status, body: await response.json() };
}

before(async () => {
  const port = await findFreePort();
  baseUrl = `http://127.0.0.1:${port}`;
  child = spawn(process.execPath, ["server.js"], {
    cwd: root,
    env: {
      ...process.env,
      PORT: String(port),
      DATABASE_URL: "",
      AI_BASE_URL: "",
      AI_API_KEY: "",
      FAST_MODEL_NAME: "",
      STRONG_MODEL_NAME: "",
      REVIEW_MODEL_NAME: "",
      LOCAL_MODEL_BASE_URL: "",
      LOCAL_MODEL_NAME: ""
    },
    stdio: "ignore",
    windowsHide: true
  });
  const health = await waitForServer();
  compilerAvailable = health.cobolCompiler === "available";
});

after(() => {
  if (child && child.exitCode === null) child.kill();
});

test("serves the app and bundled Monaco editor", async () => {
  const [pageResponse, editorResponse] = await Promise.all([
    fetch(`${baseUrl}/`),
    fetch(`${baseUrl}/vendor/monaco/min/vs/loader.js`)
  ]);
  assert.equal(pageResponse.status, 200);
  assert.match(await pageResponse.text(), /MANGO/);
  assert.equal(editorResponse.status, 200);
  assert.match(editorResponse.headers.get("content-type"), /javascript/);
});

test("sample explorer and Q&A return real source citations", async () => {
  const projectResponse = await fetch(`${baseUrl}/api/project`);
  const project = await projectResponse.json();
  assert.equal(project.files.length, 2);
  assert.equal(project.label, "sample/mock data");
  assert.equal(project.symbols.filter(symbol => symbol.kind === "paragraph").length, 2);
  assert.equal(project.graph.length, 3);

  const answer = await post("/api/ask", { question: "Where is the interest rate applied?", localOnly: true });
  assert.equal(answer.status, 200);
  assert.ok(answer.body.citations.length > 0);
  for (const citation of answer.body.citations) {
    const sourceFile = project.files.find(item => item.path === citation.file);
    const contents = sourceFile
      ? sourceFile.content
      : citation.file === "sample/rules.json"
        ? fs.readFileSync(path.join(root, "sample", "rules.json"), "utf8")
        : null;
    if (contents) {
      const lines = contents.split(/\r?\n/);
      assert.ok(citation.line >= 1 && citation.line <= lines.length);
      assert.ok(citation.excerpt.includes(lines[citation.line - 1].trim()));
    }
  }

  const unrelated = await post("/api/ask", { question: "What spaceship model?", localOnly: true });
  assert.equal(unrelated.status, 200);
  assert.equal(unrelated.body.citations.length, 0);
});

test("three candidate results reflect compiler availability and protect acceptance", async () => {
  const project = await (await fetch(`${baseUrl}/api/project`)).json();
  assert.equal(project.mainSource, "loan-main.cbl");
  const result = await post("/api/fixes", {
    weights: { compile: 30, tests: 50, rules: 20 },
    rules: project.rules,
    localOnly: true
  });
  if (!compilerAvailable) {
    assert.equal(result.status, 503);
    assert.match(result.body.error, /GnuCOBOL is required/);
    return;
  }
  assert.equal(result.status, 200);
  const { candidates } = result.body;
  assert.equal(candidates.length, 3);
  assert.equal(new Set(candidates.map(candidate => candidate.replacement)).size, 3);
  assert.ok(candidates.every(candidate => candidate.tests.length === project.tests.length));
  assert.ok(candidates.every(candidate => candidate.ruleImpacts.length === project.rules.length));
  assert.ok(candidates.every(candidate => candidate.compile.status === "Passed"));
  assert.ok(candidates.every(candidate => candidate.tests.every(testResult => testResult.status === "Passed")));
  assert.ok(candidates.every(candidate => candidate.ruleImpacts.every(rule => rule.status === "Preserved")));
  assert.ok(candidates.every(candidate => candidate.score === 100 && candidate.canAccept));
  assert.deepEqual(candidates.map(candidate => candidate.rank).sort(), [1, 2, 3]);

  const acceptance = await post("/api/decision", { candidateId: candidates[0].id, action: "accept" });
  assert.equal(acceptance.status, 200);
  assert.ok(acceptance.body.project.files.some(file => file.path === "loan-main.cbl" && file.content.includes(candidates[0].replacement)));
  const acceptedRegression = await post("/api/regression", {});
  assert.equal(acceptedRegression.status, 200);
  assert.equal(acceptedRegression.body.compile.status, "Passed");
  assert.equal(acceptedRegression.body.score, undefined);
  assert.ok(acceptedRegression.body.tests.every(testResult => testResult.status === "Passed"));
  assert.equal(acceptedRegression.body.ruleImpacts.find(rule => rule.id === "rate-as-percent").status, "Preserved");
  const rerunAfterAccept = await post("/api/fixes", {
    weights: { compile: 30, tests: 50, rules: 20 },
    rules: acceptance.body.project.rules,
    localOnly: true
  });
  assert.equal(rerunAfterAccept.status, 409);
  assert.match(rerunAfterAccept.body.error, /already fixed/);
  const revert = await post("/api/revert", {});
  assert.equal(revert.status, 200);
  assert.ok(revert.body.project.files.some(file => file.path === "loan-main.cbl" && file.content.includes("COMPUTE INTEREST-AMOUNT = LOAN-BALANCE * INTEREST-RATE")));

  const candidatesAfterRevert = await post("/api/fixes", {
    weights: { compile: 30, tests: 50, rules: 20 },
    rules: revert.body.project.rules,
    localOnly: true
  });
  assert.equal(candidatesAfterRevert.status, 200);
  const rejection = await post("/api/decision", { candidateId: candidatesAfterRevert.body.candidates[0].id, action: "reject" });
  assert.equal(rejection.status, 200);
  assert.equal(rejection.body.event.type, "reject");
  const audit = await (await fetch(`${baseUrl}/api/audit`)).json();
  assert.ok(audit.events.some(event => event.type === "accept"));
  assert.ok(audit.events.some(event => event.type === "revert"));
  assert.ok(audit.events.some(event => event.type === "reject"));
});

test("score weights are validated and story replays the baseline bug under all three fixes", async () => {
  const invalid = await post("/api/fixes", { weights: { compile: 0, tests: 0, rules: 0 } });
  assert.equal(invalid.status, 400);

  const project = await (await fetch(`${baseUrl}/api/project`)).json();
  const regression = await post("/api/regression", {});
  if (!compilerAvailable) {
    assert.equal(regression.status, 503);
    assert.match(regression.body.error, /GnuCOBOL is required/);
    const unavailableStory = await post("/api/story", { loanId: project.loans[0].id });
    assert.equal(unavailableStory.status, 503);
    assert.match(unavailableStory.body.error, /GnuCOBOL is required/);
    return;
  }
  assert.equal(regression.status, 200);
  assert.equal(regression.body.compile.status, "Passed");
  assert.equal(regression.body.compile.output, "GnuCOBOL compiled successfully; no compiler diagnostics were emitted.");
  assert.deepEqual(regression.body.tests.map(testResult => testResult.status), ["Failed", "Passed", "Failed"]);
  assert.equal(regression.body.score, undefined);
  assert.equal(regression.body.ruleImpacts.find(rule => rule.id === "rate-as-percent").status, "Violated");
  const story = await post("/api/story", { loanId: project.loans[0].id });
  assert.equal(story.status, 200);
  assert.equal(story.body.scenes.length, 3);
  assert.equal(story.body.replays.length, 3);
  assert.equal(story.body.executionStatus, "Passed");
  assert.ok(story.body.replays.every(replay => replay.compile === "Passed"));
  assert.ok(story.body.replays.every(replay => replay.interest === "50.00"));
  assert.equal(story.body.scenes[1].value, "5.00%");
  assert.equal(story.body.scenes[2].value, "5000.00");
});

test("nested ZIP uploads stay explorable without sample fixes or loan stories", async () => {
  const zip = new JSZip();
  zip.file("project/src/demo.cbl", [
    "       >>SOURCE FORMAT FREE",
    "IDENTIFICATION DIVISION.",
    "PROGRAM-ID. DEMO.",
    "DATA DIVISION.",
    "WORKING-STORAGE SECTION.",
    "COPY \"common.cpy\".",
    "PROCEDURE DIVISION.",
    "    PERFORM RUN-STEP",
    "    STOP RUN.",
    "RUN-STEP.",
    "    DISPLAY \"OK\"."
  ].join("\n"));
  zip.file("project/copy/common.cpy", "       01 VALUE-ITEM PIC 9.\n");
  zip.file("project/notes.txt", "ignored");
  const archive = await zip.generateAsync({ type: "base64" });
  const uploaded = await post("/api/upload", { archive, name: "ZIP fixture" });
  assert.equal(uploaded.status, 200);
  assert.equal(uploaded.body.label, "user-provided project");
  assert.equal(uploaded.body.mainSource, "project/src/demo.cbl");
  assert.deepEqual(uploaded.body.files.map(file => file.path).sort(), ["project/copy/common.cpy", "project/src/demo.cbl"]);
  assert.equal(uploaded.body.rules.length, 0);
  assert.equal(uploaded.body.tests.length, 0);
  assert.ok(uploaded.body.symbols.some(symbol => symbol.name === "RUN-STEP"));
  const uploadedAnswer = await post("/api/ask", { question: "Where is RUN-STEP defined?", localOnly: true });
  assert.ok(uploadedAnswer.body.citations.some(citation => citation.file === "project/src/demo.cbl"));

  const uploadedRegression = await post("/api/regression", {});
  assert.equal(uploadedRegression.status, 409);
  assert.match(uploadedRegression.body.error, /No regression tests are configured/);

  const fixes = await post("/api/fixes", {
    weights: { compile: 30, tests: 50, rules: 20 },
    rules: [{ id: "local-guard", name: "Local guard", text: "Must be verified.", mandatory: true }]
  });
  assert.equal(fixes.status, 409);
  assert.match(fixes.body.error, /only for the bundled sample project/);
  assert.equal(fixes.body.candidates, undefined);
  const staleDecision = await post("/api/decision", { candidateId: "divide-before-multiply", action: "reject" });
  assert.equal(staleDecision.status, 409);

  const uploadedStory = await post("/api/story", { loanId: "LOAN-001" });
  assert.equal(uploadedStory.status, 409);
  assert.match(uploadedStory.body.error, /only the bundled sample loan records/);

  const restored = await post("/api/sample-project", {});
  assert.equal(restored.status, 200);
  assert.equal(restored.body.projectId, "sample-loan");
  assert.equal(restored.body.label, "sample/mock data");
  assert.equal(restored.body.tests.length, 3);
  assert.equal(restored.body.loans.length, 3);
  assert.ok(restored.body.files.some(file => file.path === "loan-main.cbl" && file.content.includes("COMPUTE INTEREST-AMOUNT = LOAN-BALANCE * INTEREST-RATE")));
  const sampleFixes = await post("/api/fixes", {
    weights: { compile: 30, tests: 50, rules: 20 },
    rules: restored.body.rules,
    localOnly: true
  });
  if (compilerAvailable) {
    assert.equal(sampleFixes.status, 200);
    assert.equal(sampleFixes.body.candidates.length, 3);
    assert.ok(sampleFixes.body.candidates.every(candidate => candidate.canAccept));
    const acceptance = await post("/api/decision", { candidateId: sampleFixes.body.candidates[0].id, action: "accept" });
    assert.equal(acceptance.status, 200);
    const resetAfterAccept = await post("/api/sample-project", {});
    assert.equal(resetAfterAccept.status, 200);
    const redundantRevert = await post("/api/revert", {});
    assert.equal(redundantRevert.status, 409);
    const sampleAudit = await (await fetch(`${baseUrl}/api/audit`)).json();
    assert.ok(sampleAudit.events.some(event => event.type === "sample_project_restored"));
  } else {
    assert.equal(sampleFixes.status, 503);
  }

  const invalidArchive = await post("/api/upload", { archive: Buffer.from("not a ZIP").toString("base64") });
  assert.equal(invalidArchive.status, 400);
});

test("mock 3-minute demo endpoints (workflow, datatype bug, story, video call, sample demoFallback)", async () => {
  const wf = await post("/api/workflow-analyze", {
    code: "01 RAW-RATE-INPUT PIC X(5).\n01 INTEREST-RATE PIC 9V99.\nMOVE RAW-RATE-INPUT TO INTEREST-RATE"
  });
  assert.equal(wf.status, 200);
  assert.equal(wf.body.flowchart.length, 4);
  assert.equal(wf.body.story.chapters.length, 4);
  assert.ok(wf.body.patch.afterText.includes("NUMVAL"));

  const demo = await post("/api/demo-datatype-project", {});
  assert.equal(demo.status, 200);
  assert.equal(demo.body.projectId, "demo-datatype-bug");

  const story = await post("/api/story", { loanId: "LOAN-101" });
  assert.equal(story.status, 200);
  assert.equal(story.body.flowchart.length, 4);
  assert.equal(story.body.scenes.length, 4);

  const video = await post("/api/video-call", { question: "Explain this bug" });
  assert.equal(video.status, 200);
  assert.ok(video.body.mock || video.body.conversationUrl);

  const fixes = await post("/api/fixes", { weights: { compile: 30, tests: 50, rules: 20 }, rules: demo.body.rules });
  assert.equal(fixes.status, 200);
  assert.equal(fixes.body.candidates.length, 3);
  assert.equal(fixes.body.candidates[0].canAccept, true);

  const accept = await post("/api/decision", { candidateId: fixes.body.candidates[0].id, action: "accept" });
  assert.equal(accept.status, 200);
  const regPass = await post("/api/regression", {});
  assert.equal(regPass.status, 200);
  assert.ok(regPass.body.tests.every(t => t.status === "Passed"));

  const revert = await post("/api/revert", {});
  assert.equal(revert.status, 200);
  const regFail = await post("/api/regression", {});
  assert.equal(regFail.status, 200);
  assert.ok(regFail.body.tests.some(t => t.status === "Failed"));

  const sample = await post("/api/sample-project", {});
  assert.equal(sample.status, 200);
  const sampleFallbackFixes = await post("/api/fixes", { weights: { compile: 30, tests: 50, rules: 20 }, rules: sample.body.rules, demoFallback: true });
  assert.equal(sampleFallbackFixes.status, 200);
  assert.equal(sampleFallbackFixes.body.candidates.length, 3);
  const sampleFallbackStory = await post("/api/story", { loanId: "LOAN-001", demoFallback: true });
  assert.equal(sampleFallbackStory.status, 200);
  assert.equal(sampleFallbackStory.body.flowchart.length, 4);
});

test("COBOL-Coder Ollama integration works across status, test, ask, workflow, story, fixes, and video-call", async () => {
  const ollamaRequests = [];
  const mockOllama = http.createServer(async (req, res) => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    const bodyText = Buffer.concat(chunks).toString("utf8");
    ollamaRequests.push({ method: req.method, url: req.url });
    res.setHeader("Content-Type", "application/json");
    if (req.url === "/v1/models") {
      return res.end(JSON.stringify({ data: [{ id: "sammcj/qwen2.5-cobol-coder-7b-instruct" }] }));
    }
    if (req.url === "/v1/chat/completions") {
      const payload = JSON.parse(bodyText);
      const sys = payload.messages?.[0]?.content || "";
      const user = payload.messages?.[1]?.content || "";
      let content = "COBOL-Coder verified explanation.";
      if (sys.includes("scriptLines")) {
        content = JSON.stringify({ scriptLines: ["COBOL-Coder line 1", "COBOL-Coder line 2", "COBOL-Coder line 3"] });
      } else if (sys.includes("bugTitle")) {
        content = JSON.stringify({
          bugTitle: "COBOL-Coder: Alphanumeric MOVE into PIC 9",
          bugDetail: "RAW-RATE-INPUT PIC X(5) moved directly to INTEREST-RATE PIC 9V99.",
          narrative: "COBOL-Coder explains the old code step by step.",
          patchExplanation: "Use TEST-NUMVAL + NUMVAL.",
          afterText: "IF FUNCTION TEST-NUMVAL(RAW-RATE-INPUT) = 0\n    COMPUTE INTEREST-RATE = FUNCTION NUMVAL(RAW-RATE-INPUT)\nEND-IF"
        });
      } else if (sys.includes("aiNarrative")) {
        content = JSON.stringify({ aiNarrative: `COBOL-Coder live story for ${user.slice(0, 20)}` });
      }
      return res.end(JSON.stringify({ choices: [{ message: { content } }] }));
    }
    res.statusCode = 404;
    res.end("{}");
  });

  await new Promise(resolve => mockOllama.listen(0, "127.0.0.1", resolve));
  const ollamaPort = mockOllama.address().port;
  try {
    const cfg = await post("/api/model/config", {
      baseUrl: `http://127.0.0.1:${ollamaPort}/v1`,
      model: "sammcj/qwen2.5-cobol-coder-7b-instruct"
    });
    assert.equal(cfg.status, 200);
    assert.equal(cfg.body.reachable, true);
    assert.equal(cfg.body.modelInstalled, true);
    assert.equal(cfg.body.huggingFaceRepo, "Fsoft-AIC/COBOL-Coder-7B-Instruct");

    const statusRes = await (await fetch(`${baseUrl}/api/model/status`)).json();
    assert.equal(statusRes.reachable, true);
    assert.ok(statusRes.availableModels.includes("sammcj/qwen2.5-cobol-coder-7b-instruct"));

    const testRes = await post("/api/model/test", {});
    assert.equal(testRes.status, 200);
    assert.equal(testRes.body.ok, true);
    assert.match(testRes.body.reply, /COBOL-Coder/);

    await post("/api/demo-datatype-project", {});

    const wf = await post("/api/workflow-analyze", {
      code: "01 RAW-RATE-INPUT PIC X(5).\n01 INTEREST-RATE PIC 9V99.\nMOVE RAW-RATE-INPUT TO INTEREST-RATE"
    });
    assert.equal(wf.status, 200);
    assert.match(wf.body.bugTitle, /COBOL-Coder/);
    assert.match(wf.body.modelUsed, /sammcj\/qwen2\.5-cobol-coder-7b-instruct/);

    const story = await post("/api/story", { loanId: "LOAN-101" });
    assert.equal(story.status, 200);
    assert.match(story.body.aiNarrative, /COBOL-Coder live story/);
    assert.match(story.body.modelUsed, /sammcj\/qwen2\.5-cobol-coder-7b-instruct/);

    const ask = await post("/api/ask", { question: "Why does RAW-BALANCE-INPUT fail?" });
    assert.equal(ask.status, 200);
    assert.match(ask.body.mode, /sammcj\/qwen2\.5-cobol-coder-7b-instruct/);

    const fixes = await post("/api/fixes", { weights: { compile: 30, tests: 50, rules: 20 } });
    assert.equal(fixes.status, 200);
    assert.match(fixes.body.candidates[0].reviewNote, /\[COBOL-Coder\]/);

    const video = await post("/api/video-call", { question: "Explain" });
    assert.equal(video.status, 200);
    assert.deepEqual(video.body.scriptLines, ["COBOL-Coder line 1", "COBOL-Coder line 2", "COBOL-Coder line 3"]);
    assert.ok(ollamaRequests.some(r => r.url === "/v1/chat/completions"));
  } finally {
    await post("/api/model/config", { baseUrl: "", model: "" });
    await new Promise(resolve => mockOllama.close(resolve));
  }
});
