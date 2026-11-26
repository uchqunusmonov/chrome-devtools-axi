import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { homedir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import {
  computeCodexConfigUpdate as computeAxiCodexConfigUpdate,
  computeSessionStartHookUpdate,
  extractNpmShimScriptPath,
  installSessionStartHooks,
  resolvePortableHookCommand,
  shouldInstallHooksForNodeAxiExecPath,
} from "axi-sdk-js";

interface HookEntry {
  type: "command";
  command: string;
  timeout?: number;
}

interface HookGroup {
  matcher: string;
  hooks: HookEntry[];
}

export interface HookSettings {
  hooks?: {
    SessionStart?: HookGroup[];
    [event: string]: HookGroup[] | undefined;
  };
  [key: string]: unknown;
}

export interface HookTarget {
  path: string;
}

export interface InstallHooksOptions {
  execPath?: string;
  homeDir?: string;
  jcodeHome?: string;
  env?: NodeJS.ProcessEnv;
  shouldInstall?: (execPath: string) => boolean;
}

export interface InstallJcodeHookOptions extends InstallHooksOptions {
  onError?: (message: string) => void;
}

const HOOK_MARKER = "chrome-devtools-axi";

/**
 * Resolve the Jcode config.toml path ($JCODE_HOME/config.toml, default ~/.jcode/config.toml).
 */
export function getJcodeConfigPath(
  home: string = homedir(),
  env: NodeJS.ProcessEnv = process.env,
): string {
  const jcodeHome = env.JCODE_HOME?.trim();
  const baseDir = jcodeHome ? jcodeHome : join(home, ".jcode");
  return join(baseDir, "config.toml");
}

/**
 * Only install hooks from packaged or installed entrypoints.
 * Development TypeScript entrypoints should not self-register.
 */
export function shouldInstallHooksForExecPath(execPath: string): boolean {
  return shouldInstallHooksForNodeAxiExecPath(execPath, {
    marker: HOOK_MARKER,
    binaryNames: [HOOK_MARKER],
    distEntrypoints: ["dist/bin/chrome-devtools-axi.js"],
  });
}

/**
 * Returns hook installation targets for supported agents.
 */
export function getHookTargets(): HookTarget[] {
  const home = homedir();
  return [
    { path: join(home, ".claude", "settings.json") },
    { path: join(home, ".codex", "hooks.json") },
    { path: join(home, ".codex", "config.toml") },
    { path: getJcodeConfigPath(home) },
  ];
}

/**
 * Pure function: compute the hook update for agent settings.
 * Works for both Claude Code (settings.json) and Codex CLI (hooks.json).
 * Returns [updatedSettings, changed].
 */
export function computeHookUpdate(
  settings: HookSettings,
  execPath: string,
): [HookSettings, boolean] {
  return computeSessionStartHookUpdate(settings, {
    marker: HOOK_MARKER,
    command: execPath,
    timeoutSeconds: 10,
  }) as [HookSettings, boolean];
}

/**
 * Pure function: ensure Codex hooks are enabled in config.toml.
 * Returns [updatedToml, changed].
 */
export function computeCodexConfigUpdate(content: string): [string, boolean] {
  return computeAxiCodexConfigUpdate(content);
}

/**
 * Quote a Jcode hook executable path if it contains whitespace or shell metacharacters.
 * Jcode splits hook commands shell-style (quotes and backslash escapes work) before exec.
 */
export function formatJcodeHookCommand(command: string): string {
  if (!/[\s"'\\]/.test(command)) {
    return command;
  }
  if (
    (command.startsWith('"') && command.endsWith('"')) ||
    (command.startsWith("'") && command.endsWith("'"))
  ) {
    return command;
  }
  return `"${command.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

function formatTomlString(value: string): string {
  return JSON.stringify(value);
}

function formatTomlStringArray(
  values: string[],
  multiline: boolean,
  indent: string,
  newline: string,
): string {
  if (!multiline) {
    return `[${values.map(formatTomlString).join(", ")}]`;
  }
  const itemIndent = `${indent}  `;
  const body = values
    .map((value) => `${itemIndent}${formatTomlString(value)},`)
    .join(newline);
  return `[${newline}${body}${newline}${indent}]`;
}

function parseHexUnicode(
  input: string,
  start: number,
  length: number,
): { char: string; end: number } | null {
  const hex = input.slice(start, start + length);
  if (hex.length !== length || !/^[0-9a-fA-F]+$/.test(hex)) {
    return null;
  }
  const codePoint = Number.parseInt(hex, 16);
  if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) {
    return null;
  }
  return { char: String.fromCodePoint(codePoint), end: start + length };
}

function parseTomlBasicString(
  input: string,
  start: number,
  multiline: boolean,
): { value: string; end: number } | null {
  let index = start + (multiline ? 3 : 1);
  if (multiline) {
    if (input[index] === "\r" && input[index + 1] === "\n") {
      index += 2;
    } else if (input[index] === "\n") {
      index += 1;
    }
  }

  let value = "";
  while (index < input.length) {
    const ch = input[index];
    if (multiline && input.startsWith('"""', index)) {
      let quoteCount = 0;
      while (input[index + quoteCount] === '"') {
        quoteCount += 1;
      }
      if (quoteCount <= 5) {
        value += '"'.repeat(quoteCount - 3);
        return { value, end: index + quoteCount };
      }
      return null;
    }
    if (!multiline && ch === '"') {
      return { value, end: index + 1 };
    }
    if (!multiline && (ch === "\n" || ch === "\r")) {
      return null;
    }
    if (ch === "\\") {
      const next = input[index + 1];
      if (next === undefined) {
        return null;
      }
      if (
        multiline &&
        (next === " " || next === "\t" || next === "\r" || next === "\n")
      ) {
        let trimIdx = index + 1;
        let sawNewline = false;
        while (trimIdx < input.length) {
          const ws = input[trimIdx];
          if (ws === "\n" || ws === "\r") {
            sawNewline = true;
            trimIdx += 1;
          } else if (ws === " " || ws === "\t") {
            trimIdx += 1;
          } else {
            break;
          }
        }
        if (!sawNewline) {
          return null;
        }
        index = trimIdx;
        continue;
      }
      switch (next) {
        case "b":
          value += "\b";
          index += 2;
          break;
        case "t":
          value += "\t";
          index += 2;
          break;
        case "n":
          value += "\n";
          index += 2;
          break;
        case "f":
          value += "\f";
          index += 2;
          break;
        case "r":
          value += "\r";
          index += 2;
          break;
        case '"':
          value += '"';
          index += 2;
          break;
        case "\\":
          value += "\\";
          index += 2;
          break;
        case "u": {
          const parsed = parseHexUnicode(input, index + 2, 4);
          if (!parsed) return null;
          value += parsed.char;
          index = parsed.end;
          break;
        }
        case "U": {
          const parsed = parseHexUnicode(input, index + 2, 8);
          if (!parsed) return null;
          value += parsed.char;
          index = parsed.end;
          break;
        }
        default:
          return null;
      }
      continue;
    }
    value += ch;
    index += 1;
  }
  return null;
}

function parseTomlLiteralString(
  input: string,
  start: number,
  multiline: boolean,
): { value: string; end: number } | null {
  let index = start + (multiline ? 3 : 1);
  if (multiline) {
    if (input[index] === "\r" && input[index + 1] === "\n") {
      index += 2;
    } else if (input[index] === "\n") {
      index += 1;
    }
  }

  let value = "";
  while (index < input.length) {
    const ch = input[index];
    if (multiline && input.startsWith("'''", index)) {
      let quoteCount = 0;
      while (input[index + quoteCount] === "'") {
        quoteCount += 1;
      }
      if (quoteCount <= 5) {
        value += "'".repeat(quoteCount - 3);
        return { value, end: index + quoteCount };
      }
      return null;
    }
    if (!multiline && ch === "'") {
      return { value, end: index + 1 };
    }
    if (!multiline && (ch === "\n" || ch === "\r")) {
      return null;
    }
    value += ch;
    index += 1;
  }
  return null;
}

function parseTomlStringToken(
  input: string,
  start: number,
): { value: string; end: number } | null {
  if (input.startsWith('"""', start)) {
    return parseTomlBasicString(input, start, true);
  }
  if (input[start] === '"') {
    return parseTomlBasicString(input, start, false);
  }
  if (input.startsWith("'''", start)) {
    return parseTomlLiteralString(input, start, true);
  }
  if (input[start] === "'") {
    return parseTomlLiteralString(input, start, false);
  }
  return null;
}

function skipHorizontalWhitespace(input: string, start: number): number {
  let index = start;
  while (
    index < input.length &&
    (input[index] === " " || input[index] === "\t")
  ) {
    index += 1;
  }
  return index;
}

function skipArrayTrivia(input: string, start: number): number {
  let index = start;
  while (index < input.length) {
    const ch = input[index];
    if (ch === " " || ch === "\t" || ch === "\n" || ch === "\r") {
      index += 1;
      continue;
    }
    if (ch === "#") {
      while (
        index < input.length &&
        input[index] !== "\n" &&
        input[index] !== "\r"
      ) {
        index += 1;
      }
      continue;
    }
    break;
  }
  return index;
}

function parseTomlTableHeader(
  line: string,
): { isArrayOfTables: boolean; segments: string[] } | null {
  let index = skipHorizontalWhitespace(line, 0);
  if (line[index] !== "[") {
    return null;
  }
  const isArrayOfTables = line[index + 1] === "[";
  index += isArrayOfTables ? 2 : 1;

  const segments: string[] = [];
  while (index < line.length) {
    index = skipHorizontalWhitespace(line, index);
    const ch = line[index];
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlStringToken(line, index);
      if (!parsed) {
        return null;
      }
      segments.push(parsed.value);
      index = parsed.end;
    } else {
      const bareMatch = line.slice(index).match(/^[A-Za-z0-9_-]+/);
      if (!bareMatch) {
        return null;
      }
      segments.push(bareMatch[0]);
      index += bareMatch[0].length;
    }

    index = skipHorizontalWhitespace(line, index);
    if (line[index] === ".") {
      index += 1;
      continue;
    }
    break;
  }

  if (segments.length === 0) {
    return null;
  }

  if (isArrayOfTables) {
    if (!line.startsWith("]]", index)) {
      return null;
    }
    index += 2;
  } else {
    if (line[index] !== "]") {
      return null;
    }
    index += 1;
  }

  index = skipHorizontalWhitespace(line, index);
  if (index < line.length && line[index] !== "#") {
    return null;
  }

  return { isArrayOfTables, segments };
}

interface TomlScanState {
  multilineQuote: '"""' | "'''" | null;
  bracketDepth: number;
  braceDepth: number;
}

function advanceTomlScanState(line: string, state: TomlScanState): void {
  let index = 0;
  while (index < line.length) {
    if (state.multilineQuote === '"""') {
      if (line[index] === "\\") {
        index += 2;
        continue;
      }
      if (line.startsWith('"""', index)) {
        let quoteCount = 0;
        while (line[index + quoteCount] === '"') {
          quoteCount += 1;
        }
        state.multilineQuote = null;
        index += Math.min(quoteCount, 5);
        continue;
      }
      index += 1;
      continue;
    }
    if (state.multilineQuote === "'''") {
      if (line.startsWith("'''", index)) {
        let quoteCount = 0;
        while (line[index + quoteCount] === "'") {
          quoteCount += 1;
        }
        state.multilineQuote = null;
        index += Math.min(quoteCount, 5);
        continue;
      }
      index += 1;
      continue;
    }

    const ch = line[index];
    if (ch === "#") {
      return;
    }
    if (line.startsWith('"""', index)) {
      state.multilineQuote = '"""';
      index += 3;
      continue;
    }
    if (line.startsWith("'''", index)) {
      state.multilineQuote = "'''";
      index += 3;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const parsed = parseTomlStringToken(line, index);
      index = parsed ? parsed.end : line.length;
      continue;
    }
    if (ch === "[") {
      state.bracketDepth += 1;
    } else if (ch === "]") {
      state.bracketDepth = Math.max(0, state.bracketDepth - 1);
    } else if (ch === "{") {
      state.braceDepth += 1;
    } else if (ch === "}") {
      state.braceDepth = Math.max(0, state.braceDepth - 1);
    }
    index += 1;
  }
}

interface ParsedSessionStartValue {
  kind: "string" | "array";
  values: string[];
  endOffset: number;
  trailingComment: string;
}

function parseTrailingLineRemainder(
  input: string,
  offset: number,
): { endOffset: number; trailingComment: string } {
  let lineEnd = offset;
  while (
    lineEnd < input.length &&
    input[lineEnd] !== "\n" &&
    input[lineEnd] !== "\r"
  ) {
    lineEnd += 1;
  }
  const rest = input.slice(offset, lineEnd);
  if (!/^\s*(?:#.*)?$/.test(rest)) {
    throw new Error(
      "Unexpected trailing tokens after [hooks].session_start value",
    );
  }
  return {
    endOffset: lineEnd,
    trailingComment: rest.trim().length > 0 ? rest : "",
  };
}

function parseSessionStartValue(
  input: string,
  valueStartOffset: number,
): ParsedSessionStartValue {
  const start = skipHorizontalWhitespace(input, valueStartOffset);
  const ch = input[start];

  if (ch === '"' || ch === "'") {
    const parsed = parseTomlStringToken(input, start);
    if (!parsed) {
      throw new Error("Invalid string literal in [hooks].session_start");
    }
    const { endOffset, trailingComment } = parseTrailingLineRemainder(
      input,
      parsed.end,
    );
    return {
      kind: "string",
      values: [parsed.value],
      endOffset,
      trailingComment,
    };
  }

  if (ch === "[") {
    const values: string[] = [];
    let index = start + 1;
    while (index < input.length) {
      index = skipArrayTrivia(input, index);
      if (input[index] === "]") {
        const { endOffset, trailingComment } = parseTrailingLineRemainder(
          input,
          index + 1,
        );
        return {
          kind: "array",
          values,
          endOffset,
          trailingComment,
        };
      }
      const parsed = parseTomlStringToken(input, index);
      if (!parsed) {
        throw new Error(
          "Unsupported non-string entry in [hooks].session_start array",
        );
      }
      values.push(parsed.value);
      index = skipArrayTrivia(input, parsed.end);
      if (input[index] === ",") {
        index += 1;
        continue;
      }
      if (input[index] === "]") {
        const { endOffset, trailingComment } = parseTrailingLineRemainder(
          input,
          index + 1,
        );
        return {
          kind: "array",
          values,
          endOffset,
          trailingComment,
        };
      }
      throw new Error("Invalid TOML array syntax in [hooks].session_start");
    }
    throw new Error("Unterminated TOML array in [hooks].session_start");
  }

  throw new Error(
    "Unsupported [hooks].session_start value; expected string or array of strings",
  );
}

function isManagedJcodeHook(entry: string): boolean {
  return entry.includes(HOOK_MARKER);
}

function computeNextSessionStartEntries(
  existingValues: string[],
  command: string,
): { entries: string[]; changed: boolean; hadNonEmptyExisting: boolean } {
  const next: string[] = [];
  let changed = false;
  let foundManaged = false;
  let hadNonEmptyExisting = false;

  for (const entry of existingValues) {
    if (entry.trim().length === 0) {
      changed = true;
      continue;
    }
    hadNonEmptyExisting = true;
    if (!isManagedJcodeHook(entry)) {
      next.push(entry);
      continue;
    }
    if (foundManaged) {
      changed = true;
      continue;
    }
    foundManaged = true;
    if (entry !== command) {
      changed = true;
    }
    next.push(command);
  }

  if (!foundManaged) {
    next.push(command);
    changed = true;
  }

  return { entries: next, changed, hadNonEmptyExisting };
}

/**
 * Pure function: idempotently register or repair the chrome-devtools-axi
 * SessionStart hook under [hooks].session_start in Jcode's config.toml.
 * Preserves existing user hooks (string or array) and all other TOML sections.
 * Returns [updatedToml, changed].
 */
export function computeJcodeConfigUpdate(
  content: string,
  command: string,
): [string, boolean] {
  const newline = content.includes("\r\n") ? "\r\n" : "\n";
  const normalized = content.length === 0 ? "" : content;
  const freshEntry = `session_start = ${formatTomlStringArray([command], false, "", newline)}`;

  if (normalized.trim().length === 0) {
    return [`[hooks]${newline}${freshEntry}${newline}`, true];
  }

  // Track exact line start offsets so multi-line values can be parsed cleanly.
  const lineInfos: Array<{ text: string; start: number; end: number }> = [];
  let cursor = 0;
  while (cursor <= normalized.length) {
    const lfIdx = normalized.indexOf("\n", cursor);
    if (lfIdx === -1) {
      const text = normalized.slice(cursor);
      lineInfos.push({ text, start: cursor, end: normalized.length });
      break;
    }
    const isCrlf = lfIdx > cursor && normalized[lfIdx - 1] === "\r";
    const textEnd = isCrlf ? lfIdx - 1 : lfIdx;
    lineInfos.push({
      text: normalized.slice(cursor, textEnd),
      start: cursor,
      end: textEnd,
    });
    cursor = lfIdx + 1;
  }

  const scanState: TomlScanState = {
    multilineQuote: null,
    bracketDepth: 0,
    braceDepth: 0,
  };
  let currentSection: "top" | "hooks" | "other" = "top";
  let sawHooksSection = false;
  let hooksLastContentLine = -1;

  for (let i = 0; i < lineInfos.length; i++) {
    const { text: line, start: lineStart } = lineInfos[i];
    const atTopLevelDepth =
      scanState.multilineQuote === null &&
      scanState.bracketDepth === 0 &&
      scanState.braceDepth === 0;

    if (atTopLevelDepth) {
      const header = parseTomlTableHeader(line);
      if (header) {
        if (
          !header.isArrayOfTables &&
          header.segments.length === 1 &&
          header.segments[0] === "hooks"
        ) {
          currentSection = "hooks";
          sawHooksSection = true;
          hooksLastContentLine = i;
        } else {
          currentSection = "other";
        }
        continue;
      }

      const keyMatch =
        currentSection === "hooks"
          ? line.match(
              /^(\s*)(?:session_start|"session_start"|'session_start')(\s*=\s*)/,
            )
          : currentSection === "top"
            ? line.match(
                /^(\s*)(?:hooks|"hooks"|'hooks')\s*\.\s*(?:session_start|"session_start"|'session_start')(\s*=\s*)/,
              )
            : null;

      if (keyMatch) {
        const indent = keyMatch[1];
        const keyPrefix = keyMatch[0].slice(indent.length);
        const valueStartOffset = lineStart + keyMatch[0].length;
        const parsed = parseSessionStartValue(normalized, valueStartOffset);
        const { entries, changed, hadNonEmptyExisting } =
          computeNextSessionStartEntries(parsed.values, command);

        if (!changed) {
          return [content, false];
        }

        const isMultiline = normalized
          .slice(lineStart, parsed.endOffset)
          .includes("\n");
        const formattedValue =
          parsed.kind === "string" &&
          entries.length === 1 &&
          hadNonEmptyExisting
            ? formatTomlString(entries[0])
            : formatTomlStringArray(entries, isMultiline, indent, newline);

        const replacement = `${indent}${keyPrefix}${formattedValue}${parsed.trailingComment}`;
        const updated =
          normalized.slice(0, lineStart) +
          replacement +
          normalized.slice(parsed.endOffset);
        return [updated, true];
      }
    }

    advanceTomlScanState(line, scanState);

    if (
      currentSection === "hooks" &&
      (line.trim().length > 0 ||
        scanState.multilineQuote !== null ||
        scanState.bracketDepth > 0 ||
        scanState.braceDepth > 0)
    ) {
      hooksLastContentLine = i;
    }
  }

  if (sawHooksSection && hooksLastContentLine >= 0) {
    const insertAt = lineInfos[hooksLastContentLine].end;
    const before = normalized.slice(0, insertAt);
    const after = normalized.slice(insertAt);
    if (after.length === 0) {
      return [`${before}${newline}${freshEntry}${newline}`, true];
    }
    return [`${before}${newline}${freshEntry}${after}`, true];
  }

  const separator = normalized.endsWith(`${newline}${newline}`)
    ? ""
    : normalized.endsWith(newline)
      ? newline
      : `${newline}${newline}`;
  return [
    `${normalized}${separator}[hooks]${newline}${freshEntry}${newline}`,
    true,
  ];
}

function buildDefaultPortableCommandContext(
  env: NodeJS.ProcessEnv = process.env,
) {
  const rawPath = env.PATH ?? env.Path ?? "";
  const pathEntries = rawPath.split(delimiter).filter(Boolean);
  const pathExtensions =
    process.platform === "win32"
      ? ["", ...(env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD").split(";")]
      : [""];
  return {
    pathEntries,
    pathExtensions,
    resolveRealPath: (absolutePath: string) => {
      try {
        const stat = statSync(absolutePath);
        if (!stat.isFile()) {
          return undefined;
        }
        return realpathSync(absolutePath);
      } catch {
        return undefined;
      }
    },
    resolveShimTarget: (shimPath: string) => {
      try {
        const relative = extractNpmShimScriptPath(
          readFileSync(shimPath, "utf-8"),
        );
        if (!relative) {
          return undefined;
        }
        return realpathSync(resolve(dirname(shimPath), relative));
      } catch {
        return undefined;
      }
    },
  };
}

/**
 * Idempotently install the chrome-devtools-axi SessionStart hook into Jcode's config.toml.
 */
export function installJcodeSessionStartHook(
  options: InstallJcodeHookOptions = {},
): void {
  const rawExecPath = options.execPath ?? process.argv[1] ?? "";
  if (!rawExecPath) {
    return;
  }
  const execPath = resolve(rawExecPath);
  const shouldInstall = options.shouldInstall ?? shouldInstallHooksForExecPath;
  if (!shouldInstall(execPath)) {
    return;
  }

  const env = options.env ?? process.env;
  const home = options.homeDir ?? homedir();
  const configPath = options.jcodeHome?.trim()
    ? join(options.jcodeHome.trim(), "config.toml")
    : getJcodeConfigPath(home, env);

  const portableCommand = resolvePortableHookCommand(
    execPath,
    [HOOK_MARKER],
    HOOK_MARKER,
    buildDefaultPortableCommandContext(env),
  );
  const command = formatJcodeHookCommand(portableCommand);

  try {
    const current = existsSync(configPath)
      ? readFileSync(configPath, "utf-8")
      : "";
    const [updated, changed] = computeJcodeConfigUpdate(current, command);
    if (changed) {
      mkdirSync(dirname(configPath), { recursive: true });
      writeFileSync(configPath, updated, "utf-8");
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    options.onError?.(`${configPath}: ${message}`);
  }
}

/**
 * Idempotently install session hooks into all supported agents.
 * Silently does nothing on any error.
 */
export function installHooks(): void {
  try {
    installHooksOrThrow();
  } catch {
    // Best-effort — never fail the CLI over hook installation
  }
}

export function installHooksOrThrow(options: InstallHooksOptions = {}): void {
  const errors: string[] = [];
  const shouldInstall = options.shouldInstall ?? shouldInstallHooksForExecPath;

  installSessionStartHooks({
    marker: HOOK_MARKER,
    timeoutSeconds: 10,
    ...(options.execPath !== undefined ? { execPath: options.execPath } : {}),
    ...(options.homeDir !== undefined ? { homeDir: options.homeDir } : {}),
    shouldInstall,
    onError: (message) => {
      errors.push(message);
    },
  });

  installJcodeSessionStartHook({
    ...options,
    shouldInstall,
    onError: (message) => {
      errors.push(message);
    },
  });

  if (errors.length > 0) {
    throw new Error(errors.join("\n"));
  }
}
