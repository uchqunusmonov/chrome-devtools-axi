import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it, expect, vi } from "vitest";

const { installSessionStartHooks } = vi.hoisted(() => ({
  installSessionStartHooks: vi.fn(),
}));

vi.mock("axi-sdk-js", async () => {
  const actual =
    await vi.importActual<typeof import("axi-sdk-js")>("axi-sdk-js");
  return {
    ...actual,
    installSessionStartHooks,
  };
});

import {
  computeCodexConfigUpdate,
  computeHookUpdate,
  computeJcodeConfigUpdate,
  formatJcodeHookCommand,
  getHookTargets,
  getJcodeConfigPath,
  installHooksOrThrow,
  installJcodeSessionStartHook,
  shouldInstallHooksForExecPath,
} from "../src/hooks.js";
import { getCommandHelp, main } from "../src/cli.js";

describe("installHooksOrThrow", () => {
  it("throws when the hook installer reports an internal install error", () => {
    installSessionStartHooks.mockImplementationOnce((options) => {
      options.onError?.("/home/user/.claude/settings.json: permission denied");
    });

    expect(() => installHooksOrThrow()).toThrow(
      "/home/user/.claude/settings.json: permission denied",
    );
  });
});

describe("computeHookUpdate", () => {
  it("installs hook when settings have no hooks", () => {
    const settings = {};
    const [updated, changed] = computeHookUpdate(
      settings,
      "/usr/bin/chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated.hooks).toBeDefined();
    expect(updated.hooks!.SessionStart).toBeDefined();
    expect(updated.hooks!.SessionStart!.length).toBeGreaterThan(0);
    const hookCmd = JSON.stringify(updated);
    expect(hookCmd).toContain("chrome-devtools-axi");
  });

  it("installs hook alongside existing hooks", () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              {
                type: "command" as const,
                command: "other-tool status",
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    const [updated, changed] = computeHookUpdate(
      settings,
      "/usr/bin/chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    const str = JSON.stringify(updated);
    expect(str).toContain("other-tool status");
    expect(str).toContain("chrome-devtools-axi");
  });

  it("is a no-op when hook exists with correct path", () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              {
                type: "command" as const,
                command: "/usr/bin/chrome-devtools-axi",
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    const [, changed] = computeHookUpdate(
      settings,
      "/usr/bin/chrome-devtools-axi",
    );
    expect(changed).toBe(false);
  });

  it("repairs hook when executable path changed", () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              {
                type: "command" as const,
                command: "/old/path/chrome-devtools-axi",
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    const [updated, changed] = computeHookUpdate(
      settings,
      "/new/path/chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    const str = JSON.stringify(updated);
    expect(str).toContain("/new/path/chrome-devtools-axi");
    expect(str).not.toContain("/old/path/");
  });

  it("preserves other event hooks", () => {
    const settings = {
      hooks: {
        SessionEnd: [
          {
            matcher: "",
            hooks: [
              {
                type: "command" as const,
                command: "cleanup-tool run",
                timeout: 5,
              },
            ],
          },
        ],
      },
    };
    const [updated, changed] = computeHookUpdate(
      settings,
      "/usr/bin/chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    const str = JSON.stringify(updated);
    expect(str).toContain("cleanup-tool run");
    expect(str).toContain("chrome-devtools-axi");
  });

  it("repairs hooks regardless of whether the exec path is production-eligible", () => {
    const settings = {
      hooks: {
        SessionStart: [
          {
            matcher: "",
            hooks: [
              {
                type: "command" as const,
                command: "/usr/local/bin/chrome-devtools-axi",
                timeout: 10,
              },
            ],
          },
        ],
      },
    };
    const [updated, changed] = computeHookUpdate(
      settings,
      "/Users/kunchen/.airlock/worktrees/bf2b16b1f6b6/pool-3/bin/chrome-devtools-axi.ts",
    );
    expect(changed).toBe(true);
    expect(JSON.stringify(updated)).toContain(
      "/Users/kunchen/.airlock/worktrees/bf2b16b1f6b6/pool-3/bin/chrome-devtools-axi.ts",
    );
  });
});

describe("shouldInstallHooksForExecPath", () => {
  it("rejects non-production TypeScript entrypoints", () => {
    expect(
      shouldInstallHooksForExecPath(
        "/Users/kunchen/.airlock/worktrees/bf2b16b1f6b6/pool-3/bin/chrome-devtools-axi.ts",
      ),
    ).toBe(false);
  });

  it("accepts packaged dist entrypoints", () => {
    expect(
      shouldInstallHooksForExecPath(
        "/Users/kunchen/github/kunchenguid/chrome-devtools-axi/dist/bin/chrome-devtools-axi.js",
      ),
    ).toBe(true);
  });
});

describe("getHookTargets", () => {
  it("returns Claude, both Codex, and Jcode targets", () => {
    const originalJcodeHome = process.env.JCODE_HOME;
    delete process.env.JCODE_HOME;
    try {
      const targets = getHookTargets();
      expect(targets.length).toBe(4);
      expect(targets.some((t) => t.path.includes(".claude"))).toBe(true);
      expect(targets.some((t) => t.path.includes(".codex/hooks.json"))).toBe(
        true,
      );
      expect(targets.some((t) => t.path.includes(".codex/config.toml"))).toBe(
        true,
      );
      expect(targets.some((t) => t.path.includes(".jcode/config.toml"))).toBe(
        true,
      );
    } finally {
      if (originalJcodeHome === undefined) {
        delete process.env.JCODE_HOME;
      } else {
        process.env.JCODE_HOME = originalJcodeHome;
      }
    }
  });

  it("uses JCODE_HOME when set", () => {
    const originalJcodeHome = process.env.JCODE_HOME;
    process.env.JCODE_HOME = "/tmp/custom-jcode-home";
    try {
      const targets = getHookTargets();
      expect(
        targets.some((t) => t.path === "/tmp/custom-jcode-home/config.toml"),
      ).toBe(true);
    } finally {
      if (originalJcodeHome === undefined) {
        delete process.env.JCODE_HOME;
      } else {
        process.env.JCODE_HOME = originalJcodeHome;
      }
    }
  });

  it("Claude target reads from settings.json", () => {
    const claude = getHookTargets().find((t) => t.path.includes(".claude"));
    expect(claude!.path).toMatch(/settings\.json$/);
  });

  it("Codex target reads from hooks.json", () => {
    const codex = getHookTargets().find((t) => t.path.includes(".codex"));
    expect(codex!.path).toMatch(/hooks\.json$/);
  });

  it("Codex config target reads from config.toml", () => {
    const codex = getHookTargets().find((t) =>
      t.path.includes(".codex/config.toml"),
    );
    expect(codex!.path).toMatch(/config\.toml$/);
  });

  it("Jcode config target resolves $JCODE_HOME or defaults to ~/.jcode/config.toml", () => {
    expect(getJcodeConfigPath("/home/tester", {})).toBe(
      join("/home/tester", ".jcode", "config.toml"),
    );
    expect(getJcodeConfigPath("/home/tester", { JCODE_HOME: "   " })).toBe(
      join("/home/tester", ".jcode", "config.toml"),
    );
    expect(
      getJcodeConfigPath("/home/tester", { JCODE_HOME: "/var/tmp/jcode" }),
    ).toBe(join("/var/tmp/jcode", "config.toml"));
  });
});

describe("formatJcodeHookCommand", () => {
  it("leaves plain binary names and paths without whitespace unchanged", () => {
    expect(formatJcodeHookCommand("chrome-devtools-axi")).toBe(
      "chrome-devtools-axi",
    );
    expect(formatJcodeHookCommand("/usr/local/bin/chrome-devtools-axi")).toBe(
      "/usr/local/bin/chrome-devtools-axi",
    );
  });

  it("quotes paths containing whitespace and avoids double-quoting", () => {
    expect(
      formatJcodeHookCommand("/Users/Jane Doe/bin/chrome-devtools-axi"),
    ).toBe('"/Users/Jane Doe/bin/chrome-devtools-axi"');
    expect(
      formatJcodeHookCommand('"/Users/Jane Doe/bin/chrome-devtools-axi"'),
    ).toBe('"/Users/Jane Doe/bin/chrome-devtools-axi"');
  });
});

describe("computeJcodeConfigUpdate", () => {
  it("creates a [hooks] section when config is empty or whitespace-only", () => {
    const [updated, changed] = computeJcodeConfigUpdate(
      "",
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe('[hooks]\nsession_start = ["chrome-devtools-axi"]\n');

    const [wsUpdated, wsChanged] = computeJcodeConfigUpdate(
      "  \n\t\n",
      "chrome-devtools-axi",
    );
    expect(wsChanged).toBe(true);
    expect(wsUpdated).toBe(
      '[hooks]\nsession_start = ["chrome-devtools-axi"]\n',
    );
  });

  it("adds session_start to an existing [hooks] section while preserving other hooks", () => {
    const input = [
      "[hooks]",
      'turn_end = "~/bin/jcode-turn-notify"',
      "pre_tool_timeout_ms = 5000",
      "",
      "[model]",
      'name = "claude-sonnet"',
      "",
    ].join("\n");
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      [
        "[hooks]",
        'turn_end = "~/bin/jcode-turn-notify"',
        "pre_tool_timeout_ms = 5000",
        'session_start = ["chrome-devtools-axi"]',
        "",
        "[model]",
        'name = "claude-sonnet"',
        "",
      ].join("\n"),
    );
  });

  it("merges an existing string session_start hook into a TOML array", () => {
    const input =
      '[hooks]\nsession_start = "~/bin/jcode-event-log" # observer\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/jcode-event-log", "chrome-devtools-axi"] # observer\n',
    );
  });

  it("merges a single-quoted literal string session_start hook into a TOML array", () => {
    const input = "[hooks]\nsession_start = '~/bin/my hook #1'\n";
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/my hook #1", "chrome-devtools-axi"]\n',
    );
  });

  it("replaces an empty string placeholder cleanly", () => {
    const input = '[hooks]\nsession_start = "" # observer\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["chrome-devtools-axi"] # observer\n',
    );
  });

  it("appends to an existing session_start array", () => {
    const input =
      '[hooks]\nsession_start = ["~/bin/hook-one", "~/bin/hook-two"]\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nsession_start = ["~/bin/hook-one", "~/bin/hook-two", "chrome-devtools-axi"]\n',
    );
  });

  it("appends cleanly to a multiline session_start array", () => {
    const input = [
      "[hooks]",
      "session_start = [",
      '  "~/bin/hook-one", # keep comment in parser',
      '  "~/bin/hook-two",',
      "]",
      "",
    ].join("\n");
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      [
        "[hooks]",
        "session_start = [",
        '  "~/bin/hook-one",',
        '  "~/bin/hook-two",',
        '  "chrome-devtools-axi",',
        "]",
        "",
      ].join("\n"),
    );
  });

  it("is idempotent on rerun for array, string, and multiline configs", () => {
    const [first, firstChanged] = computeJcodeConfigUpdate(
      "",
      "chrome-devtools-axi",
    );
    expect(firstChanged).toBe(true);
    const [second, secondChanged] = computeJcodeConfigUpdate(
      first,
      "chrome-devtools-axi",
    );
    expect(secondChanged).toBe(false);
    expect(second).toBe(first);

    const singleString = '[hooks]\nsession_start = "chrome-devtools-axi"\n';
    expect(
      computeJcodeConfigUpdate(singleString, "chrome-devtools-axi"),
    ).toEqual([singleString, false]);

    const mergedArray =
      '[hooks]\nsession_start = ["~/bin/hook-one", "chrome-devtools-axi"]\n';
    expect(
      computeJcodeConfigUpdate(mergedArray, "chrome-devtools-axi"),
    ).toEqual([mergedArray, false]);

    const multiline = [
      "[hooks]",
      "session_start = [",
      '  "~/bin/hook-one",',
      '  "chrome-devtools-axi",',
      "]",
      "",
    ].join("\n");
    expect(computeJcodeConfigUpdate(multiline, "chrome-devtools-axi")).toEqual([
      multiline,
      false,
    ]);
  });

  it("repairs stale managed paths and deduplicates managed entries", () => {
    const staleString =
      '[hooks]\nsession_start = "/old/path/chrome-devtools-axi"\n';
    expect(
      computeJcodeConfigUpdate(staleString, "/new/path/chrome-devtools-axi"),
    ).toEqual([
      '[hooks]\nsession_start = "/new/path/chrome-devtools-axi"\n',
      true,
    ]);

    const staleArray =
      '[hooks]\nsession_start = ["~/bin/user-hook", "/old/chrome-devtools-axi", "/older/chrome-devtools-axi"]\n';
    expect(
      computeJcodeConfigUpdate(staleArray, "/new/path/chrome-devtools-axi"),
    ).toEqual([
      '[hooks]\nsession_start = ["~/bin/user-hook", "/new/path/chrome-devtools-axi"]\n',
      true,
    ]);
  });

  it("preserves unrelated TOML sections, comments, array-of-tables, and multiline strings", () => {
    const input = [
      "# Top comment",
      'provider = "claude"',
      "",
      "[custom]",
      'session_start = "do-not-touch"',
      'note = """',
      "[hooks]",
      'session_start = "fake-inside-string"',
      '"""',
      "",
      "# [hooks]",
      '# session_start = "commented-out"',
      "[[profiles]]",
      'name = "default"',
      "",
    ].join("\n");

    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      `${input}\n[hooks]\nsession_start = ["chrome-devtools-axi"]\n`,
    );
    expect(computeJcodeConfigUpdate(updated, "chrome-devtools-axi")).toEqual([
      updated,
      false,
    ]);
  });

  it("inserts before a following array-of-tables or subtable header", () => {
    const input =
      '[hooks]\nturn_end = "~/bin/notify"\n[[profiles]]\nname = "default"\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[hooks]\nturn_end = "~/bin/notify"\nsession_start = ["chrome-devtools-axi"]\n[[profiles]]\nname = "default"\n',
    );
  });

  it("updates top-level dotted hooks.session_start in place without duplicating [hooks]", () => {
    const input =
      'hooks.session_start = "~/bin/user-hook"\n\n[model]\nname = "x"\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      'hooks.session_start = ["~/bin/user-hook", "chrome-devtools-axi"]\n\n[model]\nname = "x"\n',
    );
  });

  it("preserves CRLF line endings", () => {
    const input = '[model]\r\nname = "claude"\r\n';
    const [updated, changed] = computeJcodeConfigUpdate(
      input,
      "chrome-devtools-axi",
    );
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[model]\r\nname = "claude"\r\n\r\n[hooks]\r\nsession_start = ["chrome-devtools-axi"]\r\n',
    );
  });

  it("throws on unsupported non-string session_start values", () => {
    expect(() =>
      computeJcodeConfigUpdate(
        "[hooks]\nsession_start = 123\n",
        "chrome-devtools-axi",
      ),
    ).toThrow(/expected string or array of strings/i);
  });
});

describe("installJcodeSessionStartHook", () => {
  it("writes and idempotently updates $JCODE_HOME/config.toml for packaged entrypoints", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "cdt-axi-jcode-"));
    try {
      const execPath = "/opt/pkg/dist/bin/chrome-devtools-axi.js";
      const configPath = join(tempDir, "config.toml");

      writeFileSync(
        configPath,
        '[model]\nname = "claude"\n\n[hooks]\nsession_start = "~/bin/existing"\n',
        "utf-8",
      );

      const errors: string[] = [];
      installJcodeSessionStartHook({
        execPath,
        jcodeHome: tempDir,
        env: { PATH: "" },
        onError: (msg) => errors.push(msg),
      });
      expect(errors).toEqual([]);

      const afterFirst = readFileSync(configPath, "utf-8");
      expect(afterFirst).toBe(
        `[model]\nname = "claude"\n\n[hooks]\nsession_start = ["~/bin/existing", "${execPath}"]\n`,
      );

      installJcodeSessionStartHook({
        execPath,
        jcodeHome: tempDir,
        env: { PATH: "" },
        onError: (msg) => errors.push(msg),
      });
      expect(errors).toEqual([]);
      expect(readFileSync(configPath, "utf-8")).toBe(afterFirst);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("skips dev TypeScript entrypoints without writing config.toml", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "cdt-axi-jcode-dev-"));
    try {
      const configPath = join(tempDir, "config.toml");
      installJcodeSessionStartHook({
        execPath: "/repo/bin/chrome-devtools-axi.ts",
        jcodeHome: tempDir,
        env: { PATH: "" },
      });
      expect(() => readFileSync(configPath, "utf-8")).toThrow();
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });

  it("surfaces Jcode TOML parse errors through installHooksOrThrow", () => {
    const tempDir = mkdtempSync(join(tmpdir(), "cdt-axi-jcode-err-"));
    try {
      const configPath = join(tempDir, "config.toml");
      writeFileSync(configPath, "[hooks]\nsession_start = 42\n", "utf-8");

      expect(() =>
        installHooksOrThrow({
          execPath: "/opt/pkg/dist/bin/chrome-devtools-axi.js",
          jcodeHome: tempDir,
          env: { PATH: "" },
        }),
      ).toThrow(configPath);
    } finally {
      rmSync(tempDir, { recursive: true, force: true });
    }
  });
});

describe("setup CLI output and help documentation", () => {
  it("documents Jcode support in setup command help", () => {
    const help = getCommandHelp("setup");
    expect(help).toContain("Jcode");
    expect(help).toContain("$JCODE_HOME/config.toml");
    expect(help).toContain("~/.jcode/config.toml");
  });

  it("includes Jcode in setup hooks CLI output", async () => {
    let output = "";
    await main({
      argv: ["setup", "hooks"],
      stdout: {
        write: (chunk: string | Uint8Array) => {
          output +=
            typeof chunk === "string"
              ? chunk
              : Buffer.from(chunk).toString("utf-8");
          return true;
        },
      },
    });

    expect(output).toContain("status: installed");
    expect(output).toContain(
      "integrations: Claude Code, Codex, OpenCode, Jcode",
    );
    expect(output).toContain("Restart your agent session");
  });
});

describe("computeCodexConfigUpdate", () => {
  it("creates a features section when config is empty", () => {
    const [updated, changed] = computeCodexConfigUpdate("");
    expect(changed).toBe(true);
    expect(updated).toBe("[features]\nhooks = true\n");
  });

  it("adds hooks when features section exists", () => {
    const [updated, changed] = computeCodexConfigUpdate(
      "[features]\nother = true\n",
    );
    expect(changed).toBe(true);
    expect(updated).toContain("[features]");
    expect(updated).toContain("other = true");
    expect(updated).toContain("hooks = true");
  });

  it("repairs hooks when disabled", () => {
    const [updated, changed] = computeCodexConfigUpdate(
      "[features]\nhooks = false\n",
    );
    expect(changed).toBe(true);
    expect(updated).toContain("hooks = true");
    expect(updated).not.toContain("hooks = false");
  });

  it("is a no-op when hooks is already enabled", () => {
    const original = "[features]\nhooks = true\n";
    const [updated, changed] = computeCodexConfigUpdate(original);
    expect(changed).toBe(false);
    expect(updated).toBe(original);
  });

  it("preserves unrelated sections while adding the flag", () => {
    const [updated, changed] = computeCodexConfigUpdate(
      '[model]\nname = "gpt-5"\n',
    );
    expect(changed).toBe(true);
    expect(updated).toContain("[model]");
    expect(updated).toContain('name = "gpt-5"');
    expect(updated).toContain("[features]");
    expect(updated).toContain("hooks = true");
  });

  it("inserts before a following array-of-tables header", () => {
    const input = '[features]\nother = true\n[[profiles]]\nname = "default"\n';
    const [updated, changed] = computeCodexConfigUpdate(input);
    expect(changed).toBe(true);
    expect(updated).toBe(
      '[features]\nother = true\nhooks = true\n[[profiles]]\nname = "default"\n',
    );
  });
});
