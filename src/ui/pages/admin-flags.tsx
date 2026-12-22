import type { FC } from "hono/jsx";
import type { FlagProviderKind, FlagSource, FlagValue } from "../../flags";
import type { FlagRow, FlagWriteMode } from "../../routes/flags";
import { Layout } from "../layout";

export type AdminFlagsNotice =
  | { kind: "changed"; flag: string; scope: string }
  | { kind: "error"; message: string }
  /** The change was saved but needs a look; the message is one of the server's own. */
  | { kind: "warning"; flag: string; scope: string; message: string };

interface AdminFlagsPageProps {
  user: { id: string; email: string; username: string; displayName?: string | undefined };
  provider: FlagProviderKind;
  mode: FlagWriteMode;
  flags: FlagRow[];
  notice?: AdminFlagsNotice;
}

const SOURCE_LABEL: Record<FlagSource, string> = {
  flagship: "Flagship",
  kv: "KV",
  var: "Env var",
};

function show(value: FlagValue): string {
  if (typeof value === "boolean") return value ? "on" : "off";
  return value === "" ? "(empty)" : value;
}

const OverrideList: FC<{ row: FlagRow }> = ({ row }) =>
  row.overrides.length === 0 ? (
    <span class="text-muted">None</span>
  ) : (
    // biome-ignore lint/complexity/noUselessFragments: an FC returns one node, not the array map() gives
    <>
      {row.overrides.map((override) => (
        <div key={`${override.scope}:${override.target}`}>
          {override.scope === "org" ? "Org" : "Project"} {override.target}: {show(override.value)}
        </div>
      ))}
    </>
  );

const FlagTable: FC<{ flags: FlagRow[] }> = ({ flags }) => (
  <div class="table-scroll">
    <table class="table table-stack">
      <thead>
        <tr>
          <th scope="col">Flag</th>
          <th scope="col">Value</th>
          <th scope="col">Source</th>
          <th scope="col">Env var</th>
          <th scope="col">Overrides</th>
        </tr>
      </thead>
      <tbody>
        {flags.map((row) => (
          <tr key={row.name}>
            <td class="cell-primary">
              <code>{row.name}</code>
              <div class="text-muted">{row.description}</div>
            </td>
            <td data-label="Value">{show(row.value)}</td>
            <td data-label="Source">{SOURCE_LABEL[row.source]}</td>
            <td data-label="Env var">
              <code>{row.envVar}</code> = {show(row.varValue)}
            </td>
            <td data-label="Overrides">
              {row.kvUnreadable ? "Could not be read" : <OverrideList row={row} />}
            </td>
          </tr>
        ))}
      </tbody>
    </table>
  </div>
);

/** The value control: a choice for on/off and fixed-value flags, a text box otherwise. */
const ValueField: FC<{ row: FlagRow; canUnset: boolean }> = ({ row, canUnset }) => {
  const id = `flag-${row.name}-value`;
  if (row.type === "boolean" || row.values !== undefined) {
    const options =
      row.type === "boolean" ? ["on", "off"] : [...(row.values ?? ([] as readonly string[]))];
    return (
      <label for={id}>
        Value
        <select id={id} name="value">
          {options.map((option) => (
            <option key={option} value={option} selected={show(row.value) === option}>
              {option}
            </option>
          ))}
          {canUnset && <option value="">Unset (fall back)</option>}
        </select>
      </label>
    );
  }
  return (
    <>
      <label for={id}>
        Value
        <input
          id={id}
          type="text"
          name="value"
          maxlength={4096}
          autocomplete="off"
          value={typeof row.value === "string" ? row.value : ""}
        />
      </label>
      {canUnset && (
        <label class="checkbox-label">
          <input type="checkbox" name="unset" />
          Unset (fall back)
        </label>
      )}
    </>
  );
};

const FlagForm: FC<{ row: FlagRow; mode: FlagWriteMode }> = ({ row, mode }) => {
  const kv = mode.kind === "kv";
  return (
    <div class="card" id={`change-${row.name}`}>
      <h2>Change {row.name}</h2>
      {row.guarded && (
        <p class="settings-help">
          This flag decides who can create an account. Type its name to confirm a change.
        </p>
      )}
      <form method="post" action={`/admin/flags/${row.name}`} class="settings-form" novalidate>
        <ValueField row={row} canUnset={kv} />
        {kv ? (
          <>
            <label for={`flag-${row.name}-scope`}>
              Applies to
              <select id={`flag-${row.name}-scope`} name="scope">
                <option value="default">Everyone</option>
                <option value="org">One org</option>
                <option value="project">One project</option>
              </select>
            </label>
            <label for={`flag-${row.name}-target`}>
              Org or project{" "}
              <span class="text-muted">
                (for one org: its name; for one project: namespace/slug)
              </span>
              <input
                id={`flag-${row.name}-target`}
                type="text"
                name="target"
                maxlength={130}
                autocomplete="off"
              />
            </label>
          </>
        ) : (
          <input type="hidden" name="scope" value="default" />
        )}
        {row.guarded && (
          <label for={`flag-${row.name}-confirm`}>
            Type <code>{row.name}</code> to confirm
            <input
              id={`flag-${row.name}-confirm`}
              type="text"
              name="confirm"
              required
              autocomplete="off"
            />
          </label>
        )}
        <button type="submit" class={row.guarded ? "btn btn-danger" : "btn btn-primary"}>
          Save {row.name}
        </button>
      </form>
    </div>
  );
};

function providerText(provider: FlagProviderKind, mode: FlagWriteMode): string {
  if (provider === "kv") {
    return "Flags here are read from this instance's KV store, then each flag's env var. A change takes up to 30 seconds to reach every request.";
  }
  if (mode.kind === "flagship-api") {
    return "Flags here are read from Cloudflare Flagship, then this instance's KV store, then each flag's env var. A change is set in Flagship and copied to KV. Per-org and per-project overrides are edited in the Flagship dashboard.";
  }
  return mode.kind === "read-only" && mode.reason === "no-ids"
    ? "Flags here are read from Cloudflare Flagship. They change in the Flagship dashboard until CLOUDFLARE_ACCOUNT_ID and FLAGSHIP_APP_ID are set."
    : "Flags here are read from Cloudflare Flagship and change in the Flagship dashboard.";
}

/**
 * `GET /admin/flags` — runtime feature flags for the instance administrator
 * (SI-264): each flag's value, where it came from, and its overrides, with a
 * form per flag when this instance takes changes here. Server-rendered with
 * no script.
 */
export const AdminFlagsPage: FC<AdminFlagsPageProps> = ({
  user,
  provider,
  mode,
  flags,
  notice,
}) => (
  <Layout title="Feature flags" user={user}>
    <div class="page-header">
      <h1>Feature flags</h1>
    </div>

    {notice !== undefined && (
      <div
        class={`card ${notice.kind === "changed" ? "card-success" : "card-error"}`}
        role={notice.kind === "changed" ? "status" : "alert"}
      >
        <p class="settings-help settings-notice">
          {notice.kind === "changed"
            ? `Changed ${notice.flag} for ${notice.scope}.`
            : notice.kind === "warning"
              ? `Changed ${notice.flag} for ${notice.scope}. ${notice.message}`
              : notice.message}
        </p>
      </div>
    )}

    <div class="card" id="flags">
      <h2>Flags</h2>
      <p class="settings-help">{providerText(provider, mode)}</p>
      <FlagTable flags={flags} />
    </div>

    {mode.kind !== "read-only" &&
      flags.map((row) => <FlagForm key={row.name} row={row} mode={mode} />)}
  </Layout>
);
