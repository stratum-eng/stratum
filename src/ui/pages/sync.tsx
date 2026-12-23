import type { FC } from "hono/jsx";
import { ProjectHeader } from "../components/project-header";
import { Timestamp } from "../components/timestamp";
import { Layout } from "../layout";

/**
 * Return the input string if it is a valid `http:` or `https:` URL, otherwise `null`.
 *
 * @param url - The URL string to validate; may be `undefined`
 * @returns `url` when its scheme is exactly `http:` or `https:`, `null` otherwise
 */
function validateSafeUrl(url: string | undefined): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url);
    if (parsed.protocol === "http:" || parsed.protocol === "https:") {
      return url;
    }
    return null;
  } catch {
    return null;
  }
}

/** What a past sync run is called on the page; the stored status is an enum. */
const RUN_STATUS_LABELS: Record<"success" | "failed" | "cancelled" | "skipped", string> = {
  success: "Succeeded",
  failed: "Failed",
  cancelled: "Cancelled",
  skipped: "Skipped",
};

/**
 * When syncs run, as the scheduler actually runs them (SI-380). Replaces a
 * frequency selector whose value nothing read.
 */
export const SYNC_SCHEDULE_TEXT =
  "Pushes sync as they happen. Stratum also checks hourly for a missed push, and runs a full sync daily at 06:00 UTC.";

const TRIGGER_LABELS: Record<"manual" | "webhook" | "auto", string> = {
  manual: "Manual",
  webhook: "Webhook",
  auto: "Auto",
};

/**
 * How a past sync was started, with its reason when it has one: "Webhook",
 * "Auto", "Auto (missed webhook)".
 *
 * @param trigger - The stored trigger, if the row has one
 * @param reason - The stored reason, if any
 * @returns The label, or an empty string for a row with no trigger
 */
export function syncTriggerLabel(
  trigger: "manual" | "webhook" | "auto" | undefined,
  reason: string | undefined,
): string {
  if (!trigger) return "";
  const base = TRIGGER_LABELS[trigger] ?? trigger;
  return reason ? `${base} (${reason})` : base;
}

interface SyncStatus {
  namespace: string;
  slug: string;
  sourceUrl: string;
  sourceBranch: string;
  lastSyncedAt?: string;
  lastSyncedCommit?: string;
  lastSyncStatus: "success" | "failed" | "in_progress" | "idle";
  lastSyncError?: string;
  hasUpdates: boolean;
  commitsBehind?: number;
  latestCommit?: string;
  autoSyncEnabled: boolean;
  /** Still stored by the API for compatibility; nothing reads it (SI-380). */
  syncFrequency?: number;
  lastCheckedAt: string;
}

interface SyncPageProps {
  project: {
    namespace: string;
    slug: string;
    name: string;
    visibility?: string;
  };
  syncStatus: SyncStatus;
  syncHistory: Array<{
    /** The sync history row's id, an integer as the API returns it. */
    id: number;
    startedAt: string;
    completedAt?: string;
    status: "success" | "failed" | "cancelled" | "skipped";
    commitsSynced: number;
    error?: string;
    /** How the sync was started (SI-380). */
    trigger?: "manual" | "webhook" | "auto";
    /** Why an automatic sync ran, e.g. "missed webhook" (SI-380). */
    reason?: string;
  }>;
  user?: { id: string; email: string; username: string } | null;
  /**
   * May change the auto-sync setting: the project's admins, as its route
   * allows (SI-427). Anyone else sees the setting and the schedule without
   * the form. Absent: no form.
   */
  canChangeSettings?: boolean;
  /** Per-request CSP nonce — required so the page script passes `script-src`. */
  nonce: string;
}

export const SyncPage: FC<SyncPageProps> = ({
  project,
  syncStatus,
  syncHistory,
  user,
  canChangeSettings = false,
  nonce,
}) => {
  const isSyncing = syncStatus.lastSyncStatus === "in_progress";
  const hasError = syncStatus.lastSyncStatus === "failed";
  const hasUpdates =
    syncStatus.hasUpdates && syncStatus.commitsBehind && syncStatus.commitsBehind > 0;
  const hasSource = syncStatus.sourceUrl !== "";

  return (
    <Layout title={`Sync · ${project.name}`} user={user}>
      <div class="container">
        <ProjectHeader hasPageTitle project={project} active="settings" canWrite={true} />
        <div class="page-header">
          <h1>Sync</h1>
        </div>

        {!hasSource && (
          <div class="card">
            <h3>Not connected</h3>
            <p class="help-text">
              This project was not imported from an external repository, so there is nothing to
              sync.
            </p>
          </div>
        )}

        {/* Status Card */}
        {hasSource && (
          <div class={`card sync-status-card status-${syncStatus.lastSyncStatus}`}>
            <div class="status-header">
              <div class="status-indicator">
                {isSyncing && <span class="spinner" />}
                {syncStatus.lastSyncStatus === "success" && <span class="icon-success">✓</span>}
                {hasError && <span class="icon-error">✗</span>}
                {syncStatus.lastSyncStatus === "idle" && <span class="icon-idle">○</span>}
              </div>
              <div class="status-info">
                <h2>
                  {isSyncing && "Syncing…"}
                  {syncStatus.lastSyncStatus === "success" && "Up to date"}
                  {hasError && "Sync failed"}
                  {syncStatus.lastSyncStatus === "idle" &&
                    (syncStatus.lastSyncedAt ? "Not synced" : "Not synced yet")}
                </h2>
                {/* An idle project that never synced has said so in its heading. */}
                {syncStatus.lastSyncedAt ? (
                  <p class="status-meta">
                    Last synced <Timestamp iso={syncStatus.lastSyncedAt} />
                  </p>
                ) : (
                  syncStatus.lastSyncStatus !== "idle" && <p class="status-meta">Not synced yet</p>
                )}
              </div>
              <div class="status-actions">
                {!isSyncing && (
                  <form
                    id="sync-form"
                    method="post"
                    action={`/api/projects/${project.namespace}/${project.slug}/sync`}
                  >
                    <button
                      type="submit"
                      id="sync-button"
                      class={`btn ${hasUpdates ? "btn-primary" : "btn-secondary"}`}
                      data-original-class={hasUpdates ? "btn-primary" : "btn-secondary"}
                      disabled={isSyncing}
                    >
                      {hasUpdates
                        ? `Sync now (${syncStatus.commitsBehind} commit${syncStatus.commitsBehind === 1 ? "" : "s"} behind)`
                        : "Check for updates"}
                    </button>
                  </form>
                )}
              </div>
            </div>

            {hasError && syncStatus.lastSyncError && (
              <div class="error-message">
                <strong>Error:</strong> {syncStatus.lastSyncError}
              </div>
            )}
          </div>
        )}

        {/* Source */}
        {hasSource && (
          <div class="card source-info-card">
            <h3>Source repository</h3>
            <div class="info-grid">
              <div class="info-item">
                <label>URL</label>
                {(() => {
                  const safeUrl = validateSafeUrl(syncStatus.sourceUrl);
                  if (safeUrl) {
                    return (
                      <a href={safeUrl} target="_blank" rel="noreferrer">
                        {syncStatus.sourceUrl}
                      </a>
                    );
                  }
                  return <span class="text-muted">{syncStatus.sourceUrl || "Not available"}</span>;
                })()}
              </div>
              <div class="info-item">
                <label>Branch</label>
                <code>{syncStatus.sourceBranch}</code>
              </div>
              <div class="info-item">
                <label>Latest commit</label>
                {syncStatus.latestCommit ? (
                  <code>{syncStatus.latestCommit.slice(0, 7)}</code>
                ) : (
                  <span class="text-muted">Not synced yet</span>
                )}
              </div>
              <div class="info-item">
                <label>Last checked</label>
                {syncStatus.lastCheckedAt ? (
                  <span>
                    <Timestamp iso={syncStatus.lastCheckedAt} />
                  </span>
                ) : (
                  <span class="text-muted">Not checked yet</span>
                )}
              </div>
            </div>
          </div>
        )}

        {/* Auto-sync: the setting for anyone who can't change it */}
        {hasSource && !canChangeSettings && (
          <div class="card auto-sync-card">
            <h3>Auto-sync settings</h3>
            <p class="help-text">
              Automatic sync is {syncStatus.autoSyncEnabled ? "on" : "off"}. Only project admins can
              change it.
            </p>
            <p class="help-text" id="sync-schedule">
              {SYNC_SCHEDULE_TEXT}
            </p>
          </div>
        )}

        {/* Auto-sync settings, for the project's admins */}
        {hasSource && canChangeSettings && (
          <div class="card auto-sync-card">
            <h3>Auto-sync settings</h3>
            <form
              id="sync-settings-form"
              method="post"
              action={`/api/projects/${project.namespace}/${project.slug}/sync/settings`}
              class="auto-sync-form"
            >
              <div class="form-group">
                <label class="checkbox-label">
                  <input
                    type="checkbox"
                    id="autoSyncEnabled"
                    name="autoSyncEnabled"
                    checked={syncStatus.autoSyncEnabled}
                  />
                  Enable automatic sync
                </label>
                <p class="help-text">
                  When enabled, the daily sync pulls in new commits even if this project gets no
                  push webhooks.
                </p>
              </div>

              <p class="help-text" id="sync-schedule">
                {SYNC_SCHEDULE_TEXT}
              </p>

              <button type="submit" class="btn btn-secondary" data-original-class="btn-secondary">
                Save settings
              </button>
            </form>
          </div>
        )}

        {/* Sync history */}
        <div class="card sync-history-card">
          <h3>Sync history</h3>
          {syncHistory.length === 0 ? (
            <p class="empty-state">No sync history yet.</p>
          ) : (
            <div class="table-scroll">
              <table class="table table-stack sync-history-table">
                <thead>
                  <tr>
                    <th scope="col">Started</th>
                    <th scope="col">Trigger</th>
                    <th scope="col">Status</th>
                    <th scope="col">Commits</th>
                    <th scope="col">Duration</th>
                    <th scope="col">Actions</th>
                  </tr>
                </thead>
                <tbody>
                  {syncHistory.map((sync) => (
                    <tr key={sync.id} class={`sync-row status-${sync.status}`}>
                      <td class="cell-primary">
                        <Timestamp iso={sync.startedAt} />
                      </td>
                      <td data-label="Trigger">{syncTriggerLabel(sync.trigger, sync.reason)}</td>
                      <td>
                        <span class={`badge badge-${sync.status}`}>
                          {RUN_STATUS_LABELS[sync.status] ?? sync.status}
                        </span>
                      </td>
                      <td class="cell-num" data-label="Commits">
                        {sync.commitsSynced}
                      </td>
                      <td class="cell-num" data-label="Took">
                        {sync.completedAt
                          ? `${Math.round((new Date(sync.completedAt).getTime() - new Date(sync.startedAt).getTime()) / 1000)}s`
                          : "-"}
                      </td>
                      <td class="cell-actions">
                        {sync.error && (
                          <span class="error-hint" title={sync.error}>
                            Error details
                          </span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>

        {/* Client-side JavaScript for form handling (nonce'd — CSP script-src) */}
        <script
          nonce={nonce}
          dangerouslySetInnerHTML={{
            __html: `
              async function handleSyncSubmit(form) {
                const button = form.querySelector('button[type="submit"]');
                const originalText = button.textContent;
                const originalClass = button.getAttribute('data-original-class') || 'btn-secondary';
                button.disabled = true;
                button.textContent = 'Syncing…';
                
                try {
                  const response = await fetch(form.action, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                  });
                  
                  if (response.ok) {
                    const data = await response.json();

                    // Show success message
                    if (data.synced) {
                      button.textContent = '✓ ' + data.message;
                      button.classList.remove('btn-primary', 'btn-secondary');
                      button.classList.add('btn-success');

                      // Reload page after 2 seconds to show updated status
                      setTimeout(() => window.location.reload(), 2000);
                      // Fallback: re-enable button if reload is blocked
                      setTimeout(() => {
                        button.disabled = false;
                      }, 2500);
                    } else {
                      button.textContent = data.message || 'Up to date';

                      // Reload page after 2 seconds to show updated status
                      setTimeout(() => window.location.reload(), 2000);
                      // Fallback: re-enable button if reload is blocked
                      setTimeout(() => {
                        button.disabled = false;
                      }, 2500);
                    }
                  } else {
                    const error = await response.json();
                    button.textContent = 'Error: ' + (error.message || 'Sync failed');
                    button.classList.remove('btn-primary', 'btn-secondary');
                    button.classList.add('btn-danger');
                    
                    // Re-enable button after 3 seconds
                    setTimeout(() => {
                      button.disabled = false;
                      button.textContent = originalText;
                      button.classList.remove('btn-danger');
                      // Restore original button class from data attribute
                      button.classList.add(originalClass);
                    }, 3000);
                  }
                } catch (err) {
                  button.textContent = 'Network error';
                  button.classList.remove('btn-primary', 'btn-secondary');
                  button.classList.add('btn-danger');
                  
                  // Re-enable button after 3 seconds
                  setTimeout(() => {
                    button.disabled = false;
                    button.textContent = originalText;
                    button.classList.remove('btn-danger');
                    // Restore original button class from data attribute
                    button.classList.add(originalClass);
                  }, 3000);
                }
              }
              
              async function handleSettingsSubmit(form) {
                const button = form.querySelector('button[type="submit"]');
                const originalText = button.textContent;
                const originalClass = button.getAttribute('data-original-class') || 'btn-secondary';
                const formData = new FormData(form);
                const autoSyncEnabled = formData.get('autoSyncEnabled') === 'on';
                const data = {
                  autoSyncEnabled,
                };
                
                button.disabled = true;
                button.textContent = 'Saving…';
                
                try {
                  const response = await fetch(form.action, {
                    method: 'POST',
                    headers: {
                      'Content-Type': 'application/json',
                    },
                    body: JSON.stringify(data),
                  });
                  
                  if (response.status === 501) {
                    button.textContent = 'Not available yet';
                    button.classList.remove(originalClass);
                    button.classList.add('btn-info');
                    
                    setTimeout(() => {
                      button.disabled = false;
                      button.textContent = originalText;
                      button.classList.remove('btn-info');
                      button.classList.add(originalClass);
                    }, 3000);
                  } else if (response.ok) {
                    button.textContent = 'Settings saved';
                    button.classList.remove(originalClass);
                    button.classList.add('btn-success');
                    
                    setTimeout(() => {
                      button.disabled = false;
                      button.textContent = originalText;
                      button.classList.remove('btn-success');
                      button.classList.add(originalClass);
                    }, 3000);
                  } else {
                    const error = await response.json();
                    button.textContent = 'Error: ' + (error.message || 'Save failed');
                    button.classList.remove(originalClass);
                    button.classList.add('btn-danger');
                    
                    setTimeout(() => {
                      button.disabled = false;
                      button.textContent = originalText;
                      button.classList.remove('btn-danger');
                      button.classList.add(originalClass);
                    }, 3000);
                  }
                } catch (err) {
                  button.textContent = 'Network error';
                  button.classList.remove(originalClass);
                  button.classList.add('btn-danger');
                  
                  setTimeout(() => {
                    button.disabled = false;
                    button.textContent = originalText;
                    button.classList.remove('btn-danger');
                    button.classList.add(originalClass);
                  }, 3000);
                }
              }
              
              // Event wiring (replaces the former inline onsubmit/onchange
              // attributes, which a nonce-based script-src would block).
              (function () {
                var syncForm = document.getElementById('sync-form');
                if (syncForm) {
                  syncForm.addEventListener('submit', function (event) {
                    event.preventDefault();
                    handleSyncSubmit(syncForm);
                  });
                }
                var settingsForm = document.getElementById('sync-settings-form');
                if (settingsForm) {
                  settingsForm.addEventListener('submit', function (event) {
                    event.preventDefault();
                    handleSettingsSubmit(settingsForm);
                  });
                }
              })();
            `,
          }}
        />
      </div>
    </Layout>
  );
};
