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
  mango debug <file-or-folder>  Inspect code for likely bugs and explain them
  mango explain <file-or-folder> Explain the code with source citations
  mango help                    Show this help

Examples:
  mango debug ./loan-main.cbl
  mango explain ./cobol-project/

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
  if (stat.isDirectory()) visit(absolutePath);
  else visit(absolutePath);
  if (!files.length) throw new Error("No COBOL files found (.cbl, .cob, .cpy, .copy).");
  return { absolutePath, files };
}

async function runAnalysis(mode, inputPath) {
  if (!inputPath) throw new Error(`Give Mango a source file or folder. Try: mango ${mode} ./program.cbl`);
  const { absolutePath, files } = collectCobolFiles(inputPath);
  const zip = new JSZip();
  for (const file of files) {
    const relative = path.relative(absolutePath, file);
    zip.file(relative || path.basename(file), fs.readFileSync(file));
  }
  const archive = await zip.generateAsync({ type: "base64" });
  console.log(`\nMango ${mode === "debug" ? "debugger" : "explainer"} · ${files.length} COBOL file${files.length === 1 ? "" : "s"}`);
  await ensureServer();
  const project = await request("/api/upload", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ archive, name: path.basename(absolutePath) })
  });
  const question = mode === "debug"
    ? "Inspect this COBOL project for likely bugs, unsafe data conversions, and calculation errors. Explain the evidence, affected values, and a careful possible correction. Do not claim a fix was compiled or verified."
    : "Explain the structure and behavior of this COBOL project. Describe the main flow, important data items, and how the code works, using source evidence.";
  const result = await request("/api/ask", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ question })
  });
  console.log(`\n${result.answer}\n`);
  if (result.citations?.length) {
    console.log("Source evidence:");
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
  console.log("\nType `debug ./file.cbl`, `explain ./file.cbl`, or `help`. Type `exit` to quit.\n");
  const prompt = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: "mango> " });
  prompt.prompt();
  for await (const line of prompt) {
    const [command, ...parts] = line.trim().split(/\s+/);
    if (["exit", "quit"].includes(command)) break;
    if (command === "help" || !command) help();
    else if (["debug", "explain"].includes(command)) {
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
  if (["debug", "explain"].includes(command)) return runAnalysis(command, args.join(" "));
  help();
  process.exitCode = 2;
}

main().catch(error => { console.error(`Mango: ${error.message}`); process.exitCode = 1; });
