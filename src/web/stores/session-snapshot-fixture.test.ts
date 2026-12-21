import { describe, expect, it } from "vitest";
import { deskSessionSnapshotSchema } from "../../shared/http.js";
import { makeSessionSnapshot } from "./session-snapshot-fixture.js";

describe("session snapshot fixture", () => {
  it("keeps long generated message timestamps valid", () => {
    const snapshot = makeSessionSnapshot({ msgCount: 120 });
    expect(deskSessionSnapshotSchema.parse(snapshot).messages).toHaveLength(120);
    expect(snapshot.messages[60]?.createdAt).toBe("2026-12-15T00:01:00.000Z");
  });
});
