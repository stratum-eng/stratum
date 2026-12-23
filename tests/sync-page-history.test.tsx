/** @jsxImportSource hono/jsx */
import { renderToString } from "hono/jsx/dom/server";
import { describe, expect, it } from "vitest";
import { SYNC_SCHEDULE_TEXT, SyncPage, syncTriggerLabel } from "../src/ui/pages/sync";

// SI-380: the sync page says when syncs really run, and its history says how
// each sync started, so a catch-up after a lost push webhook is visible.

const project = { name: "demo-app", namespace: "@alice", slug: "demo-app" };
const syncStatus = {
  namespace: "@alice",
  slug: "demo-app",
  sourceUrl: "https://github.com/acme/demo-app",
  sourceBranch: "main",
  lastSyncStatus: "success" as const,
  hasUpdates: false,
  autoSyncEnabled: true,
  lastCheckedAt: "2026-12-22T10:30:00.000Z",
};

function render(
  history: Parameters<typeof SyncPage>[0]["syncHistory"],
  canChangeSettings = true,
): string {
  return renderToString(
    <SyncPage
      project={project}
      syncStatus={syncStatus}
      syncHistory={history}
      canChangeSettings={canChangeSettings}
      nonce="n"
    />,
  );
}

describe("syncTriggerLabel", () => {
  it("names each trigger, with its reason when it has one", () => {
    expect(syncTriggerLabel("auto", "missed webhook")).toBe("Auto (missed webhook)");
    expect(syncTriggerLabel("auto", undefined)).toBe("Auto");
    expect(syncTriggerLabel("webhook", undefined)).toBe("Webhook");
    expect(syncTriggerLabel("manual", undefined)).toBe("Manual");
  });

  it("is empty for a row with no trigger", () => {
    expect(syncTriggerLabel(undefined, undefined)).toBe("");
  });

  it("shows an unknown trigger as stored rather than dropping it", () => {
    expect(syncTriggerLabel("other" as "auto", undefined)).toBe("other");
  });
});

describe("the sync page (SI-380)", () => {
  it("shows a missed-push catch-up as Auto (missed webhook)", () => {
    const html = render([
      {
        id: 1,
        startedAt: "2026-12-22T10:30:00.000Z",
        completedAt: "2026-12-22T10:30:09.000Z",
        status: "success",
        commitsSynced: 0,
        trigger: "auto",
        reason: "missed webhook",
      },
      {
        id: 2,
        startedAt: "2026-12-21T09:00:00.000Z",
        status: "skipped",
        commitsSynced: 0,
        trigger: "webhook",
      },
    ]);
    expect(html).toContain('<th scope="col">Trigger</th>');
    expect(html).toContain("Auto (missed webhook)");
    expect(html).toContain(">Webhook<");
    expect(html).toMatch(/badge-skipped">\s*Skipped\s*</);
  });

  it("says when syncs run", () => {
    expect(render([])).toContain(SYNC_SCHEDULE_TEXT);
  });

  it("no longer sends a frequency when settings are saved", () => {
    const html = render([]);
    const script = html.slice(html.indexOf("handleSettingsSubmit"));
    expect(script).not.toContain("syncFrequency");
    expect(html).not.toContain("toggleSyncFrequency");
  });
});

describe("the sync page's auto-sync form (SI-427)", () => {
  it("is shown to someone who may change the setting", () => {
    const html = render([], true);
    expect(html).toContain('id="sync-settings-form"');
    expect(html).toContain('action="/api/projects/@alice/demo-app/sync/settings"');
  });

  it("is left out for a writer who isn't a project admin, who still sees the setting", () => {
    const html = render([], false);
    expect(html).not.toContain('id="sync-settings-form"');
    expect(html).not.toContain("Save settings");
    expect(html).toContain("Only project admins can change it.");
    expect(html).toContain(SYNC_SCHEDULE_TEXT);
  });
});
