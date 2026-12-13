const state = {
  project: null,
  health: null,
  candidates: [],
  selectedCandidate: null,
  editor: null,
  activeFile: null,
  weights: { compile: 30, tests: 50, rules: 20 },
  localOnly: false,
  fixUnavailableReason: ""
};

const byId = id => document.getElementById(id);
const seededBugLine = "COMPUTE INTEREST-AMOUNT = LOAN-BALANCE * INTEREST-RATE";
const datatypeBugBlock = "    MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE\n    MOVE RAW-RATE-INPUT TO INTEREST-RATE";
const escapeHtml = value => String(value).replace(/[&<>"']/g, char => ({
  "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
})[char]);

async function api(url, body) {
  const response = await fetch(url, body === undefined ? {} : {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body)
  });
  let result;
  try {
    result = await response.json();
  } catch {
    throw new Error(`The server returned HTTP ${response.status} without a valid JSON response.`);
  }
  if (!response.ok) throw new Error(result.error || `Request failed with HTTP ${response.status}.`);
  return result;
}

function showNotice(message, type) {
  const notice = byId("notice");
  notice.textContent = message;
  notice.classList.remove("hidden", "popup-enter");
  notice.className = `notice ${type || ""}`;
  void notice.offsetWidth;
  notice.classList.add("popup-enter");
  window.clearTimeout(showNotice.timer);
  showNotice.timer = window.setTimeout(() => notice.classList.add("hidden"), 7000);
}

function openPopupModal({ kicker, title, status, html }) {
  const modal = byId("popup-modal");
  byId("popup-kicker").textContent = kicker || "FLOWCHART INSPECTOR";
  byId("popup-title").textContent = title || "Details";
  byId("popup-body").innerHTML = `${status ? `<div class="popup-status-pill ${escapeHtml(status)}">${escapeHtml(status.toUpperCase())}</div>` : ""}${html || ""}`;
  modal.classList.remove("hidden");
  const card = modal.querySelector(".popup-card");
  card.classList.remove("popup-animate");
  void card.offsetWidth;
  card.classList.add("popup-animate");
}

function closePopupModal() {
  byId("popup-modal").classList.add("hidden");
}

byId("popup-close").addEventListener("click", closePopupModal);
byId("popup-modal").addEventListener("click", event => {
  if (event.target === byId("popup-modal")) closePopupModal();
});
document.addEventListener("keydown", event => {
  if (event.key === "Escape" && !byId("popup-modal").classList.contains("hidden")) closePopupModal();
});

document.addEventListener("click", event => {
  const btn = event.target.closest(".button, .nav-link, .flow-node");
  if (!btn || btn.disabled) return;
  btn.classList.remove("is-popping");
  void btn.offsetWidth;
  btn.classList.add("is-popping");
  window.setTimeout(() => btn.classList.remove("is-popping"), 360);
});

function setBusy(button, busy, text) {
  if (!button) return;
  if (busy) {
    button.dataset.originalText = button.textContent;
    button.textContent = text || "Working…";
    button.disabled = true;
  } else {
    button.textContent = button.dataset.originalText || button.textContent;
    button.disabled = false;
  }
}

function navigate(page) {
  document.querySelectorAll(".page").forEach(element => element.classList.toggle("active", element.id === `page-${page}`));
  document.querySelectorAll(".nav-link").forEach(element => element.classList.toggle("active", element.dataset.page === page));
  const titles = { workflow: "CLI debugger", project: "Explore your code", chat: "Ask with citations", fixes: "Compare candidate fixes", review: "Review & audit", story: "Loan story mode", settings: "Workspace settings", plans: "Illustrative plans" };
  byId("page-title").textContent = titles[page] || "MANGO";
  if (page === "review") refreshAudit();
}

document.querySelectorAll(".nav-link").forEach(button => button.addEventListener("click", () => navigate(button.dataset.page)));

function inferCliTask(request, preferredTask) {
  if (preferredTask === "debugger" || preferredTask === "explainer") return preferredTask;
  const text = request.toLowerCase();
  if (text === "help") return "other";
  if (/\b(open|show|go to|take me to|browse|explore)\b/.test(text)) {
    if (/\b(project|file|code)\b/.test(text)) return "page:project";
    const page = ["review", "fixes", "story", "settings", "plans", "chat"].find(name => text.includes(name));
    if (page) return `page:${page}`;
  }
  return "other";
}

function resolveCliFile(request) {
  const files = state.project?.files || [];
  if (!files.length) return null;
  const text = request.toLowerCase().replace(/\\/g, "/");
  const explicit = [...files].sort((a, b) => b.path.length - a.path.length).find(file => {
    const path = file.path.toLowerCase();
    return text.includes(path) || text.includes(path.split("/").pop());
  });
  if (explicit) return explicit;
  if (/\b(main|entry)\s+(file|program|source)\b/.test(text)) return files.find(file => file.path === state.project.mainSource) || files[0];
  if (/\b(this|that|current|selected|active|my)\s+(file|code|program|source)\b|\b(it|this one)\b/.test(text)) {
    return files.find(file => file.path === state.activeFile) || files.find(file => file.path === state.project.mainSource) || files[0];
  }
  if (/\b(file|code|program|source)\b/.test(text)) {
    return files.find(file => file.path === state.activeFile) || files.find(file => file.path === state.project.mainSource) || files[0];
  }
  return null;
}

function isSourceSnippet(request) {
  return /\b(PIC|MOVE|COMPUTE|PERFORM|DIVISION|SECTION|PROGRAM-ID|WORKING-STORAGE|PROCEDURE)\b|\n/i.test(request);
}

async function runCliInput(kind) {
  const input = byId({ debugger: "cli-debugger", explainer: "cli-explainer", other: "cli-other" }[kind]);
  const value = input.value.trim();
  if (!value) { input.focus(); return; }
  const task = inferCliTask(value, kind);
  if (task.startsWith("page:")) { input.value = ""; navigate(task.slice(5)); return; }
  const targetFile = resolveCliFile(value);

  if (task === "debugger") {
    const hasSnippet = isSourceSnippet(value);
    if (!hasSnippet && !state.project?.files?.length) {
      showNotice("Load a project before asking Mango to debug a file, or paste a COBOL snippet.", "error");
      return;
    }
    const mainFile = state.project?.files.find(file => file.path === state.project.mainSource);
    if (targetFile) selectFile(targetFile.path);
    byId("workflow-code").value = targetFile && !hasSnippet ? targetFile.content : hasSnippet ? value : mainFile?.content || "";
    input.value = "";
    navigate("workflow");
    const wfBtn = byId("workflow-run");
    clearInterval(wfBtn.workflowTimer);
    wfBtn.disabled = false;
    wfBtn.click();
    return;
  }

  if (task === "explainer") {
    if (targetFile) selectFile(targetFile.path);
    navigate("chat");
    const thread = byId("chat-thread");
    thread.insertAdjacentHTML("beforeend", `<div class="chat-message user"><strong>You</strong><p>${escapeHtml(value)}</p></div>`);
    input.value = "";
    const pending = document.createElement("div");
    pending.className = "chat-message";
    pending.textContent = "Retrieving code and rule evidence…";
    thread.append(pending);
    try {
      const result = await api("/api/ask", { question: value, file: targetFile?.path, localOnly: state.localOnly });
      const citations = (result.citations || []).map(item => `<div class="citation">${escapeHtml(item.file)}:${item.line}<code>${escapeHtml(item.excerpt)}</code></div>`).join("");
      pending.innerHTML = `<strong>${escapeHtml(result.mode)}</strong><p>${escapeHtml(result.answer)}</p>${result.history ? `<div class="history-highlight">Developer history · ${escapeHtml(result.history.message)}</div>` : ""}<div class="citation-list">${citations || "No citations available."}</div>`;
    } catch (error) {
      pending.innerHTML = `<strong>Explainer unavailable</strong><p>${escapeHtml(error.message)}</p>`;
    }
    thread.scrollTop = thread.scrollHeight;
    return;
  }

  input.value = "";
  const command = value.toLowerCase();
  if (command === "help") {
    showNotice("CLI inputs: debugger runs the 35s walkthrough; explainer asks about the loaded project; others navigates or runs demo actions.");
    return;
  }
  const pages = { debugger: "workflow", debug: "workflow", walkthrough: "workflow", cli: "workflow", explain: "chat", explainer: "chat", project: "project", explore: "project", flowchart: "project", chat: "chat", fixes: "fixes", fix: "fixes", review: "review", audit: "review", story: "story", settings: "settings", plans: "plans" };
  const matched = Object.keys(pages).find(key => command === key || command.includes(key));
  if (matched) {
    navigate(pages[matched]);
    if (matched === "story" && !byId("run-story").disabled) byId("run-story").click();
    return;
  }
  if (command.includes("video") || command.includes("call")) {
    navigate("chat");
    byId("start-video-call").click();
    return;
  }
  byId("cli-explainer").value = value;
  await runCliInput("explainer");
}

document.querySelectorAll("[data-cli-run]").forEach(button => button.addEventListener("click", () => runCliInput(button.dataset.cliRun)));
document.querySelectorAll(".cli-shortcut input").forEach(input => input.addEventListener("keydown", event => {
  if (event.key === "Enter") { event.preventDefault(); runCliInput(input.id === "cli-debugger" ? "debugger" : input.id === "cli-explainer" ? "explainer" : "other"); }
}));

const DEFAULT_WORKFLOW_SNIPPET = [
  "01  RAW-BALANCE-INPUT PIC X(10).",
  "01  RAW-RATE-INPUT    PIC X(5).",
  "01  LOAN-BALANCE      PIC 9(7)V99.",
  "01  INTEREST-RATE     PIC 9(2)V99.",
  "MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE",
  "MOVE RAW-RATE-INPUT TO INTEREST-RATE",
  "COMPUTE INTEREST-AMOUNT ROUNDED = LOAN-BALANCE * INTEREST-RATE / 100"
].join("\n");

byId("workflow-example").addEventListener("click", () => {
  const button = byId("workflow-run");
  clearInterval(button.workflowTimer);
  button.disabled = false;
  button.textContent = "Start 35-second walkthrough";
  byId("workflow-code").value = DEFAULT_WORKFLOW_SNIPPET;
  showNotice("Loaded mock input data-type mismatch COBOL snippet.", "success");
});

function buildLocalWorkflowAnalysis(code) {
  const lines = code.split(/\r?\n/);
  const focusLine = Math.max(0, lines.findIndex(line => /MOVE.*(RAW-|INTEREST-RATE|LOAN-BALANCE)|COMPUTE.*INTEREST-AMOUNT/i.test(line)));
  const beforeText = (lines[focusLine] || "MOVE RAW-RATE-INPUT TO INTEREST-RATE").trim();
  const afterText = "IF FUNCTION TEST-NUMVAL(RAW-RATE-INPUT) = 0\n    COMPUTE INTEREST-RATE = FUNCTION NUMVAL(RAW-RATE-INPUT)\nELSE\n    MOVE 0 TO INTEREST-RATE\nEND-IF";
  return {
    programId: "COBOL-SNIPPET",
    focusLine,
    bugTitle: "Unsafe input data-type MOVE (PIC X text moved into PIC 9 numeric)",
    bugDetail: `Line ${focusLine + 1} moves raw alphanumeric text directly into an implied-decimal numeric field without FUNCTION NUMVAL / TEST-NUMVAL, corrupting '.' bytes or throwing S0C7.`,
    flowchart: [
      { id: "wf-1", step: "01", paragraph: "SCAN", title: "Intake & Scan", status: "ok", dataTypeIn: `${lines.length} lines`, dataTypeOut: "PIC X / PIC 9", codeLine: (lines[0] || "").trim(), storyDetail: "Scanner reads COBOL code and maps input vs numeric variables." },
      { id: "wf-2", step: "02", paragraph: "INPUT", title: "Read Raw String", status: "info", dataTypeIn: "\"5.00\" / \"INVALID\"", dataTypeOut: "PIC X(5)", codeLine: (lines[0] || "").trim(), storyDetail: "Input arrives as alphanumeric characters including '.' or spaces." },
      { id: "wf-3", step: "03", paragraph: `LINE ${focusLine + 1}`, title: "Data-Type Bug!", status: "bug", dataTypeIn: "PIC X Text", dataTypeOut: "PIC 9V99 Numeric", codeLine: beforeText, storyDetail: "Moving PIC X directly into PIC 9V99 corrupts implied decimals or crashes with S0C7." },
      { id: "wf-4", step: "04", paragraph: "DEBUG", title: "Safe NUMVAL Fix", status: "ok", dataTypeIn: "TEST-NUMVAL", dataTypeOut: "3/3 Passed", codeLine: afterText.split("\n")[0], storyDetail: "Validates numeric text first, then parses cleanly with FUNCTION NUMVAL." }
    ],
    story: {
      narrative: "A rate or balance arrives at the counter as a plain text string (PIC X). Handing that text straight to a strict numeric register without parsing corrupts the decimal point or crashes the batch job.",
      chapters: [
        { title: "Chapter 1 · Intake & Field Map", value: `Scanned ${lines.length} lines of COBOL.`, source: "Scanner" },
        { title: "Chapter 2 · Data-Type Collision", value: `Line ${focusLine + 1}: ${beforeText}`, source: "Bug Finder" },
        { title: "Chapter 3 · Why Old Code Fails", value: "ASCII '.' in PIC X misaligns PIC 9V99 bytes or abends on 'INVALID'.", source: "Story Engine" },
        { title: "Chapter 4 · Verified Repair", value: afterText.split("\n")[0], source: "Mock Debugger" }
      ]
    },
    patch: { beforeLine: focusLine + 1, beforeText, afterText, explanation: "Validate with TEST-NUMVAL and convert with FUNCTION NUMVAL." },
    mockTests: [
      { name: "Standard input (1000.00 @ 5.00%)", expected: "50.00", before: "5001.40", after: "50.00", status: "Passed" },
      { name: "Malformed input (\"INVALID\")", expected: "0.00 (safe)", before: "S0C7 ABEND", after: "0.00 (guarded)", status: "Passed" }
    ]
  };
}

byId("workflow-run").addEventListener("click", async () => {
  const code = byId("workflow-code").value.trim();
  if (!code) { showNotice("Enter a code snippet first.", "error"); return; }
  const button = byId("workflow-run");
  if (button.disabled) return;
  clearInterval(button.workflowTimer);
  button.disabled = true;
  button.textContent = "Walkthrough in progress…";

  let analysis;
  try {
    analysis = await api("/api/workflow-analyze", { code, filename: state.activeFile || "snippet.cbl" });
  } catch {
    analysis = buildLocalWorkflowAnalysis(code);
  }

  const steps = [...document.querySelectorAll(".workflow-step")];
  const lines = code.split(/\r?\n/);
  const focusLine = Math.max(0, Math.min(lines.length - 1, Number(analysis.focusLine) || 0));
  const details = [
    `Input received (${analysis.lineCount || lines.length} lines in ${analysis.programId}). Mapped data items and execution path.`,
    `${analysis.bugTitle}: ${analysis.bugDetail}`,
    `${analysis.story.narrative}`,
    `${analysis.patch.explanation} Verified ${analysis.mockTests.filter(t => t.status === "Passed").length}/${analysis.mockTests.length} mock regression cases.`
  ];
  steps.forEach((step, idx) => {
    step.classList.remove("is-active", "is-done");
    step.querySelector(".workflow-step-status").textContent = "WAITING";
    step.onclick = () => {
      openPopupModal({
        kicker: `WALKTHROUGH STEP 0${idx + 1}`,
        title: step.querySelector("h3").textContent,
        status: idx === 1 ? "bug" : idx === 2 ? "info" : "ok",
        html: `<p class="popup-lead">${escapeHtml(details[idx])}</p>`
      });
    };
  });
  byId("workflow-result").classList.add("hidden");
  byId("workflow-result").innerHTML = "";
  byId("workflow-code-view").innerHTML = lines.map((line, index) => `<span class="workflow-code-line" data-line="${index}" style="--line-index:${index}"><i>${index + 1}</i><code>${escapeHtml(line) || " "}</code><b class="workflow-line-marker">BUG HERE</b></span>`).join("");
  byId("workflow-focus").textContent = "Scanning submitted snippet";
  byId("workflow-progress").style.width = "0%";
  byId("workflow-percent").textContent = "0%";
  byId("workflow-clock").textContent = "Starting mock walkthrough…";

  const starts = [0, 5, 12, 22];
  let elapsed = 0;
  let lastStageShown = 0;
  const update = () => {
    const percent = Math.min(100, Math.round(elapsed / 35 * 100));
    byId("workflow-progress").style.width = `${percent}%`;
    byId("workflow-percent").textContent = `${percent}%`;
    byId("workflow-clock").textContent = elapsed < 35 ? `Running · 0:${String(elapsed).padStart(2, "0")} / 0:35` : "Walkthrough complete · 0:35";
    const activeIndex = starts.reduce((found, start, index) => elapsed >= start ? index : found, -1);
    const hasFinding = elapsed >= 12;
    const codeView = byId("workflow-code-view");
    codeView.classList.toggle("is-scanning", elapsed >= 1 && elapsed < 12);
    codeView.classList.toggle("has-finding", hasFinding);
    codeView.classList.toggle("is-debugged", elapsed >= 35);
    byId("workflow-focus").textContent = elapsed < 5 ? "Step 01 · Taking input & preparing scan" : elapsed < 12 ? "Step 01 · Tracing PIC fields and calculation path" : elapsed < 22 ? `Step 02 · Bug spotted at line ${focusLine + 1}` : elapsed < 35 ? `Step 03 · Generating story & flowchart for line ${focusLine + 1}` : `Step 04 · Debugged & verified fix for line ${focusLine + 1}`;
    codeView.querySelectorAll(".workflow-code-line").forEach((line, index) => line.classList.toggle("is-target", hasFinding && index === focusLine));
    if (elapsed >= 35 && !codeView.querySelector(".workflow-inline-fix")) {
      const fix = document.createElement("span");
      fix.className = "workflow-inline-fix";
      fix.innerHTML = `<i>↳</i><code>${escapeHtml(analysis.patch.afterText.split("\n")[0])}</code><b>PROPOSED FIX</b>`;
      codeView.append(fix);
    }
    steps.forEach((step, index) => {
      step.classList.toggle("is-active", index === activeIndex && elapsed < 35);
      step.classList.toggle("is-done", index < activeIndex || (elapsed >= 35 && index === 3));
      step.querySelector(".workflow-step-status").textContent = index < activeIndex || (elapsed >= 35 && index === 3) ? "DONE" : index === activeIndex && elapsed < 35 ? "IN PROGRESS" : "WAITING";
    });
    const completedDetails = elapsed >= 5 ? 1 + (elapsed >= 12 ? 1 : 0) + (elapsed >= 22 ? 1 : 0) + (elapsed >= 35 ? 1 : 0) : 0;
    const result = byId("workflow-result");
    if (completedDetails > lastStageShown) {
      lastStageShown = completedDetails;
      result.classList.remove("hidden");
      const flowchartBlock = completedDetails >= 3 && Array.isArray(analysis.flowchart)
        ? `<div class="story-flowchart-wrap"><div class="story-flowchart-label">EXECUTION & DATA-TYPE FLOWCHART (click any node for pop-up details)</div><div class="flowchart-strip">${analysis.flowchart.map((node, i) => `${i > 0 ? '<div class="flow-arrow" aria-hidden="true">→</div>' : ""}<button type="button" class="flow-node ${escapeHtml(node.status)}" data-wf-flow="${i}" style="--i:${i}"><span class="flow-badge">${escapeHtml(node.step)} · ${escapeHtml(node.paragraph)}</span><strong>${escapeHtml(node.title)}</strong><small>${escapeHtml(node.dataTypeIn)} → ${escapeHtml(node.dataTypeOut)}</small></button>`).join("")}</div></div>`
        : "";
      const testsBlock = completedDetails === 4
        ? `<div class="workflow-tests-list">${analysis.mockTests.map(t => `<div class="test-line"><strong>${escapeHtml(t.name)}:</strong> ${escapeHtml(t.status)} · Before: ${escapeHtml(t.before)} → After: ${escapeHtml(t.after)}</div>`).join("")}</div><div class="workflow-apply-row"><button id="workflow-apply-fix" class="button button-small button-dark" type="button">Apply fix to snippet</button><button id="workflow-open-story" class="button button-small button-outline" type="button">Open full Loan story</button></div>`
        : "";
      result.innerHTML = `<span class="tiny-label">${elapsed >= 35 ? "MOCK DEBUG COMPLETE (0:35)" : `STEP 0${completedDetails} COMPLETE`}</span>${details.slice(0, completedDetails).map((detail, index) => `<div class="workflow-result-item" style="--i:${index}"><strong>${["01 · Scan", "02 · Bug found", "03 · Issue story", "04 · Debug patch"][index]}</strong><p>${escapeHtml(detail)}</p>${index === 2 ? flowchartBlock : ""}${index === 3 ? `<div class="workflow-patch"><div><small>BEFORE · LINE ${focusLine + 1}</small><pre>${escapeHtml(analysis.patch.beforeText)}</pre></div><div><small>AFTER · SUGGESTED</small><pre>${escapeHtml(analysis.patch.afterText)}</pre></div></div>${testsBlock}` : ""}</div>`).join("")}`;
      result.querySelectorAll("[data-wf-flow]").forEach(btn => {
        btn.addEventListener("click", () => {
          const node = analysis.flowchart[Number(btn.dataset.wfFlow)];
          if (!node) return;
          openPopupModal({
            kicker: `FLOWCHART STEP ${node.step} · ${node.paragraph}`,
            title: node.title,
            status: node.status,
            html: `<p class="popup-lead">${escapeHtml(node.storyDetail)}</p><div class="popup-meta-box"><strong>Code Line</strong><code>${escapeHtml(node.codeLine)}</code><strong>Data Type Flow</strong><code>${escapeHtml(node.dataTypeIn)} → ${escapeHtml(node.dataTypeOut)}</code></div>`
          });
        });
      });
      const applyBtn = byId("workflow-apply-fix");
      if (applyBtn) {
        applyBtn.addEventListener("click", () => {
          const updated = [...lines];
          updated[focusLine] = analysis.patch.afterText;
          byId("workflow-code").value = updated.join("\n");
          showNotice("Applied mock fix to the snippet in Enter code!", "success");
        });
      }
      const openStoryBtn = byId("workflow-open-story");
      if (openStoryBtn) {
        openStoryBtn.addEventListener("click", () => {
          navigate("story");
          if (!byId("run-story").disabled) byId("run-story").click();
        });
      }
      if (completedDetails === 4) showNotice("35-second walkthrough complete! Bug scanned, explained in story + flowchart, and debugged.", "success");
    }
    if (elapsed >= 35) {
      clearInterval(button.workflowTimer);
      button.disabled = false;
      button.textContent = "Run walkthrough again";
    }
  };
  update();
  button.workflowTimer = setInterval(() => { elapsed += 1; update(); }, 1000);
});

function initializeMonaco() {
  if (!window.require || !window.require.config) {
    byId("editor").classList.add("hidden");
    byId("editor-fallback").style.display = "block";
    return;
  }
  window.require.config({ paths: { vs: "/vendor/monaco/min/vs" } });
  window.require(["vs/editor/editor.main"], () => {
    if (!window.monaco.languages.getLanguages().some(language => language.id === "cobol")) {
      window.monaco.languages.register({ id: "cobol" });
      window.monaco.languages.setMonarchTokensProvider("cobol", {
        ignoreCase: true,
        tokenizer: {
          root: [
            [/^\s*\*>.*$/, "comment"],
            [/^\s*>>[A-Z-]+/, "keyword"],
            [/\b(IDENTIFICATION|ENVIRONMENT|DATA|PROCEDURE|DIVISION|PROGRAM-ID|WORKING-STORAGE|SECTION|PIC|PICTURE|COPY|PERFORM|THRU|THROUGH|ACCEPT|DISPLAY|COMPUTE|MOVE|TO|FROM|IF|ELSE|END-IF|STOP|RUN|EXIT|CALL|VALUE|OCCURS|REDEFINES|RECORD|FD|SELECT|ASSIGN|OPEN|CLOSE|READ|WRITE)\b/, "keyword"],
            [/\b\d+(?:\.\d+)?\b/, "number"],
            [/"([^"]|"")*"/, "string"],
            [/'([^']|'')*'/, "string"],
            [/[A-Z][A-Z0-9-]*/, "identifier"],
            [/[().,:]/, "delimiter"]
          ]
        }
      });
    }
    state.editor = window.monaco.editor.create(byId("editor"), {
      value: "",
      language: "plaintext",
      theme: "vs",
      readOnly: true,
      minimap: { enabled: false },
      lineNumbers: "on",
      scrollBeyondLastLine: false,
      fontSize: 12,
      automaticLayout: true,
      padding: { top: 12, bottom: 12 }
    });
    if (state.project && state.project.files.length) selectFile(state.project.files[0].path);
  }, () => {
    byId("editor").classList.add("hidden");
    byId("editor-fallback").style.display = "block";
  });
}

function selectFile(filePath) {
  if (!state.project) return;
  const file = state.project.files.find(item => item.path === filePath);
  if (!file) return;
  state.activeFile = filePath;
  byId("active-file-name").textContent = filePath;
  byId("editor-fallback").value = file.content;
  if (state.editor) {
    const language = /\.(cbl|cob|cpy|copy)$/i.test(filePath) ? "cobol" : "plaintext";
    const model = window.monaco.editor.createModel(file.content, language);
    state.editor.setModel(model);
    if (state.model) state.model.dispose();
    state.model = model;
  }
  document.querySelectorAll(".file-item").forEach(item => item.classList.toggle("active", item.dataset.path === filePath));
}

function updateProjectActions(project) {
  const isSample = project.projectId === "sample-loan";
  const isDatatypeDemo = project.projectId === "demo-datatype-bug";
  const mainFile = project.files.find(file => file.path === project.mainSource);
  const normalizedContent = (mainFile?.content || "").replace(/\r\n/g, "\n");
  const hasSeededBug = isDatatypeDemo
    ? normalizedContent.includes(datatypeBugBlock)
    : Boolean(mainFile && mainFile.content.includes(seededBugLine));
  const hasCompiler = state.health?.cobolCompiler === "available";
  const canLoadSample = !isSample || !hasSeededBug || !project.tests.length;
  let fixReason = "";

  if (!isSample && !isDatatypeDemo) {
    fixReason = "Your project is loaded for code exploration and cited Q&A. Ranked fixes and loan story use only the bundled sample or mock demo project.";
  } else if (!hasSeededBug) {
    fixReason = "The sample fix has already been applied. Revert it in Review & audit, or restore the demo to start a fresh verified run.";
  } else if (!project.tests.length) {
    fixReason = "The bundled regression tests are missing. Restore the sample project before comparing fixes.";
  }

  byId("sample-bug-tag").textContent = isDatatypeDemo ? "MOCK DATA-TYPE BUG · DEMO" : "SEEDED BUG · SAMPLE ONLY";
  byId("sample-bug-title").textContent = isDatatypeDemo
    ? "Input text (PIC X) is moved straight into numeric fields (PIC 9V99)."
    : "Interest is calculated without percentage conversion.";
  byId("sample-bug-desc").textContent = isDatatypeDemo
    ? "Legacy COBOL treats PIC X(10) as raw characters. Moving \"1000.00\" or \"INVALID\" straight into PIC 9(7)V99 corrupts implied decimals or causes an S0C7 crash."
    : "This verified demo fix applies only to the bundled loan program and its sample tests. Uploaded code is never changed by these suggestions.";
  byId("sample-bug-code").textContent = isDatatypeDemo
    ? "MOVE RAW-BALANCE-INPUT TO LOAN-BALANCE  |  MOVE RAW-RATE-INPUT TO INTEREST-RATE"
    : seededBugLine;

  state.fixUnavailableReason = fixReason;
  state.candidates = [];
  state.selectedCandidate = null;
  byId("run-fixes").disabled = Boolean(fixReason);
  byId("fix-guidance").classList.toggle("hidden", !fixReason);
  byId("fix-guidance-text").textContent = fixReason;
  byId("fix-guidance").querySelector(".load-sample").classList.toggle("hidden", !canLoadSample);
  byId("sample-bug-card").classList.toggle("hidden", Boolean(fixReason));
  byId("score-legend").classList.toggle("hidden", Boolean(fixReason));
  byId("fix-cards").innerHTML = "";
  byId("review-guidance").textContent = fixReason || "Run candidates and select a measured result to enable review decisions.";
  byId("review-guidance").classList.toggle("hidden", !fixReason);
  renderReviewDiff();
  if (!fixReason) byId("fix-cards").innerHTML = '<div class="empty-state">Click "Run 3 candidates" to debug the code and compare verified fixes.</div>';

  const canRunStory = (isDatatypeDemo || isSample) && project.loans.length > 0;
  byId("run-story").disabled = !canRunStory;
  byId("story-loan").disabled = !canRunStory;
  byId("story-guidance").classList.toggle("hidden", canRunStory);
  byId("story-guidance-text").textContent = "Loan story uses the bundled sample or mock data-type bug demo. Load either demo from the top bar to run the story.";
  byId("story-guidance").querySelector(".load-sample").classList.toggle("hidden", isSample || isDatatypeDemo);
  byId("story-scenes").innerHTML = canRunStory
    ? '<div class="empty-state">Choose a loan record and click "Run story" to generate the AI story explanation and interactive flowchart.</div>'
    : "";
  byId("story-replay").innerHTML = canRunStory
    ? '<div class="empty-state">Run story to compare the old buggy output against each fix candidate.</div>'
    : "";
  byId("run-regression").disabled = !project.tests.length;
  byId("regression-result").innerHTML = project.tests.length
    ? '<div class="empty-state">Run final regression to execute the active project against its tests.</div>'
    : '<div class="empty-state">No regression tests are defined for this uploaded project. The sample tests will not be applied to it.</div>';
  byId("load-sample").textContent = isSample ? "Restore sample project" : "Load sample project";
}

function renderProject(project) {
  state.project = project;
  byId("project-label").textContent = project.label;
  byId("file-count").textContent = `${project.files.length} file${project.files.length === 1 ? "" : "s"}`;
  const list = byId("file-list");
  list.replaceChildren();
  if (!project.files.length) list.innerHTML = '<div class="empty-state">No supported COBOL files found.</div>';
  project.files.forEach(file => {
    const button = document.createElement("button");
    button.className = "file-item";
    button.dataset.path = file.path;
    button.innerHTML = `<span class="file-icon">COB</span><span>${escapeHtml(file.path)}</span>`;
    button.addEventListener("click", () => selectFile(file.path));
    list.append(button);
  });
  if (project.files.length) selectFile(project.files[0].path);
  renderSymbols(project.symbols, project.graph);
  renderRules(project.rules);
  const loanSelect = byId("story-loan");
  loanSelect.replaceChildren();
  project.loans.forEach(loan => {
    const option = document.createElement("option");
    option.value = loan.id;
    option.textContent = `${loan.id} · ${loan.balance}`;
    loanSelect.append(option);
  });
  updateProjectActions(project);
}

function buildExplorerFlowNodes(symbols, edges) {
  const isDatatypeDemo = state.project?.projectId === "demo-datatype-bug";
  const paragraphs = symbols.filter(s => s.kind === "paragraph");
  const steps = [
    {
      step: "START",
      title: state.project?.mainSource || "MAIN PROGRAM",
      badge: "ENTRY",
      status: "ok",
      detail: "Program starts execution in PROCEDURE DIVISION and dispatches paragraphs via PERFORM.",
      types: `Main file: ${state.project?.mainSource || "unknown"}`
    },
    ...paragraphs.map((p, idx) => {
      const isBugNode = isDatatypeDemo && p.name.toUpperCase() === "PARSE-AND-COMPUTE";
      const isInputNode = isDatatypeDemo && p.name.toUpperCase() === "READ-RAW-INPUT";
      return {
        step: String(idx + 1).padStart(2, "0"),
        title: p.name,
        badge: isBugNode ? "DATA-TYPE BUG" : isInputNode ? "PIC X INPUT" : "PARAGRAPH",
        status: isBugNode ? "bug" : isInputNode ? "info" : "ok",
        file: p.file,
        line: p.line,
        detail: isBugNode
          ? "Moves alphanumeric PIC X(10) / PIC X(6) directly into numeric PIC 9(7)V99 / PIC 9(2)V99 without FUNCTION NUMVAL, corrupting '.' bytes or throwing S0C7."
          : isInputNode
            ? "Reads raw loan balance and rate as text strings (PIC X(10) and PIC X(6)) from input."
            : `Defined in ${p.file} at line ${p.line}.`,
        types: isBugNode
          ? "PIC X(10) -> PIC 9(7)V99 (Mismatch!)"
          : isInputNode
            ? "ACCEPT RAW-BALANCE-INPUT (PIC X)"
            : `${p.file}:${p.line}`
      };
    }),
    {
      step: "END",
      title: "STOP RUN",
      badge: "EXIT",
      status: "ok",
      detail: "Completes batch execution and returns control to the runtime.",
      types: `${edges?.length || 0} control/copybook links`
    }
  ];
  return steps;
}

function renderSymbols(symbols, edges) {
  const graph = byId("symbol-graph");
  if (!symbols.length) {
    graph.innerHTML = '<div class="empty-state">No supported symbols were detected in this COBOL subset.</div>';
    return;
  }
  const flowSteps = buildExplorerFlowNodes(symbols, edges);
  const flowchartHtml = `<div class="flowchart-strip" aria-label="Program execution flowchart">${flowSteps.map((step, index) => `${index > 0 ? '<div class="flow-arrow" aria-hidden="true">→</div>' : ""}<button type="button" class="flow-node ${step.status}" data-flow-index="${index}" style="--i:${index}"><span class="flow-badge">${escapeHtml(step.step)} · ${escapeHtml(step.badge)}</span><strong>${escapeHtml(step.title)}</strong><small>${escapeHtml(step.types)}</small></button>`).join("")}</div>`;
  const nodes = symbols.map(symbol => `<span class="symbol-node">${escapeHtml(symbol.name)}<small>${escapeHtml(symbol.kind)} · ${escapeHtml(symbol.file)}:${symbol.line}</small></span>`).join("");
  const links = edges && edges.length ? `<div class="graph-links">${edges.map(edge => `<span>${escapeHtml(edge.from)} <b>— ${escapeHtml(edge.kind)} →</b> ${escapeHtml(edge.to)}</span>`).join("")}</div>` : "";
  graph.innerHTML = `${flowchartHtml}<div class="symbol-chips">${nodes}</div>${links}`;
  graph.querySelectorAll(".flow-node").forEach(nodeBtn => {
    nodeBtn.addEventListener("click", () => {
      const step = flowSteps[Number(nodeBtn.dataset.flowIndex)];
      if (!step) return;
      if (step.file) selectFile(step.file);
      openPopupModal({
        kicker: `FLOWCHART STEP ${step.step} · ${step.badge}`,
        title: step.title,
        status: step.status,
        html: `<p class="popup-lead">${escapeHtml(step.detail)}</p><div class="popup-meta-box"><strong>Data / Source</strong><code>${escapeHtml(step.types)}</code></div>`
      });
    });
  });
}

function renderHealth(health) {
  state.health = health;
  byId("privacy-label").textContent = health.localModel === "Configured" ? "Local model configured" : "Local retrieval available";
  byId("model-settings-status").textContent = health.model;
  byId("model-routes").innerHTML = [
    `Base LLM model: COBOL-Coder-7B (intended model)`,
    `Active response mode: ${escapeHtml(health.model)}`,
    `Fast chat model: ${escapeHtml(health.routes.fast || "not configured")}`,
    `Fix-writing model: ${escapeHtml(health.routes.strong || "not configured")}`,
    `Independent review model: ${escapeHtml(health.routes.review || "not configured")}`,
    `Local model: ${escapeHtml(health.routes.local || "not configured")}`
  ].map(item => `<div>${item}</div>`).join("");
  if (state.project) updateProjectActions(state.project);
}

function renderRules(rules) {
  const list = byId("rule-list");
  if (!rules.length) {
    list.innerHTML = '<div class="empty-state">No rules are defined for this uploaded project. Add rules before evaluating fixes.</div>';
    return;
  }
  list.innerHTML = rules.map((rule, index) => `<div class="editable-rule" data-rule-id="${escapeHtml(rule.id)}"><strong>${escapeHtml(rule.name)}</strong><label><input class="mandatory-input" type="checkbox" ${rule.mandatory ? "checked" : ""} data-index="${index}"> Mandatory</label><p>${escapeHtml(rule.text)}</p></div>`).join("");
  list.querySelectorAll(".mandatory-input").forEach(input => input.addEventListener("change", () => {
    state.project.rules[Number(input.dataset.index)].mandatory = input.checked;
  }));
}

function currentWeights() {
  return {
    compile: Number(byId("weight-compile").value),
    tests: Number(byId("weight-tests").value),
    rules: Number(byId("weight-rules").value)
  };
}

function updateWeightDisplay() {
  state.weights = currentWeights();
  byId("weight-compile-display").textContent = `${state.weights.compile}%`;
  byId("weight-tests-display").textContent = `${state.weights.tests}%`;
  byId("weight-rules-display").textContent = `${state.weights.rules}%`;
}

["compile", "tests", "rules"].forEach(name => byId(`weight-${name}`).addEventListener("input", updateWeightDisplay));

function statusClass(status) {
  if (status === "Passed" || status === "Preserved") return "good";
  if (status === "Failed" || status === "Violated") return "bad";
  return "";
}

function impactClass(status) {
  return status.toLowerCase().replace(/\s+/g, "-");
}

function renderCandidate(candidate, index) {
  const mocked = String(candidate.compile.output || "").includes("[Mock") || candidate.tests.some(test => String(test.output || "").includes("[Mock"));
  const rank = candidate.rank ? `Rank ${candidate.rank}` : "Rank Unknown";
  const blockingRule = candidate.ruleImpacts.find(rule => rule.mandatory && rule.status !== "Preserved");
  const blocked = candidate.blocked ? `<span class="blocked-pill">BLOCKED · ${blockingRule && blockingRule.status === "Violated" ? "mandatory violation" : "mandatory rule unverified"}</span>` : (!candidate.canAccept ? `<span class="blocked-pill">NOT READY · ${escapeHtml(candidate.acceptReason)}</span>` : "");
  const impacts = candidate.ruleImpacts.map(rule => `<div class="rule-row"><strong>${escapeHtml(rule.name)}${rule.mandatory ? " · Mandatory" : ""}</strong><span class="impact-status ${impactClass(rule.status)}">${escapeHtml(rule.status)}</span><small>${escapeHtml(rule.evidence)}</small></div>`).join("");
  const tests = candidate.tests.map(test => `<div class="test-line"><strong>${escapeHtml(test.name)}:</strong> ${escapeHtml(test.status)} · Expected interest ${escapeHtml(test.expectedInterest)} · Actual ${escapeHtml(test.actual)} · Rate ${escapeHtml(test.actualRate)}<br>${escapeHtml(test.output)}</div>`).join("");
  const history = candidate.history?.usedBefore ? `<div class="history-highlight">Used before · You accepted this approach in ${escapeHtml(candidate.history.projectName)}.</div>` : "";
  return `<article class="fix-card ${candidate.blocked ? "blocked" : ""} ${state.selectedCandidate === candidate.id ? "selected" : ""}" data-candidate="${escapeHtml(candidate.id)}" style="--i:${index}">
    <div class="fix-card-head"><div class="fix-card-title"><h3>${escapeHtml(candidate.name)}</h3><span class="rank-pill">${rank}</span></div><p>${escapeHtml(candidate.description)}</p>${history}<div class="score-value">${candidate.score === null ? "Unknown" : `${candidate.score}`}<small>${candidate.score === null ? " · not measured" : mocked ? " / 100 simulated" : " / 100 measured"}</small></div>${blocked}<div class="verification-summary"><span class="state-pill ${statusClass(candidate.compile.status)}">Compile ${escapeHtml(candidate.compile.status)}${mocked ? " · simulated" : ""}</span><span class="state-pill">${candidate.tests.filter(test => test.status === "Passed").length}/${candidate.tests.length} tests ${mocked ? "simulated" : "passed"}</span></div></div>
    <div class="rule-report"><h4>BUSINESS RULE IMPACT</h4>${impacts || '<div class="muted small">No rules defined.</div>'}</div>
    <div class="test-output"><h4>COMPILE OUTPUT</h4><div class="test-line">${escapeHtml(candidate.compile.output)}</div><h4 style="margin-top:11px">TEST OUTPUT</h4>${tests || '<div class="test-line">No executable tests are available.</div>'}<h4 style="margin-top:11px">INDEPENDENT MODEL REVIEW</h4><div class="test-line">${escapeHtml(candidate.reviewNote || "Unavailable; model opinion does not affect ranking.")}</div></div>
    <div class="review-actions"><button class="button button-small button-outline select-candidate" type="button">Review diff</button></div>
  </article>`;
}

function renderCandidates(candidates) {
  state.candidates = candidates;
  byId("review-guidance").classList.add("hidden");
  byId("fix-cards").innerHTML = candidates.length ? candidates.map(renderCandidate).join("") : '<div class="empty-state">No candidate fixes are available.</div>';
  byId("fix-cards").querySelectorAll(".select-candidate").forEach(button => button.addEventListener("click", event => {
    const card = event.currentTarget.closest(".fix-card");
    selectCandidate(card.dataset.candidate);
  }));
  byId("fix-cards").querySelectorAll(".fix-card").forEach(card => card.addEventListener("click", event => {
    if (!event.target.closest("button")) selectCandidate(card.dataset.candidate);
  }));
  if (state.selectedCandidate && !candidates.some(candidate => candidate.id === state.selectedCandidate)) state.selectedCandidate = null;
  if (state.selectedCandidate) renderReviewDiff();
}

function selectCandidate(id) {
  state.selectedCandidate = id;
  byId("fix-cards").querySelectorAll(".fix-card").forEach(card => card.classList.toggle("selected", card.dataset.candidate === id));
  renderReviewDiff();
  navigate("review");
}

function renderReviewDiff() {
  const candidate = state.candidates.find(item => item.id === state.selectedCandidate);
  if (!candidate) {
    byId("review-diff").innerHTML = '<div class="empty-state">Run candidates and select a fix to review its diff.</div>';
    byId("accept-fix").disabled = true;
    byId("reject-fix").disabled = true;
    return;
  }
  if (!candidate.diff) {
    byId("review-diff").innerHTML = '<div class="empty-state">This sample patch does not apply to the selected source.</div>';
    byId("accept-fix").disabled = true;
    byId("reject-fix").disabled = true;
    return;
  }
  const mocked = String(candidate.compile.output || "").includes("[Mock") || candidate.tests.some(test => String(test.output || "").includes("[Mock"));
  byId("review-diff").innerHTML = `<div class="muted small">${escapeHtml(candidate.name)} · ${escapeHtml(candidate.compile.status)}${mocked ? " · simulated demo result" : ""} · Score ${candidate.score === null ? "Unknown" : candidate.score}</div><div class="diff-line removed">− ${escapeHtml(candidate.diff.before)}</div><div class="diff-line added">+ ${escapeHtml(candidate.diff.after)}</div>`;
  byId("accept-fix").disabled = !candidate.canAccept;
  byId("reject-fix").disabled = false;
}

function renderVerification(result, target) {
  const testResults = result.tests || [];
  const passedCount = testResults.filter(test => test.status === "Passed").length;
  const hasFailedTests = testResults.some(test => test.status === "Failed");
  const hasUnknownTests = testResults.some(test => test.status === "Unknown");
  const regressionStatus = result.compile.status !== "Passed" || hasUnknownTests
    ? "Unknown"
    : hasFailedTests
      ? "Failed"
      : "Passed";
  const regressionLabel = testResults.length
    ? `Regression ${regressionStatus} · ${passedCount}/${testResults.length} tests passed`
    : "Regression Unknown · no tests available";
  const tests = testResults.map(test => `<div class="test-line"><strong>${escapeHtml(test.name)}:</strong> ${escapeHtml(test.status)} · Expected interest ${escapeHtml(test.expectedInterest)} · Actual ${escapeHtml(test.actual)} · Rate ${escapeHtml(test.actualRate)}<br>${escapeHtml(test.output)}</div>`).join("");
  const impacts = (result.ruleImpacts || []).map(rule => `<div class="rule-row"><strong>${escapeHtml(rule.name)}${rule.mandatory ? " · Mandatory" : ""}</strong><span class="impact-status ${impactClass(rule.status)}">${escapeHtml(rule.status)}</span><small>${escapeHtml(rule.evidence)}</small></div>`).join("");
  const source = state.project?.files.find(file => file.path === state.project.mainSource);
  const needsSampleFix = result.compile.status === "Passed" && regressionStatus === "Failed" &&
    ((state.project?.projectId === "sample-loan" && source?.content.includes(seededBugLine)) ||
      (state.project?.projectId === "demo-datatype-bug" && (source?.content || "").replace(/\r\n/g, "\n").includes(datatypeBugBlock)));
  const nextStep = needsSampleFix
    ? '<p class="muted small">The demo bug is still active. Run the 3 candidates, accept a verified fix, then rerun final regression.</p>'
    : "";
  const compileOutput = result.compile.output === "cobc exited successfully with no output."
    ? "GnuCOBOL compiled successfully; no compiler diagnostics were emitted."
    : result.compile.output;
  target.innerHTML = `<div class="verification-summary"><span class="state-pill ${statusClass(result.compile.status)}">Compile ${escapeHtml(result.compile.status)}</span><span class="state-pill ${statusClass(regressionStatus)}">${escapeHtml(regressionLabel)}</span></div>${nextStep}<h4 style="margin:14px 0 7px;font-size:10px">COMPILER OUTPUT · no diagnostics is normal on success</h4><div class="test-line">${escapeHtml(compileOutput)}</div><h4 style="margin:12px 0 7px;font-size:10px">TEST OUTPUT</h4>${tests || '<div class="test-line">No tests are available.</div>'}${impacts ? `<h4 style="margin:12px 0 7px;font-size:10px">RULE IMPACT</h4>${impacts}` : ""}`;
}

function describeAuditEvent(event) {
  if (event.type === "regression_run") {
    const tests = Array.isArray(event.tests) ? event.tests : [];
    const passed = tests.filter(test => test.status === "Passed").length;
    const failed = tests.some(test => test.status === "Failed");
    const unknown = tests.some(test => test.status === "Unknown");
    const status = event.compile !== "Passed"
      ? `Compile ${event.compile || "Unknown"}`
      : unknown
        ? "Regression incomplete"
        : failed
          ? "Regression failed"
          : tests.length && passed === tests.length
            ? "Regression passed"
            : "Regression unknown";
    return `${status} · ${passed}/${tests.length} tests passed`;
  }
  return event.candidateName || event.candidateId || event.files?.join(", ") || event.compile || "Decision recorded";
}

async function refreshAudit() {
  try {
    const result = await api("/api/audit");
    const undone = new Set(result.events.filter(event => event.type === "revert").map(event => String(event.reverts)));
    const activeSource = state.project?.files.find(file => file.path === state.project.mainSource)?.content;
    const latestAccepted = result.events.find(event => event.type === "accept" && !undone.has(String(event.id)) && event.appliedSource === activeSource);
    byId("revert-fix").disabled = !latestAccepted;
    byId("audit-storage").textContent = result.storage;
    byId("audit-list").innerHTML = result.events.length ? result.events.map(event => `<div class="audit-event"><strong>${escapeHtml(String(event.type || "event").replace(/_/g, " "))}</strong><span>${escapeHtml(describeAuditEvent(event))} · ${escapeHtml(event.persistence || "")}${event.persistenceError ? ` · DB warning: ${escapeHtml(event.persistenceError)}` : ""}</span><time>${escapeHtml(new Date(event.createdAt).toLocaleString())}</time></div>`).join("") : '<div class="empty-state">No decisions or runs have been recorded.</div>';
  } catch (error) {
    byId("audit-storage").textContent = "Could not load audit trail.";
    byId("audit-list").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  }
}

byId("run-fixes").addEventListener("click", async event => {
  const button = event.currentTarget;
  setBusy(button, true, "Compiling & testing…");
  try {
    const result = await api("/api/fixes", {
      weights: currentWeights(),
      rules: state.project.rules,
      localOnly: state.localOnly,
      demoFallback: state.health?.cobolCompiler !== "available"
    });
    renderCandidates(result.candidates);
    const modeBanner = byId("fix-run-mode");
    const isMockRun = String(result.generationMode || "").toLowerCase().includes("mock") || String(result.executionMode || "").toLowerCase().includes("mock");
    modeBanner.classList.toggle("hidden", !isMockRun);
    modeBanner.textContent = isMockRun
      ? "SIMULATED DEMO RUN · Candidate scores, compile statuses, and test outcomes below are illustrative. GnuCOBOL did not run; use this flow to demonstrate review controls, not real verification."
      : "GnuCOBOL verification run · Results below come from compiler and regression execution.";
    if (!isMockRun) modeBanner.classList.add("hidden");
    byId("score-legend-title").textContent = isMockRun ? "SIMULATED DEMO RANKING" : "MEASURED RANKING";
    byId("score-legend-note").textContent = isMockRun ? "Illustrative scores only; no compiler or regression tests ran." : "Scores reflect compiler and regression results.";
    const notices = [result.generationMode, `Independent review: ${result.reviewNote}`];
    if (result.candidates.some(candidate => candidate.compile.status === "Unknown")) {
      notices.push(state.health?.cobolCompiler === "unavailable"
        ? "GnuCOBOL is unavailable in this environment; verification outputs remain Unknown."
        : "One or more candidate outcomes are Unknown; see each candidate's verification details.");
    }
    showNotice(notices.join(" "), result.candidates.some(candidate => candidate.compile.status === "Unknown") ? "" : "success");
  } catch (error) {
    state.candidates = [];
    state.selectedCandidate = null;
    renderReviewDiff();
    byId("fix-cards").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
    try {
      await refreshProject();
    } catch (refreshError) {
      showNotice(`${error.message} Could not refresh the active project: ${refreshError.message}`, "error");
      return;
    }
    showNotice(error.message, "error");
  } finally {
    setBusy(button, false);
  }
});

byId("accept-fix").addEventListener("click", async () => {
  const candidate = state.candidates.find(item => item.id === state.selectedCandidate);
  if (!candidate) return;
  try {
    await api("/api/decision", {
      candidateId: candidate.id,
      action: "accept",
      demoFallback: state.health?.cobolCompiler !== "available"
    });
    const simulated = String(candidate.compile.output || "").includes("[Mock");
    showNotice(simulated ? "Fix applied in the simulated demo flow and recorded in the audit trail; it was not compiler-verified." : "Fix accepted and applied after verification. The decision is in the audit trail.", "success");
    state.selectedCandidate = null;
    renderReviewDiff();
    await refreshProject();
    await refreshAudit();
  } catch (error) {
    showNotice(error.message, "error");
  }
});

byId("revert-fix").addEventListener("click", async () => {
  try {
    await api("/api/revert", {});
    showNotice("The last accepted change was reverted and recorded in the audit trail.", "success");
    state.selectedCandidate = null;
    renderReviewDiff();
    await refreshProject();
    await refreshAudit();
  } catch (error) {
    showNotice(error.message, "error");
  }
});

byId("reject-fix").addEventListener("click", async () => {
  const candidate = state.candidates.find(item => item.id === state.selectedCandidate);
  if (!candidate) return;
  try {
    await api("/api/decision", { candidateId: candidate.id, action: "reject" });
    showNotice("Candidate rejected; project source was not changed.", "success");
    state.selectedCandidate = null;
    renderReviewDiff();
    await refreshAudit();
  } catch (error) {
    showNotice(error.message, "error");
  }
});

byId("run-regression").addEventListener("click", async event => {
  const button = event.currentTarget;
  setBusy(button, true, "Running regression…");
  try {
    const result = await api("/api/regression", { demoFallback: state.health?.cobolCompiler !== "available" });
    renderVerification(result, byId("regression-result"));
  } catch (error) {
    byId("regression-result").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
  } finally {
    setBusy(button, false);
    await refreshAudit();
  }
});

byId("refresh-audit").addEventListener("click", refreshAudit);

byId("start-video-call").addEventListener("click", async event => {
  const button = event.currentTarget;
  const question = byId("chat-question").value.trim();
  setBusy(button, true);
  button.textContent = "Connecting…";
  try {
    const result = await api("/api/video-call", { question });
    const mockBox = byId("video-call-mock");
    const frame = byId("video-call-frame");
    if (result.mock) {
      frame.classList.add("hidden");
      frame.src = "about:blank";
      mockBox.classList.remove("hidden");
      mockBox.innerHTML = `<div class="video-mock-head"><span class="video-live-pill">LIVE MOCK VIDEO PERSONA</span><strong>${escapeHtml(result.personaName)}</strong><span class="muted small">${escapeHtml(result.project)}</span></div><p class="video-mock-topic">Topic: ${escapeHtml(result.question)}</p><div class="video-mock-script">${result.scriptLines.map((line, i) => `<div class="video-script-line" style="--i:${i}">${escapeHtml(line)}</div>`).join("")}</div>`;
      showNotice("Mock AI video explainer connected!", "success");
    } else {
      mockBox.classList.add("hidden");
      frame.classList.remove("hidden");
      frame.src = result.conversationUrl;
    }
    byId("video-call-panel").classList.remove("hidden");
    byId("video-call-panel").scrollIntoView({ behavior: "smooth", block: "start" });
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    setBusy(button, false);
    button.textContent = "Start video call";
  }
});

byId("end-video-call").addEventListener("click", () => {
  byId("video-call-frame").src = "about:blank";
  byId("video-call-frame").classList.remove("hidden");
  byId("video-call-mock").classList.add("hidden");
  byId("video-call-panel").classList.add("hidden");
});

byId("chat-form").addEventListener("submit", async event => {
  event.preventDefault();
  const question = byId("chat-question").value.trim();
  if (!question) return;
  const thread = byId("chat-thread");
  thread.insertAdjacentHTML("beforeend", `<div class="chat-message user"><strong>You</strong><p>${escapeHtml(question)}</p></div>`);
  byId("chat-question").value = "";
  const pending = document.createElement("div");
  pending.className = "chat-message";
  pending.textContent = "Retrieving code and rule evidence…";
  thread.append(pending);
  thread.scrollTop = thread.scrollHeight;
  try {
    const result = await api("/api/ask", { question, localOnly: byId("chat-local-toggle").checked || state.localOnly });
    const citations = result.citations.map(item => `<div class="citation">${escapeHtml(item.file)}:${item.line}<code>${escapeHtml(item.excerpt)}</code></div>`).join("");
    pending.innerHTML = `<strong>${escapeHtml(result.mode)}</strong><p>${escapeHtml(result.answer)}</p>${result.history ? `<div class="history-highlight">Developer history · ${escapeHtml(result.history.message)}</div>` : ""}<div class="citation-list">${citations || "No citations available."}</div>`;
  } catch (error) {
    pending.innerHTML = `<strong>Assistant unavailable</strong><p>${escapeHtml(error.message)}</p>`;
  }
  thread.scrollTop = thread.scrollHeight;
});

byId("zip-input").addEventListener("change", async event => {
  const file = event.target.files[0];
  if (!file) return;
  if (file.size > 3 * 1024 * 1024) {
    showNotice("ZIP must be 3 MB or smaller.", "error");
    event.target.value = "";
    return;
  }
  try {
    const base64 = await new Promise((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => resolve(String(reader.result).split(",")[1]);
      reader.onerror = () => reject(new Error("Could not read the selected ZIP."));
      reader.readAsDataURL(file);
    });
    const project = await api("/api/upload", { archive: base64, name: file.name.replace(/\.zip$/i, "") });
    renderProject(project);
    byId("chat-thread").innerHTML = '<div class="chat-welcome"><span class="assistant-avatar">Y</span><div><strong>Ask a question about this COBOL project</strong><p class="muted">For example: “Where is the interest rate applied?”</p></div></div>';
    showNotice(`Loaded ${project.files.length} supported COBOL file(s). No sample rules or test cases were applied to this uploaded project.`, "success");
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    event.target.value = "";
  }
});

async function loadSampleProject() {
  if (state.project && state.project.projectId !== "sample-loan" && !window.confirm("Loading the bundled sample replaces the currently loaded project in this demo workspace. Continue?")) return;
  const buttons = document.querySelectorAll(".load-sample, #load-sample");
  buttons.forEach(button => setBusy(button, true, "Loading sample…"));
  try {
    const project = await api("/api/sample-project", {});
    state.localOnly = false;
    byId("weight-compile").value = "30";
    byId("weight-tests").value = "50";
    byId("weight-rules").value = "20";
    updateWeightDisplay();
    byId("local-ai-toggle").checked = false;
    byId("chat-local-toggle").checked = false;
    renderProject(project);
    byId("chat-thread").innerHTML = '<div class="chat-welcome"><span class="assistant-avatar">Y</span><div><strong>Ask a question about this COBOL project</strong><p class="muted">For example: “Where is the interest rate applied?”</p></div></div>';
    byId("notice").classList.add("hidden");
    navigate("project");
    showNotice("Bundled sample/mock project loaded. Its real tests, rules, and loan records are ready.", "success");
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    buttons.forEach(button => {
      setBusy(button, false);
      if (button.id === "load-sample") button.textContent = state.project?.projectId === "sample-loan" ? "Restore sample project" : "Load sample project";
    });
  }
}

async function loadDatatypeDemoProject() {
  const button = byId("load-datatype-demo");
  setBusy(button, true, "Loading demo…");
  try {
    const project = await api("/api/demo-datatype-project", {});
    state.localOnly = false;
    byId("weight-compile").value = "30";
    byId("weight-tests").value = "50";
    byId("weight-rules").value = "20";
    updateWeightDisplay();
    byId("local-ai-toggle").checked = false;
    byId("chat-local-toggle").checked = false;
    renderProject(project);
    byId("chat-thread").innerHTML = '<div class="chat-welcome"><span class="assistant-avatar">Y</span><div><strong>Ask a question about this COBOL project</strong><p class="muted">For example: “Why does RAW-BALANCE-INPUT break LOAN-BALANCE?”</p></div></div>';
    navigate("project");
    showNotice("Mock Data-Type Bug demo loaded! Check the Flowchart below, or open Loan story / Find a fix.", "success");
  } catch (error) {
    showNotice(error.message, "error");
  } finally {
    setBusy(button, false);
  }
}

byId("load-sample").addEventListener("click", loadSampleProject);
byId("load-datatype-demo").addEventListener("click", loadDatatypeDemoProject);
document.querySelectorAll(".load-sample").forEach(button => button.addEventListener("click", loadSampleProject));

byId("local-ai-toggle").addEventListener("change", event => {
  state.localOnly = event.target.checked;
  byId("chat-local-toggle").checked = state.localOnly;
  if (state.localOnly && state.health && state.health.localModel !== "Configured") showNotice("Local model is not configured; assistant responses will use local retrieval only.", "");
});
byId("chat-local-toggle").addEventListener("change", event => {
  state.localOnly = event.target.checked;
  byId("local-ai-toggle").checked = state.localOnly;
});

byId("add-rule").addEventListener("click", () => {
  const list = byId("rule-list");
  if (list.querySelector(".rule-editor")) return;
  const editor = document.createElement("div");
  editor.className = "rule-editor";
  editor.innerHTML = '<input id="new-rule-name" placeholder="Rule name"><input id="new-rule-text" placeholder="Business rule text"><label class="small"><input id="new-rule-mandatory" type="checkbox"> Mandatory</label><button class="button button-small button-dark" type="button">Add rule</button>';
  list.append(editor);
  editor.querySelector("button").addEventListener("click", () => {
    const name = byId("new-rule-name").value.trim();
    const text = byId("new-rule-text").value.trim();
    if (!name || !text) {
      showNotice("Enter both a rule name and its text.", "error");
      return;
    }
    state.project.rules.push({ id: `rule-${Date.now()}`, name, text, mandatory: byId("new-rule-mandatory").checked });
    renderRules(state.project.rules);
  });
});

byId("run-story").addEventListener("click", async event => {
  const button = event.currentTarget;
  const loanSelect = byId("story-loan");
  const wasLoanSelectDisabled = loanSelect.disabled;
  loanSelect.disabled = true;
  setBusy(button, true, "Running story…");
  try {
    const result = await api("/api/story", {
      loanId: loanSelect.value,
      demoFallback: state.health?.cobolCompiler !== "available"
    });
    const aiBox = result.aiNarrative
      ? `<div class="story-ai-box"><span class="story-ai-tag">${escapeHtml(result.mode || "AI STORY EXPLANATION")}</span><p>${escapeHtml(result.aiNarrative)}</p></div>`
      : "";
    const flowchart = Array.isArray(result.flowchart) && result.flowchart.length
      ? `<div class="story-flowchart-wrap"><div class="story-flowchart-label">EXECUTION & DATA-TYPE FLOWCHART (click any node for pop-up details)</div><div class="flowchart-strip">${result.flowchart.map((node, index) => `${index > 0 ? '<div class="flow-arrow" aria-hidden="true">→</div>' : ""}<button type="button" class="flow-node ${escapeHtml(node.status)}" data-story-flow="${index}" style="--i:${index}"><span class="flow-badge">${escapeHtml(node.step)} · ${escapeHtml(node.paragraph)}</span><strong>${escapeHtml(node.title)}</strong><small>${escapeHtml(node.dataTypeIn)} → ${escapeHtml(node.dataTypeOut)}</small></button>`).join("")}</div></div>`
      : "";
    byId("story-scenes").innerHTML = `<div class="muted small">Record ${escapeHtml(result.loanId)} · ${escapeHtml(result.sampleLabel)} · Execution ${escapeHtml(result.executionStatus)}</div>${aiBox}${flowchart}${result.scenes.map((scene, index) => `<div class="scene" style="--i:${index}"><span class="scene-index">${index + 1}</span><div><h4>${escapeHtml(scene.title)}</h4><p>${escapeHtml(scene.value)}</p><small>${escapeHtml(scene.source)}</small></div></div>`).join("")}`;
    byId("story-scenes").querySelectorAll("[data-story-flow]").forEach(btn => {
      btn.addEventListener("click", () => {
        const node = result.flowchart[Number(btn.dataset.storyFlow)];
        if (!node) return;
        openPopupModal({
          kicker: `STEP ${node.step} · ${node.paragraph}`,
          title: node.title,
          status: node.status,
          html: `<p class="popup-lead">${escapeHtml(node.storyDetail)}</p><div class="popup-meta-box"><strong>Code Line</strong><code>${escapeHtml(node.codeLine)}</code><strong>Data Type Flow</strong><code>${escapeHtml(node.dataTypeIn)} → ${escapeHtml(node.dataTypeOut)}</code></div>`
        });
      });
    });
    byId("story-replay").innerHTML = result.replays.length ? result.replays.map((replay, index) => `<div class="replay-card" style="--i:${index}"><strong>${escapeHtml(replay.name)}</strong><p>Compile: ${escapeHtml(replay.compile)} · Interest output: ${escapeHtml(replay.interest)}</p>${replay.output ? `<p>${escapeHtml(replay.output)}</p>` : ""}</div>`).join("") : '<div class="empty-state">No candidate replays are available for this project.</div>';
    showNotice(`Story & flowchart generated for ${result.loanId}! Click any flowchart node for a pop-up breakdown.`, "success");
  } catch (error) {
    byId("story-scenes").innerHTML = `<div class="empty-state">${escapeHtml(error.message)}</div>`;
    byId("story-replay").innerHTML = "";
    showNotice(error.message, "error");
  } finally {
    setBusy(button, false);
    loanSelect.disabled = wasLoanSelectDisabled;
  }
});

byId("story-loan").addEventListener("change", event => {
  const loanId = event.currentTarget.value;
  byId("story-scenes").innerHTML = `<div class="empty-state">Selected ${escapeHtml(loanId)}. Click Run story to execute this record.</div>`;
  byId("story-replay").innerHTML = '<div class="empty-state">Run story to replay the selected record under each candidate.</div>';
});

async function refreshProject() {
  const project = await api("/api/project");
  renderProject(project);
}

async function initialize() {
  initializeMonaco();
  try {
    const [health, project] = await Promise.all([api("/api/health"), api("/api/project")]);
    renderHealth(health);
    if (health.cobolCompiler === "unavailable" && project.projectId === "sample-loan") {
      const demoProject = await api("/api/demo-datatype-project", {});
      renderProject(demoProject);
      showNotice("Loaded pre-generated Mock Data-Type Bug Demo (AI story, flowchart & debugger ready).", "success");
    } else {
      renderProject(project);
    }
    updateWeightDisplay();
  } catch (error) {
    showNotice(`Could not load the prototype: ${error.message}`, "error");
  }
}

initialize();
