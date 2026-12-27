#!/usr/bin/env node
import { readdirSync, readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const SOURCE_EXT = /\.(?:[cm]?[jt]s|[jt]sx)$/u;
const FILE_LINE_CAPS = {
  "scripts/duty-board.py": 1305,
  "src/chief-ledger.ts": 499,
  "src/chief.ts": 496,
  "src/dm-followup.ts": 465,
  "src/http.ts": 619,
  "src/review-forward.ts": 434,
  "src/sentry-action.ts": 460,
};
const LEGACY_FUNCTION_LINE_CAPS = {
  "src/cancellation.ts:cancelThread": 144,
  "src/chief-callback.ts:chiefCallback": 102,
  "src/config.ts:loadRelayConfig": 165,
  "src/dm-followup.ts:handleDmFollowupPayload": 133,
  "src/http.ts:acceptSlack": 181,
  "src/http.ts:consumeQueue": 141,
  "src/review-forward.ts:acceptSlackInteractivity": 206,
  "src/sentry-action.ts:routeSentryActionInteractivity": 180,
  "src/thread-router.ts:routeSlackThreadEvent": 280,
};
// Modules loaded by external runtimes can be listed with the matching entry contract.
const ORPHAN_ALLOWLIST = {};

function filesIn(dir) {
  return readdirSync(resolve(ROOT, dir), { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile() && SOURCE_EXT.test(entry.name))
    .map((entry) => resolve(entry.parentPath, entry.name))
    .sort();
}

function forEachNode(root, onNode) {
  function visit(node) {
    onNode(node);
    ts.forEachChild(node, visit);
  }
  visit(root);
}

function moduleSpecifier(node) {
  if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) return node.moduleSpecifier;
  if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference)) {
    return node.moduleReference.expression;
  }
  if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) return node.argument.literal;
  if (ts.isCallExpression(node) && (
    node.expression.kind === ts.SyntaxKind.ImportKeyword
    || (ts.isIdentifier(node.expression) && node.expression.text === "require")
  )) return node.arguments[0];
}

function importGraph(sources, options) {
  const resolution = ts.createModuleResolutionCache(ROOT, (name) => name, options);
  return new Map([...sources].map(([file, source]) => {
    const edges = new Set();
    forEachNode(source, (node) => {
      const specifier = moduleSpecifier(node);
      if (!specifier || !ts.isStringLiteralLike(specifier)) return;
      const dependency = ts.resolveModuleName(specifier.text, file, options, ts.sys, resolution).resolvedModule;
      if (dependency && sources.has(dependency.resolvedFileName)) edges.add(dependency.resolvedFileName);
    });
    return [file, edges];
  }));
}

function findCycle(graph) {
  const active = new Set();
  const seen = new Set();
  function visit(file) {
    if (active.has(file)) {
      const path = [...active];
      return [...path.slice(path.indexOf(file)), file];
    }
    if (seen.has(file)) return undefined;
    seen.add(file);
    active.add(file);
    for (const dependency of graph.get(file) ?? []) {
      const cycle = visit(dependency);
      if (cycle) return cycle;
    }
    active.delete(file);
  }
  for (const file of graph.keys()) {
    const cycle = visit(file);
    if (cycle) return cycle;
  }
}

function reachableFrom(graph, entries) {
  const pending = [...entries];
  const seen = new Set();
  while (pending.length) {
    const file = pending.pop();
    if (seen.has(file)) continue;
    seen.add(file);
    for (const dependency of graph.get(file) ?? []) pending.push(dependency);
  }
  return seen;
}

function functionName(node, source) {
  const names = [];
  for (let scope = node; scope && scope !== source; scope = scope.parent) {
    if (!ts.isFunctionLike(scope) && !ts.isClassLike(scope)) continue;
    const named = scope.name ?? (ts.isVariableDeclaration(scope.parent) ? scope.parent.name : undefined);
    const line = source.getLineAndCharacterOfPosition(scope.getStart(source)).line + 1;
    names.unshift(named?.getText(source) ?? `line ${line}`);
  }
  return names.join(".");
}

function budgetViolations(files, sources) {
  const violations = [];
  for (const file of [...files, resolve(ROOT, "scripts/duty-board.py")]) {
    const display = relative(ROOT, file);
    const lines = readFileSync(file, "utf8").replace(/\r?\n$/u, "").split(/\r?\n/u).length;
    const cap = FILE_LINE_CAPS[display] ?? 500;
    if (lines > cap) violations.push(`${display}: ${lines} lines > cap ${cap}`);
  }
  for (const file of files) {
    const source = sources.get(file);
    forEachNode(source, (node) => {
      if (!ts.isFunctionLike(node) || !node.body) return;
      const first = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
      const last = source.getLineAndCharacterOfPosition(node.end).line;
      const display = `${relative(ROOT, file)}:${functionName(node, source)}`;
      const cap = LEGACY_FUNCTION_LINE_CAPS[display] ?? 100;
      if (last - first + 1 > cap) violations.push(`${display}: ${last - first + 1} lines > cap ${cap}`);
    });
  }
  return violations;
}

function unusedExports(program, sourceFiles) {
  const checker = program.getTypeChecker();
  const references = new Map();
  const target = (symbol) => symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
  for (const source of program.getSourceFiles()) {
    if (source.isDeclarationFile || !source.fileName.startsWith(ROOT)) continue;
    forEachNode(source, (node) => {
      if (!ts.isIdentifier(node)) return;
      const symbol = checker.getSymbolAtLocation(node);
      if (!symbol) return;
      const binding = target(symbol);
      if (!references.has(binding)) references.set(binding, new Set());
      references.get(binding).add(source.fileName);
    });
  }
  const findings = [];
  for (const source of sourceFiles) {
    const module = checker.getSymbolAtLocation(source);
    if (!module) continue;
    for (const symbol of checker.getExportsOfModule(module)) {
      const users = references.get(target(symbol));
      if (!users || [...users].every((file) => file === source.fileName)) {
        findings.push(`${relative(ROOT, source.fileName)}:${symbol.getName()}`);
      }
    }
  }
  return findings.sort();
}

function readConfig(path) {
  const absolute = resolve(ROOT, path);
  const result = ts.readConfigFile(absolute, ts.sys.readFile);
  if (result.error) throw new Error(ts.flattenDiagnosticMessageText(result.error.messageText, "\n"));
  return result.config;
}

function main() {
  const src = filesIn("src");
  const api = filesIn("api");
  const cloudFunctions = filesIn("cloud-functions");
  const handlerFiles = new Set([...api, ...cloudFunctions]);
  const entries = new Set([...handlerFiles, ...filesIn("scripts")]);
  const worker = readConfig("wrangler.jsonc").main;
  if (worker) entries.add(resolve(ROOT, worker));
  const config = ts.parseJsonConfigFileContent(readConfig("tsconfig.json"), ts.sys, ROOT);
  const files = [...src, ...api];
  const options = { ...config.options, allowJs: true };
  const program = ts.createProgram([...new Set([...files, ...entries, ...config.fileNames])], options,
    ts.createCompilerHost(options, true));
  const graphFiles = new Set([...files, ...entries]);
  const sources = new Map(program.getSourceFiles()
    .filter((source) => graphFiles.has(source.fileName))
    .map((source) => [source.fileName, source]));
  const graph = importGraph(sources, options);
  const core = new Set(files);
  const cycle = findCycle(new Map(files.map((file) => [file, [...graph.get(file)].filter((edge) => core.has(edge))])));
  const reachable = reachableFrom(graph, entries);
  const violations = budgetViolations(files, sources);
  if (cycle) violations.push(`Import cycle: ${cycle.map((file) => relative(ROOT, file)).join(" -> ")}`);
  for (const file of src) {
    const display = relative(ROOT, file);
    if (!reachable.has(file) && !Object.hasOwn(ORPHAN_ALLOWLIST, display)) {
      violations.push(`Orphan module: ${display}`);
    }
  }
  for (const file of src) {
    for (const dependency of graph.get(file)) {
      if (handlerFiles.has(dependency)) violations.push(`Reverse import: ${relative(ROOT, file)} -> ${relative(ROOT, dependency)}`);
    }
  }
  const findings = unusedExports(program, src.filter((file) => !entries.has(file)).map((file) => sources.get(file)));
  console.log(`Exports with no static cross-file references (advisory): ${findings.length}`);
  for (const finding of findings) console.log(`  ${finding}`);
  if (violations.length) {
    for (const violation of violations) console.error(violation);
    return 1;
  }
  console.log(`Import graph, entry reachability and length budgets passed for ${files.length} source modules.`);
  return 0;
}

process.exitCode = main();
