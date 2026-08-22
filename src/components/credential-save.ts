import type { ConfigStatus } from "@/state/store";

export type CredentialSection = "composio" | "box" | "opencodeGo" | "paperclip";
export type CredentialName = "composioApiKey" | "boxToken" | "opencodeGoApiKey" | "paperclipTaskBridgeKey";
export type CredentialBody =
  | { composio: { apiKey: string } }
  | { box: { token: string } }
  | { opencodeGo: { apiKey: string } }
  | { paperclip: { taskBridgeKey: string } };

const names = {
  composio: "composioApiKey",
  box: "boxToken",
  opencodeGo: "opencodeGoApiKey",
  paperclip: "paperclipTaskBridgeKey",
} as const satisfies Record<CredentialSection, CredentialName>;

const bodies = {
  composio: (value) => ({ composio: { apiKey: value } }),
  box: (value) => ({ box: { token: value } }),
  opencodeGo: (value) => ({ opencodeGo: { apiKey: value } }),
  paperclip: (value) => ({ paperclip: { taskBridgeKey: value } }),
} satisfies Record<CredentialSection, (value: string) => CredentialBody>;

export function saveCredential(
  section: CredentialSection,
  value: string,
  setCredential: ((name: CredentialName, value: string) => Promise<ConfigStatus>) | undefined,
  putConfig: (body: CredentialBody) => Promise<ConfigStatus>,
): Promise<ConfigStatus> {
  if (setCredential) return setCredential(names[section], value);
  if (section === "paperclip") {
    return Promise.reject(new Error("Paperclip credentials require the installed OpenMaus app's protected store"));
  }
  return putConfig(bodies[section](value));
}
