import { useEffect, useRef } from "react";
import type { Terminal } from "@xterm/xterm";
import { call, onEvent } from "../../bridge";
import type { terminalOptions } from "./terminalProfiles";
import { decode, mergeTerminalInput, terminalSender } from "./processUtils";

type Output = {
  viewSubscriptionId: string;
  terminalSessionId: string;
  byteOffset: string;
  bufferStart: string;
  data: string;
  gap: boolean;
};
export function TerminalView({
  projectId,
  sessionId,
  readOnly,
  logOnly = false,
  register,
  options,
  onError,
}: {
  projectId: string;
  sessionId: string;
  readOnly: boolean;
  logOnly?: boolean;
  options: ReturnType<typeof terminalOptions>;
  register: (id: string, terminal?: Terminal) => void;
  onError: (e: unknown) => void;
}) {
  const mount = useRef<HTMLDivElement>(null);
  const terminalRef = useRef<Terminal | null>(null);
  const optionsRef = useRef(options);
  const resizeTerminal = useRef<() => void>(undefined);
  useEffect(() => {
    optionsRef.current = options;
    if (terminalRef.current) {
      terminalRef.current.options = options;
      resizeTerminal.current?.();
    }
  }, [options]);
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;
  useEffect(() => {
    if (terminalRef.current) {
      terminalRef.current.options.disableStdin = readOnly;
      terminalRef.current.options.cursorBlink = !readOnly;
      terminalRef.current.options.cursorInactiveStyle = readOnly ? "none" : "outline";
    }
  }, [readOnly]);
  useEffect(() => {
    let disposed = false;
    let terminal: Terminal | undefined;
    let detach: (() => void) | undefined;
    let resize: ResizeObserver | undefined;
    let appearance: MutationObserver | undefined;
    let viewId = "";
    const pending: Output[] = [];
    let resizeFrame = 0;
    void (async () => {
      const [{ Terminal: Xterm }, { FitAddon }] = await Promise.all([
        import("@xterm/xterm"),
        import("@xterm/addon-fit"),
        import("@xterm/xterm/css/xterm.css"),
      ]);
      if (disposed || !mount.current) return;
      const appearanceOptions = () => {
        const style = getComputedStyle(mount.current!);
        const token = (name: string, fallback: string) =>
          style.getPropertyValue(name).trim() || fallback;
        const dark = style.colorScheme === "dark";
        return {
          theme: {
            background: style.backgroundColor,
            foreground: token("--text", "#17233b"),
            cursor: token("--accent", "#4b72ad"),
            selectionBackground: token("--selection", "#d8e4f7"),
            black: "#38475c",
            red: dark ? "#f48787" : "#ba3545",
            green: dark ? "#8dc891" : "#28754e",
            yellow: dark ? "#dfc27d" : "#946715",
            blue: dark ? "#81b9fa" : "#3668a4",
            magenta: dark ? "#cfa5ef" : "#8650a4",
            cyan: dark ? "#7bcacb" : "#20797c",
            white: "#d7dee9",
          },
        };
      };
      let appearanceState = appearanceOptions();
      terminal = new Xterm({
        cursorBlink: !readOnlyRef.current,
        disableStdin: readOnlyRef.current,
        convertEol: logOnly,
        ...optionsRef.current,
        cursorInactiveStyle: readOnlyRef.current ? "none" : "outline",
        lineHeight: 1.25,
        minimumContrastRatio: 4.5,
        ...appearanceState,
      });
      terminalRef.current = terminal;
      const fit = new FitAddon();
      terminal.loadAddon(fit);
      terminal.open(mount.current);
      fit.fit();
      let lastSize = "";
      const inputError = (e: unknown) => {
        if (!disposed && !readOnlyRef.current) onError(e);
      };
      const input = terminalSender<string>(async data => {
        if (!disposed && !readOnlyRef.current)
          await call("terminal_input", { terminalSessionId: sessionId, data }, projectId);
      }, inputError, mergeTerminalInput);
      // ACKs are cumulative. Advance only when xterm has parsed this block.
      const acknowledge = terminalSender<string>(async throughOffset => {
        if (!disposed)
          await call("terminal_output_ack", { viewSubscriptionId: viewId, throughOffset }, projectId);
      }, e => { if (!disposed) onError(e); });
      const resizePty = terminalSender<{ cols: number; rows: number }>(async size => {
        if (!disposed && !readOnlyRef.current)
          await call("terminal_resize", { terminalSessionId: sessionId, ...size }, projectId);
      }, e => { lastSize = ""; inputError(e); });
      const sendResize = () => {
        if (
          !terminal ||
          disposed ||
          !mount.current?.clientWidth ||
          !mount.current.clientHeight
        )
          return;
        fit.fit();
        const size = terminal.cols + "x" + terminal.rows;
        if (readOnlyRef.current || size === lastSize) return;
        lastSize = size;
        resizePty({ cols: terminal.cols, rows: terminal.rows });
      };
      const receive = (event: Output) => {
        if (disposed || event.terminalSessionId !== sessionId) return;
        if (!viewId) {
          pending.push(event);
          return;
        }
        if (event.viewSubscriptionId !== viewId || !terminal) return;
        const bytes = decode(event.data);
        if (event.gap) {
          terminal.reset();
          terminal.writeln("\r\n[较早输出已超出缓存，历史已截断]\r\n");
        }
        terminal.write(bytes, () => {
          if (!disposed) acknowledge(String(BigInt(event.byteOffset) + BigInt(bytes.byteLength)));
        });
      };
      detach = await onEvent<Output>("horizon.terminal.v1", receive);
      if (disposed) {
        detach();
        return;
      }
      const view = await call<{ viewSubscriptionId: string }>(
        "terminal_attach_view",
        { terminalSessionId: sessionId, afterOffset: "0" },
        projectId,
      );
      viewId = view.viewSubscriptionId;
      if (disposed) {
        void call(
          "terminal_detach_view",
          { viewSubscriptionId: viewId },
          projectId,
        ).catch(() => {});
        return;
      }
      terminal.onData((data) => {
        if (disposed || readOnlyRef.current) return;
        input(data);
      });
      // Register replies to terminal queries before parsing buffered output.
      for (const event of pending) receive(event);
      pending.length = 0;
      terminal.attachCustomKeyEventHandler((event) => {
        const key = event.key.toLowerCase();
        if (event.metaKey && (key === "c" || key === "v")) return false;
        if (event.ctrlKey && !event.altKey &&
            (key === "v" || (key === "c" && terminal?.hasSelection()))) return false;
        return true;
      });
      resize = new ResizeObserver(() => {
        if (!resizeFrame) resizeFrame = requestAnimationFrame(() => {
          resizeFrame = 0;
          sendResize();
        });
      });
      resizeTerminal.current = sendResize;
      resize.observe(mount.current!);
      sendResize();
      register(sessionId, terminal);
      appearance = new MutationObserver(() => {
        if (terminal && mount.current) {
          const next = appearanceOptions();
          if (JSON.stringify(next.theme) !== JSON.stringify(appearanceState.theme))
            terminal.options.theme = next.theme;
          appearanceState = next;
        }
      });
      appearance.observe(document.documentElement, {
        attributes: true,
        attributeFilter: ["style", "class", "data-theme"],
      });
    })().catch((e) => {
      if (!disposed) onError(e);
    });
    return () => {
      disposed = true;
      cancelAnimationFrame(resizeFrame);
      resizeTerminal.current = undefined;
      resize?.disconnect();
      appearance?.disconnect();
      detach?.();
      register(sessionId);
      terminal?.dispose();
      if (terminalRef.current === terminal) terminalRef.current = null;
      if (viewId)
        void call(
          "terminal_detach_view",
          { viewSubscriptionId: viewId },
          projectId,
        ).catch(() => {});
    };
  }, [projectId, sessionId, logOnly, register, onError]);
  return (
    <div
      className="process-xterm"
      data-readonly={readOnly}
      ref={mount}
      aria-label={logOnly ? "运行日志（只读）；F6 返回编辑器" : readOnly ? "终端历史输出（只读）；F6 返回编辑器" : "交互式终端；F6 返回编辑器"}
    />
  );
}
