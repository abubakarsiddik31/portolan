import { describe, expect, it } from "vitest";

import {
  isDestructiveLabel,
  nameFitsTemplate,
  stableLabel,
  templateName,
} from "./name-template.js";

describe("stableLabel", () => {
  it("drops counts and emails so the name survives the data changing", () => {
    expect(stableLabel("All 122")).toBe("All");
    expect(stableLabel("All 123")).toBe("All");
    expect(stableLabel("Analyses 94")).toBe("Analyses");
    expect(stableLabel("Inbox (12)")).toBe("Inbox");
    expect(stableLabel("Delete a@x.com")).toBe("Delete");
    expect(stableLabel("Remove b@y.org from organization")).toBe("Remove from organization");
  });

  it("keeps a leading number and plain labels", () => {
    expect(stableLabel("30 days")).toBe("30 days");
    expect(stableLabel("Save")).toBe("Save");
    expect(stableLabel("7")).toBe("7");
  });

  it("is empty when the label is only data", () => {
    expect(stableLabel("a@x.com")).toBe("");
  });
});

describe("isDestructiveLabel", () => {
  it("matches the destructive verbs as words", () => {
    for (const label of [
      "Delete",
      "DISCARD",
      "Clear history",
      "Reset workspace",
      "Purge cache",
      "Erase all",
      "Wipe data",
      "Remove member",
    ]) {
      expect(isDestructiveLabel(label)).toBe(true);
    }
  });

  it("leaves a clear or reset of the view alone", () => {
    expect(isDestructiveLabel("Clear filters")).toBe(false);
    expect(isDestructiveLabel("Clear all filters")).toBe(false);
    expect(isDestructiveLabel("Reset zoom")).toBe(false);
    expect(isDestructiveLabel("Clear")).toBe(true);
    expect(isDestructiveLabel("Clear inbox")).toBe(true);
  });

  it("does not match words that only contain a verb", () => {
    expect(isDestructiveLabel("Clearance sale")).toBe(false);
    expect(isDestructiveLabel("Deleted items")).toBe(false);
    expect(isDestructiveLabel("Save")).toBe(false);
  });
});

describe("templateName", () => {
  it("still fits the concrete names it came from", () => {
    expect(nameFitsTemplate(templateName("All 122"), "All 123")).toBe(true);
  });
});
