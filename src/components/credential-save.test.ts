import { describe, expect, it, vi } from "vitest";

import { saveCredential } from "./credential-save";

describe("saveCredential", () => {
  it("never sends a Paperclip task-bridge key to the plaintext config fallback", async () => {
    const putConfig = vi.fn();

    await expect(saveCredential("paperclip", "secret", undefined, putConfig)).rejects.toThrow(
      "installed OpenMaus app",
    );

    expect(putConfig).not.toHaveBeenCalled();
  });
});
