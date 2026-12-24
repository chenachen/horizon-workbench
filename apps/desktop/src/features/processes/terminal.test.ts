import { describe, expect, it } from "vitest";
import { Terminal } from "@xterm/xterm";
import { defaultShortcuts, shortcutFromEvent } from "../settings/shortcuts";
import { findMatches } from "./TerminalFind";
import { groupSessions, sessionTitle, type Session } from "./terminalSessions";
import { defaultProfile, terminalOptions } from "./terminalProfiles";
import { parseProfile } from "../settings/TerminalSettings";
import { decode, mergeTerminalInput, terminalSender } from "./processUtils";

describe("terminal IPC", () => {
  function delayed(merge?: (a: string, b: string) => string | undefined) {
    const sent: string[] = [];
    const errors: unknown[] = [];
    let release!: () => void;
    const slow = new Promise<void>(resolve => { release = resolve; });
    const send = terminalSender<string>(value => {
      sent.push(value);
      return sent.length === 1 ? slow : Promise.resolve();
    }, e => errors.push(e), merge);
    return { send, sent, errors, release };
  }

  it("sends the first key immediately and keeps backlogged UTF-8 input ordered", async () => {
    const { send, sent, errors, release } = delayed(mergeTerminalInput);
    send("a");
    const text = "中文😀\x03\r".repeat(100);
    for (const char of text) send(char);
    expect(sent).toEqual(["a"]);
    release();
    await Promise.resolve();
    expect(sent).toEqual(["a", text]);
    expect(errors).toEqual([]);
    expect(mergeTerminalInput("文".repeat(21845), "\r")).toBeUndefined();
  });

  it("retains the final cumulative acknowledgment or size while IPC is busy", async () => {
    const { send, sent, release } = delayed();
    for (let i = 1; i <= 100; i++) send(String(i));
    expect(sent).toEqual(["1"]);
    release();
    await Promise.resolve();
    expect(sent).toEqual(["1", "100"]);
  });

  it("decodes binary terminal output byte for byte", () => {
    const raw = Uint8Array.from({length: 256}, (_, i) => i);
    expect(decode(btoa(String.fromCharCode(...raw)))).toEqual(raw);
  });
});

function session(id: string, state = "running"): Session {
  return {
    terminalSessionId: id, title: "powershell.exe", pid: 1, cwd: ".",
    state, owner: { projectId: "p" },
  };
}

describe("terminal tabs", () => {
  it("keeps a split together when another session was created between its panes", () => {
    const a = session("a"), b = session("b"), c = session("c");
    expect(groupSessions([a, b, c], { c: { group: "a" } })).toEqual([[a, c], [b]]);
  });

  it("keeps an unconfirmed stop visible and preserves the remaining panes after exit", () => {
    const a = session("a", "stopping"), b = session("b"), c = session("c");
    const tabs = { a: { closed: true }, b: { group: "a" }, c: { group: "a" } };
    expect(groupSessions([a, b, c], tabs)).toEqual([[a, b, c]]);
    expect(groupSessions([session("a", "exited"), b, c], tabs)).toEqual([[b, c]]);
  });

  it("keeps a launch step's own title", () => {
    const step = session("a");
    expect(sessionTitle(step)).toBe("PowerShell");
    step.owner.launchRunId = "run";
    expect(sessionTitle(step)).toBe("powershell.exe");
  });

  it("recognizes the shifted backquote produced on Windows", () => {
    const event = { metaKey: false, ctrlKey: true, altKey: false, shiftKey: true, key: "~" };
    expect(shortcutFromEvent(event)).toBe(defaultShortcuts["terminal.new"]);
  });
});

describe("terminal find", () => {
  it("maps wide characters to columns across a soft wrap and stops at real newlines", async () => {
    const terminal = new Terminal({ cols: 6, rows: 4 });
    try {
      await new Promise<void>(resolve => terminal.write("a中文bcd\r\nEF", resolve));
      expect(findMatches(terminal, "中文")).toEqual([{ start: 1, length: 4 }]);
      expect(findMatches(terminal, "文BC")).toEqual([{ start: 3, length: 4 }]);
      expect(findMatches(terminal, "de")).toEqual([]);
      expect(findMatches(terminal, "ef")).toEqual([{ start: 12, length: 2 }]);
    } finally {
      terminal.dispose();
    }
  });
});

describe("terminal profiles", () => {
  const draft = {
    id: "custom:example", name: "Dev", executable: "/opt/local tools/shell", cwd: "",
    args: "--login\r\none argument with spaces", env: "MODE=one=two\nEMPTY=",
  };

  it("preserves individual arguments, non-standard paths and equals signs in values", () => {
    expect(parseProfile(draft)).toEqual({
      ...draft, cwd: ".", args: ["--login", "one argument with spaces"],
      env: { MODE: "one=two", EMPTY: "" },
    });
    expect(() => parseProfile({ ...draft, env: "A=a\nA=b" })).toThrow("重复");
    expect(() => parseProfile({ ...draft, env: "INVALID" })).toThrow("等号");
  });

  it("uses the host's order when automatic and keeps a missing explicit default visible as unavailable", () => {
    const profiles = ["fish", "bash"].map(id => ({ id, name: id, available: true, cwd: "." }));
    const settings = { global: {}, overrides: {}, effective: { "terminal.defaultProfile": "bash" }, sources: {}, revision: 1 };
    expect(defaultProfile(profiles)?.id).toBe("fish");
    expect(defaultProfile(profiles, settings)?.id).toBe("bash");
    expect(defaultProfile(profiles.slice(0, 1), settings)).toBeUndefined();
  });

  it("can inherit sizing or set a custom font and disable scrollback", () => {
    expect(terminalOptions({ "editor.fontSize": 17, "terminal.fontSize": 0 }).fontSize).toBe(17);
    const options = terminalOptions({ "terminal.fontFamily": "Mono Space", "terminal.fontSize": 15,
      "terminal.scrollback": 0, "terminal.cursorStyle": "underline" });
    expect(options.fontFamily).toContain('"Mono Space"');
    expect(options).toMatchObject({ fontSize: 15, scrollback: 0, cursorStyle: "underline" });
  });
});
