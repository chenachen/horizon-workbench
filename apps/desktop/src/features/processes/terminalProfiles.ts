import { useEffect, useState } from "react";
import { call, errorMessage } from "../../bridge";
import type { SettingsSnapshot } from "../settings/AppearanceProvider";

export type ProfileInfo = { id: string; name: string; cwd: string; available: boolean };
export type CustomProfile = {
  id: string; name: string; executable: string; args: string[]; env: Record<string, string>; cwd: string;
};

export function useTerminalProfiles(projectId?: string, revision?: number) {
  const [profiles, setProfiles] = useState<ProfileInfo[]>([]);
  const [error, setError] = useState("");
  useEffect(() => {
    let disposed = false;
    void call<{ profiles: ProfileInfo[] }>("terminal_profiles", {}, projectId).then(data => {
      if (disposed) return;
      setProfiles(data.profiles ?? []);
      setError("");
    }).catch(e => { if (!disposed) setError(errorMessage(e)); });
    return () => { disposed = true; };
  }, [projectId, revision]);
  return { profiles, error };
}

export function defaultProfile(profiles: ProfileInfo[], settings?: SettingsSnapshot | null) {
  const preferred = settings?.effective["terminal.defaultProfile"];
  return preferred ? profiles.find(p => p.id === preferred) : profiles.find(p => p.available);
}

export function terminalOptions(values: Record<string, unknown> = {}) {
  const family = String(values["terminal.fontFamily"] || values["editor.fontFamily"] || "");
  const font = family && family !== "system" ? '"' + family.replace(/["\\;{}\r\n]/g, "") + '", ' : "";
  const cursor = values["terminal.cursorStyle"];
  return {
    fontFamily: font + '"Cascadia Mono", Consolas, "SFMono-Regular", Menlo, "Microsoft YaHei UI", monospace',
    fontSize: Number(values["terminal.fontSize"] || values["editor.fontSize"] || 14),
    cursorStyle: (cursor === "bar" || cursor === "underline" ? cursor : "block") as "block" | "bar" | "underline",
    scrollback: Number(values["terminal.scrollback"] ?? 10000),
  };
}
