#!/usr/bin/env node
"use strict";

const fs = require("node:fs");
const path = require("node:path");
const readline = require("node:readline");
const { spawn } = require("node:child_process");
const JSZip = require("jszip");

const appRoot = path.resolve(__dirname, "..");
const baseUrl = process.env.MANGO_URL || `http://127.0.0.1:${process.env.PORT || 4173}`;
let serverProcess = null;

function help() {
  console.log(`
🥭 Mango - COBOL debugger & explainer

Usage:
  mango                         Start the interactive prompt
  mango demo                    Run the built-in data-type bug demo walkthrough
  mango debug <file-or-folder>  Scan code, find bugs, print flowchart & debug patch
  mango explain <file-or-folder> Explain the old code as a story with citations & flowchart
  mango story <file-or-folder>  Show story chapters and execution flowchart
  mango help                    Show this help

Examples:
  mango demo
  mango debug ./sample/datatype-loan.cbl
  mango explain ./sample/loan-main.cbl
  mango story ./sample/datatype-loan.cbl

The local server starts automatically. Set MANGO_URL to use an existing Mango server.
`);
}

function printBanner() {
  const colored = process.stdout.isTTY;
  const reset = "\u001b[0m";
  const palette = [
    [82,37,29],[143,54,20],[224,60,24],[246,104,4],[255,177,0],
    [255,212,21],[255,216,79],[255,236,203],[255,250,231],
    [45,114,45],[77,164,47],[129,199,132],[106,169,36],[199,65,22]
  ];
  // Pixel colors sampled from image copy.png; the backdrop and lettering are cropped out.
  const art = [
    ".....................................aaaa..........aaah.............",
    "......................................lmmaa.....iaammma.............",
    ".....................................almmmmaa.haaffmmmaa............",
    ".....................................almmmmmmaaffffmmmmaa...........",
    "........................................kmmmmjkmmmmmmmmaa...........",
    "...........................................mmmmmmmmmmmmaaaaaammmmm..",
    "..........................aaaaaeeeeeeeaaaaammmmmmmmmmmmmmmmmmjjjj..",
    ".....................hhaaageeeeeeeeeeeeddddddddaaaakkkmmmmjjjjja...",
    "..................ihaaafeeeeeeeeeeeeedddddddddddccdaaajjjjj.......",
    "...............haaaabffffffeeeeeeeeeeedddddddddddddddddaaaajaa.....",
    "..............habbfffggghhhfeeeeeeddddeeedddddddddddddddddaaaihh...",
    "............haagffghhhhhfffefefeeeeeeeeeeeeeedddeeeddddddddddaahh..",
    "..........hhhaaffhhhhhhheeeeeeeeeeeeeeeeeeeeeeedddeeeeddddddddddda..",
    ".........hhaaffffhhhhhhhffeefeeeeeeeeeeeeeeeeeedddeeedddddddddaah..",
    "........hhhaaffffhhhhhhhfffeefeeeeeeeeeeeeeeeeeeddddeeegddddddddaah.",
    "........haafffhhhfffffffffeefeeefeeeeeeeeeeeeeeeeedhicddddddbbaa...",
    ".......hhaafffhhhffffffffeeeeeeefeeeeeeeeeeeeeeeedddddddddddaa.....",
    ".......habffffffffffffeefffeeeeeeeeeeeeeeeeeeeeeeeedddddddddaa.....",
    ".......haafffffffffffeefennffeefeffdeeenneeeeeeeeeeddddddddaa.....",
    ".......haafffffffgaaafeefefgfffffffdefgeeeeeaaaaaaeeeeeedgddddaa...",
    "......hhaaffffffffffdaaaaaeeeffffffeegaaaaaaahiaffeeeeeeedehcddaa..",
    "......aafffffffffffffefaaaaffffffeefffhhiaaaaaaafeeeeeeeeenficddaa.",
    "......aaffffffffffaaaaafffffffffffffffihhaabbbbafeeeeeeeeeeddddddaa",
    ".....afffffffeeeeeeeeffffffffbgfgbgfffffffgggggeeeeeeeeeeeedddddaah.",
    ".....afffffffeededeefffffffffbbfffffffeeeeeeeeeddedeeeeeeeedddddaah.",
    "....eeffffffheeeeeeefffffffffbbeffeffeeeeeeeeeeeeeeeeeeeeeedddddaa..",
    "...affffffeiheeeeeeffffffffffbbeeffeeefeeeeeeeeeeeeeeeeeeeedddbba...",
    "..gffffffffeefffffffffffffffffeefeeeeeeeeeeeefeeeeeeeefdddddddaa....",
    ".agfffffffffffffffffffffffeeeeeeeeeeeeeeeeeeeeeeeeeeddddddddaai.....",
    ".agffffffffffffffffffffffffeeeeeeeeeeeeeeeeeeeeeeeefddddddnabh......",
    "aagffffffffffffffffffffffffefeeeeeeeeeeeeeeefddddddddedddaah........",
    ".agfffffffffffffffffffffeefeeeeeeeeeeeeeeeeeeddddddddddaah..........",
    "...aaffeefefffffffffffffeeeeeeeeeeeeefeeededddddddedeaah............",
    ".....ffeeeefffffffffeeffeeeeeeeeeeeeffeeeddddddddnaaah...............",
    "........eeeeeeeeeeeeeeeeeeedeedddddeeeeeeaaaaah......................",
    "............eeeeeeeeeeeeeeeeeeedeeeeeaaaahhhh.........................",
    "................aaeeeeeeeeeeeeeeeedaaaaaahhhhh.......................",
    ".........................aaaaaaaaaahhhhh.............................."
  ];
  const displayWidth = 58;
  const displayHeight = 32;
  for (let y = 0; y < displayHeight; y++) {
    const sourceRow = art[Math.floor(y * art.length / displayHeight)];
    let line = "";
    let activeColor = "";
    for (let x = 0; x < displayWidth; x++) {
      const code = sourceRow[Math.floor(x * sourceRow.length / displayWidth)] || ".";
      if (code === ".") {
        line += " ";
        continue;
      }
      const color = palette[code.charCodeAt(0) - 97];
      if (colored) {
        const ansi = `\u001b[38;2;${color.join(";")}m`;
        if (ansi !== activeColor) line += ansi;
        activeColor = ansi;
      }
      line += "█";
    }
    console.log(`${line}${colored ? reset : ""}`.trimEnd());
  }
  console.log("  MANGO CLI · debugger & explainer");
}

async function request(url, options) {
  const response = await fetch(`${baseUrl}${url}`, options);
  const result = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(result.error || `Mango server returned HTTP ${response.status}.`);
  return result;
}

async function ensureServer() {
  try { await request("/api/health"); return; } catch {}
  serverProcess = spawn(process.execPath, [path.join(appRoot, "server.js")], {
    cwd: appRoot,
    env: { ...process.env, PORT: new URL(baseUrl).port || "4173" },
    stdio: "ignore",
    windowsHide: true
  });
  // The CLI owns the server only while it is doing work. Keep the child from
  // holding the command open after a one-shot `mango demo`/`mango debug` run.
  serverProcess.unref();
  serverProcess.on("error", error => console.error(`Could not start Mango server: ${error.message}`));
  for (let attempt = 0; attempt < 50; attempt++) {
    if (serverProcess.exitCode !== null) throw new Error("Mango server stopped during startup.");
    try { await request("/api/health"); return; } catch {}
    await new Promise(resolve => setTimeout(resolve, 200));
  }
  throw new Error(`Mango server did not start at ${baseUrl}. Check whether that port is available.`);
}

function collectCobolFiles(inputPath) {
  const absolutePath = path.resolve(process.cwd(), inputPath);
  if (!fs.existsSync(absolutePath)) throw new Error(`Path not found: ${inputPath}`);
  const stat = fs.statSync(absolutePath);
  const files = [];
  const visit = filePath => {
    const item = fs.statSync(filePath);
    if (item.isDirectory()) {
      for (const name of fs.readdirSync(filePath)) visit(path.join(filePath, name));
    } else if (/\.(cbl|cob|cpy|copy)$/i.test(filePath)) {
      files.push(filePath);
    }
  };
  visit(absolutePath);
  if (stat.isFile()) {
    const stem = path.basename(absolutePath).replace(/\.(cbl|cob)$/i, "");
    for (const ext of [".cpy", ".copy"]) {
      const sibling = path.join(path.dirname(absolutePath), `${stem}${ext}`);
      if (fs.existsSync(sibling) && !files.includes(sibling)) files.push(sibling);
    }
  }
  if (!files.length) throw new Error("No COBOL files found (.cbl, .cob, .cpy, .copy).");
  return { absolutePath: stat.isFile() ? path.dirname(absolutePath) : absolutePath, files };
}

function printAsciiFlowchart(flowchart) {
  if (!Array.isArray(flowchart) || !flowchart.length) return;
  console.log("\nExecution & Data-Type Flowchart:");
  flowchart.forEach((node, idx) => {
    const tag = node.status === "bug" ? "[! BUG !]" : node.status === "info" ? "[INPUT]" : "[OK]";
    console.log(`  [${node.step}] ${node.title} ${tag}  (${node.dataTypeIn} -> ${node.dataTypeOut})`);
    if (idx < flowchart.length - 1) console.log("        |");
  });
}

async function runAnalysis(mode, inputPath) {
  if (!inputPath) throw new Error(`Give Mango a source file or folder. Try: mango ${mode} ./sample/datatype-loan.cbl`);
  const { absolutePath, files } = collectCobolFiles(inputPath);
  const zip = new JSZip();
  for (const file of files) {
    const relative = path.relative(absolutePath, file);
    zip.file(relative || path.basename(file), fs.readFileSync(file));
  }
  const archive = await zip.generateAsync({ type: "base64" });
  const modeLabel = mode === "debug" ? "debugger" : mode === "story" ? "storyteller" : "explainer";
  console.log(`\nMango ${modeLabel} · ${files.length} COBOL file${files.length === 1 ? "" : "s"}`);
  await ensureServer();
  const project = await request("/api/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, name: path.basename(absolutePath) })
  });

  const mainFile = project.files.find(f => f.path === project.mainSource) || project.files[0];
  const workflow = mainFile
    ? await request("/api/workflow-analyze", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ code: mainFile.content, filename: mainFile.path })
      })
    : null;

  const question = mode === "debug"
    ? "Inspect this COBOL project for likely bugs, unsafe data conversions, and calculation errors."
    : "Explain the structure and behavior of this COBOL project using source evidence.";
  const result = await request("/api/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question })
  });

  if (workflow) {
    console.log(`\nProgram: ${workflow.programId} (${workflow.lineCount} lines)`);
    console.log(`Issue:   ${workflow.bugTitle}`);
    console.log(`Detail:  ${workflow.bugDetail}`);
    printAsciiFlowchart(workflow.flowchart);
    console.log("\nStory Explanation (Old Code):");
    console.log(`  ${workflow.story.narrative}`);
    for (const ch of workflow.story.chapters) {
      console.log(`  - ${ch.title}: ${ch.value} [${ch.source}]`);
    }
    if (mode === "debug") {
      console.log(`\nSuggested Debug Patch (Line ${workflow.patch.beforeLine}):`);
      console.log(`  - BEFORE: ${workflow.patch.beforeText}`);
      console.log(`  + AFTER:  ${workflow.patch.afterText.replace(/\n/g, "\n            ")}`);
      console.log(`  Mock Verification: ${workflow.mockTests.map(t => `${t.name} => ${t.status} (${t.after})`).join(" | ")}`);
    }
  }

  console.log(`\nRetrieval Summary: ${result.answer}`);
  if (result.history) console.log(`Developer history: ${result.history.message}`);
  if (result.citations?.length) {
    console.log("\nSource evidence:");
    for (const item of result.citations) {
      if (!item.excerpt) continue;
      console.log(`  ${item.file}${item.line ? `:${item.line}` : ""}`);
      console.log(`    ${item.excerpt.trim().replace(/\n/g, "\n    ")}`);
    }
  }
  console.log(`\nAnswer mode: ${result.mode}`);
}

function stopServer() {
  if (serverProcess && serverProcess.exitCode === null) serverProcess.kill();
}
process.on("exit", stopServer);
process.on("SIGINT", () => { stopServer(); process.exit(130); });

async function interactive() {
  await ensureServer();
  printBanner();
  console.log("\nType `demo`, `debug ./sample/datatype-loan.cbl`, `explain ./sample/datatype-loan.cbl`, `story ./sample/datatype-loan.cbl`, or `help`. Type `exit` to quit.\n");
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "mango> " });
  prompt.prompt();
  for await (const line of prompt) {
    const [command, ...parts] = line.trim().split(/\s+/);
    if (["exit", "quit"].includes(command)) break;
    if (command === "help" || !command) help();
    else if (command === "demo") {
      try { await runAnalysis("debug", path.join(appRoot, "sample", "datatype-loan.cbl")); }
      catch (error) { console.error(`\nMango: ${error.message}\n`); }
    } else if (["debug", "explain", "story"].includes(command)) {
      try { await runAnalysis(command, parts.join(" ")); }
      catch (error) { console.error(`\nMango: ${error.message}\n`); }
    } else console.log("Unknown command. Type `help` for usage.");
    prompt.prompt();
  }
  prompt.close();
}

async function main() {
  const [command, ...args] = process.argv.slice(2);
  if (!command || command === "interactive") return interactive();
  if (command === "help" || command === "--help" || command === "-h") return help();
  if (command === "demo") return runAnalysis("debug", path.join(appRoot, "sample", "datatype-loan.cbl"));
  if (["debug", "explain", "story"].includes(command)) return runAnalysis(command, args.join(" "));
  help();
  process.exitCode = 2;
}

main().catch(error => { console.error(`Mango: ${error.message}`); process.exitCode = 1; });
