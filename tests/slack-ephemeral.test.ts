import { describe, expect, it, vi } from "vitest";
import { updateEphemeralActionMessage } from "../src/slack-ephemeral.js";

const responseUrl = "https://hooks.slack.com/actions/T1/B1/abc";

describe("Slack ephemeral action updates", () => {
  it("replaces the live message when the callback includes its original blocks", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const original = [{ type: "actions", elements: [{ action_id: "fintech_forward_pr_review:repo:42" }] }];
    const changed = [{ type: "actions", elements: [{ action_id: "fintech_forward_pr_done:repo:42" }] }];
    const transform = vi.fn().mockReturnValue(changed);
    await updateEphemeralActionMessage({ fetchImpl, responseUrl, messageBlocks: original, transform, fallbackText: "Forwarded" });
    expect(transform).toHaveBeenCalledWith(original);
    const [url, request] = fetchImpl.mock.calls[0]!;
    expect(url).toBe(responseUrl);
    expect(request?.redirect).toBe("error");
    expect(JSON.parse(String(request?.body))).toEqual({
      response_type: "ephemeral", replace_original: true, text: "Forwarded", blocks: changed,
    });
  });

  it("posts a private fallback when the message has no blocks and rejects non-Slack URLs", async () => {
    const fetchImpl = vi.fn<typeof fetch>().mockResolvedValue(new Response());
    const options = { fetchImpl, messageBlocks: [], transform: () => undefined, fallbackText: "Completed" };
    await updateEphemeralActionMessage({ ...options, responseUrl: "https://example.com/actions/T1/B1/abc" });
    expect(fetchImpl).not.toHaveBeenCalled();
    await updateEphemeralActionMessage({ ...options, responseUrl });
    const [, request] = fetchImpl.mock.calls[0]!;
    expect(JSON.parse(String(request?.body))).toEqual({
      response_type: "ephemeral", replace_original: false, text: "Completed",
    });
  });
});
