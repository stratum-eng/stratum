import type { FC } from "hono/jsx";
import type { ImportSizeCheck } from "../../services/import-size-check";
import { FieldError, fieldAttrs } from "../components/field-error";
import { ImportSizeCheckCallout } from "../components/import-size-check";
import { Layout } from "../layout";

/** `?error=` code for a form submission refused by the private project gauge. */
export const NEW_PROJECT_ERROR_PRIVATE_LIMIT = "private_project_limit";
/** `?error=` code for a project name the server will not accept as a slug. */
export const NEW_PROJECT_ERROR_INVALID_NAME = "invalid_name";
/** `?error=` code for a name already used by a project in the namespace. */
export const NEW_PROJECT_ERROR_NAME_TAKEN = "name_taken";
/** `?error=` code for an import URL that is not a supported repository URL. */
export const NEW_PROJECT_ERROR_INVALID_URL = "invalid_url";
/** `?error=` code for a private GitHub repository the App can't read for this owner (SI-226). */
export const NEW_PROJECT_ERROR_PRIVATE_SOURCE = "private_source";
/** `?error=` code for a private GitHub repository asked to import as a public project. */
export const NEW_PROJECT_ERROR_PRIVATE_SOURCE_PUBLIC = "private_source_public";
/** `?error=` code for a private-repository access check GitHub didn't answer. */
export const NEW_PROJECT_ERROR_PRIVATE_SOURCE_UNCHECKED = "private_source_unchecked";

/** Which field an error is about; absent for one about the whole form. */
type NewProjectField = "name" | "url";

/** A resolved `?error=` code: the copy, and the field to render it under. */
export interface NewProjectError {
  message: string;
  field?: NewProjectField;
  /**
   * A fixed site path that `message` names, rendered as a link to itself where
   * the message shows on the page. Always a constant from this file, never
   * anything from the request.
   */
  link?: string;
}

/** Where a private repository's GitHub App installation is linked. */
const GITHUB_APP_SETUP_PATH = "/github/app/setup";

const NAME_RULE = "Use lowercase letters, numbers, and hyphens only.";
const INVALID_URL_MESSAGE = "Enter a GitHub repository URL, like https://github.com/owner/repo.";

const NEW_PROJECT_ERRORS: Record<string, NewProjectError> = {
  [NEW_PROJECT_ERROR_PRIVATE_LIMIT]: {
    message:
      "This account's plan does not allow another private project. Make this one public, remove or make public one you already have, or raise this account's plan limits.",
  },
  [NEW_PROJECT_ERROR_INVALID_NAME]: {
    field: "name",
    message: `That name cannot be used for a project. ${NAME_RULE}`,
  },
  [NEW_PROJECT_ERROR_NAME_TAKEN]: {
    field: "name",
    message: "You already have a project with that name. Choose another.",
  },
  [NEW_PROJECT_ERROR_INVALID_URL]: {
    field: "url",
    message: INVALID_URL_MESSAGE,
  },
  [NEW_PROJECT_ERROR_PRIVATE_SOURCE]: {
    field: "url",
    link: GITHUB_APP_SETUP_PATH,
    message:
      "This GitHub repository is private, or Stratum can't see it. Install the Stratum GitHub App on it, link the installation at /github/app/setup, then import again.",
  },
  [NEW_PROJECT_ERROR_PRIVATE_SOURCE_PUBLIC]: {
    message: "This GitHub repository is private, so its project has to be private too.",
  },
  [NEW_PROJECT_ERROR_PRIVATE_SOURCE_UNCHECKED]: {
    field: "url",
    message: "Stratum couldn't check access to this repository on GitHub. Try again in a minute.",
  },
};

/**
 * Maps a `?error=` code to its copy. Only known codes render, so the query
 * string can select a message but never supply one.
 */
export function newProjectError(code: string | undefined): NewProjectError | undefined {
  // `Object.hasOwn`, not a bare index: `NEW_PROJECT_ERRORS["toString"]` is a
  // function, which would otherwise render as an error.
  return code !== undefined && Object.hasOwn(NEW_PROJECT_ERRORS, code)
    ? NEW_PROJECT_ERRORS[code]
    : undefined;
}

/**
 * An error's words, with the fixed path it names (if any) as a link. JSX
 * escapes both halves of the text, so nothing here is raw HTML.
 */
const ErrorText: FC<{ error: NewProjectError }> = ({ error }) => {
  const at = error.link === undefined ? -1 : error.message.indexOf(error.link);
  if (error.link === undefined || at === -1) return <>{error.message}</>;
  return (
    <>
      {error.message.slice(0, at)}
      <a href={error.link}>{error.link}</a>
      {error.message.slice(at + error.link.length)}
    </>
  );
};

/**
 * What the user had submitted, to refill the form after a refusal. Only ever
 * taken from the refused request's own body (see routes/form-pages.tsx), never
 * from the query string: a link that prefilled an import URL could lure an
 * import of the sender's repository.
 */
export interface NewProjectFormValues {
  mode?: "blank" | "import";
  name?: string;
  url?: string;
  visibility?: "private" | "public";
  /** The organization chosen as owner; absent for the person's own namespace. */
  org?: string;
}

/** An organization the person can create a project in (SI-252). */
export interface ProjectOwnerChoice {
  slug: string;
  name: string;
}

interface NewProjectProps {
  user?: { id: string; email: string; username: string } | null;
  /**
   * Organizations the person can create a project in. With none, the Owner
   * select is left out and the project goes to the person's own namespace.
   */
  owners?: ProjectOwnerChoice[];
  /** A refused submission's reason, resolved from its `?error=` code. */
  error?: NewProjectError | undefined;
  /** What the user had entered before the refusal, to refill the form. */
  values?: NewProjectFormValues;
  /** Per-request CSP nonce — required so the form script passes `script-src`. */
  nonce: string;
  /**
   * The import size check that stopped the submission. A warning (not a
   * refusal) turns the import button into "Import anyway" for the same URL.
   */
  sizeCheck?: ImportSizeCheck | undefined;
}

/**
 * One form, two modes. The script only does what markup can't: it points the
 * form at the right endpoint per mode (blank -> POST /api/projects, import ->
 * the namespaced import endpoint), keeps `required` on the URL field in sync
 * with the mode (a hidden required field would block submission), suggests a
 * project name from a pasted GitHub URL until the user edits the name
 * themselves, and checks the fields before submit. Mode switching itself is
 * pure CSS (`:has()` on the checked radio).
 *
 * The form is `novalidate`, so the browser shows no bubbles: the script runs
 * the same constraint checks and writes the reason into the field's
 * `.field-error` instead, from the `data-missing` / `data-invalid` copy on the
 * control. Without script the form still submits, and the server's refusal
 * comes back as the same inline error.
 */
const NEW_PROJECT_SCRIPT = `
(function () {
  var form = document.getElementById('new-project-form');
  if (!form) return;
  var urlInput = form.querySelector('[name=url]');
  var nameInput = form.querySelector('[name=name]');

  function mode() {
    var checked = form.querySelector('input[name=mode]:checked');
    return checked ? checked.value : 'blank';
  }

  function syncMode() {
    urlInput.required = mode() === 'import';
  }
  form.querySelectorAll('input[name=mode]').forEach(function (radio) {
    radio.addEventListener('change', syncMode);
  });
  syncMode();

  function showError(input, message) {
    var error = document.getElementById(input.id + '-error');
    if (!error) return;
    var help = input.getAttribute('data-help');
    if (message) {
      error.textContent = message;
      error.hidden = false;
      input.setAttribute('aria-invalid', 'true');
      input.setAttribute('aria-describedby', error.id + (help ? ' ' + help : ''));
    } else {
      error.textContent = '';
      error.hidden = true;
      input.removeAttribute('aria-invalid');
      if (help) input.setAttribute('aria-describedby', help);
      else input.removeAttribute('aria-describedby');
    }
  }

  function check(input) {
    if (input.checkValidity()) { showError(input, ''); return true; }
    showError(input, input.validity.valueMissing
      ? input.getAttribute('data-missing')
      : input.getAttribute('data-invalid'));
    return false;
  }

  [urlInput, nameInput].forEach(function (input) {
    // Clear a shown error as soon as the value is fixed, not on the next submit.
    input.addEventListener('input', function () {
      if (input.getAttribute('aria-invalid') === 'true') check(input);
    });
  });

  // Suggest a name from the pasted URL until the user types their own.
  var nameEdited = nameInput.value !== '';
  nameInput.addEventListener('input', function () { nameEdited = true; });
  urlInput.addEventListener('input', function () {
    if (nameEdited) return;
    var match = urlInput.value.match(/github\\.com\\/[^/]+\\/([^/?#]+)/);
    if (!match) return;
    nameInput.value = match[1]
      .replace(/\\.git$/, '')
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (nameInput.getAttribute('aria-invalid') === 'true') check(nameInput);
  });

  form.addEventListener('submit', function (event) {
    // The URL field is hidden in blank mode, so it is neither checked nor
    // left showing an error the user cannot see.
    var importing = mode() === 'import';
    if (!importing) showError(urlInput, '');
    var fields = importing ? [urlInput, nameInput] : [nameInput];
    var firstInvalid = null;
    fields.forEach(function (input) {
      if (!check(input) && !firstInvalid) firstInvalid = input;
    });
    if (firstInvalid) {
      event.preventDefault();
      firstInvalid.focus();
      return;
    }
    if (importing) {
      var userData = document.getElementById('user-data');
      var username = userData ? userData.dataset.username : '';
      if (!username) {
        alert('Please sign in first');
        event.preventDefault();
        return;
      }
      // An organization chosen as owner is the import's namespace (SI-252);
      // blank mode sends it as the form's org field instead.
      var ownerSelect = form.querySelector('[name=org]');
      var owner = ownerSelect && ownerSelect.value ? ownerSelect.value : username;
      form.action =
        '/api/projects/@' + encodeURIComponent(owner) +
        '/' + encodeURIComponent(nameInput.value) + '/import';
    } else {
      form.action = '/api/projects';
    }
  });
})();
`;

export const NewProjectPage: FC<NewProjectProps> = ({
  user,
  owners = [],
  error,
  values = {},
  nonce,
  sizeCheck,
}) => {
  const username = user?.username || "";
  const importMode = values.mode === "import" || error?.field === "url" || sizeCheck !== undefined;
  // Importing past a warning is acknowledged for the URL it was about; if the
  // person edits the URL, the server checks the new one afresh.
  const acknowledgeFor = sizeCheck?.verdict === "warn" ? values.url : undefined;
  const urlError = error?.field === "url" ? error.message : undefined;
  const nameError = error?.field === "name" ? error.message : undefined;

  return (
    <Layout title="New project" user={user} active="new">
      {/* Username for the import endpoint path — read by the form script. */}
      <div data-username={username} style="display:none" id="user-data" />

      <div class="page-header">
        <h1>New project</h1>
      </div>

      {/* A form-wide refusal (the plan limit) has no field to sit under. */}
      {error && error.field === undefined && (
        <div class="error-message" role="alert" style={{ marginBottom: "1.25rem" }}>
          {error.message}
        </div>
      )}

      <div class="card" style={{ maxWidth: "560px" }}>
        {/* Inside the card, above the form it is about, so it lines up with it. */}
        {sizeCheck && <ImportSizeCheckCallout check={sizeCheck} />}
        <form
          id="new-project-form"
          method="post"
          action="/api/projects"
          class="new-project-form"
          novalidate
        >
          {acknowledgeFor !== undefined && (
            <input type="hidden" name="size_ack" value={acknowledgeFor} />
          )}
          <div class="mode-toggle" role="radiogroup" aria-label="How to start">
            <label>
              <input type="radio" name="mode" value="blank" checked={!importMode} />
              Start blank
            </label>
            <label>
              <input type="radio" name="mode" value="import" checked={importMode} />
              Import from GitHub
            </label>
          </div>

          <div class="form-field import-only">
            <label for="np-url">GitHub URL</label>
            <input
              {...fieldAttrs("np-url", urlError, "np-url-help")}
              type="url"
              name="url"
              value={values.url}
              placeholder="https://github.com/owner/repo"
              pattern="https://github.com/.*"
              data-help="np-url-help"
              data-missing="Enter the URL of the repository to import."
              data-invalid={INVALID_URL_MESSAGE}
            />
            <FieldError
              for="np-url"
              message={urlError}
              rich={error?.field === "url" ? <ErrorText error={error} /> : undefined}
              reserve
            />
            <p class="help-text" id="np-url-help">
              Public repositories import directly. A private one needs the{" "}
              <a href={GITHUB_APP_SETUP_PATH}>Stratum GitHub App</a> installed on it and linked to
              your account. The name fills in for you.
            </p>
          </div>

          {owners.length > 0 && (
            <div class="form-field">
              <label for="np-owner">Owner</label>
              <select id="np-owner" name="org" aria-describedby="np-owner-help">
                <option value="" selected={!owners.some((owner) => owner.slug === values.org)}>
                  @{username} (you)
                </option>
                {owners.map((owner) => (
                  <option key={owner.slug} value={owner.slug} selected={owner.slug === values.org}>
                    @{owner.slug} ({owner.name})
                  </option>
                ))}
              </select>
              <p class="help-text" id="np-owner-help">
                Pick your organization so its members can see the project. A personal project can be
                moved into an organization later from its settings page.
              </p>
            </div>
          )}

          <div class="form-field">
            <label for="np-name">Project name</label>
            <input
              {...fieldAttrs("np-name", nameError, "np-name-help")}
              type="text"
              name="name"
              value={values.name}
              placeholder="my-project"
              pattern="[a-z0-9-]+"
              required
              data-help="np-name-help"
              data-missing="Enter a name for the project."
              data-invalid={`That name cannot be used. ${NAME_RULE}`}
            />
            <FieldError for="np-name" message={nameError} reserve />
            <p class="help-text" id="np-name-help">
              Lowercase letters, numbers, and hyphens only.
            </p>
            {owners.length === 0 && (
              <p class="help-text" id="np-owner-note">
                The project will be in your own namespace, @{username}. To share it with your team,{" "}
                <a href="/settings#organizations">create an organization</a> first. You can also
                move it into an organization later from the project's settings.
              </p>
            )}
          </div>

          <div class="form-field">
            <label for="np-visibility">Visibility</label>
            <select id="np-visibility" name="visibility">
              <option value="public" selected={values.visibility === "public"}>
                Public (anyone can see it)
              </option>
              <option value="private" selected={values.visibility !== "public"}>
                {owners.length > 0
                  ? "Private (only its owner can see it: you, or the organization's members)"
                  : "Private (only you can see it)"}
              </option>
            </select>
          </div>

          <div class="form-field blank-only">
            <label class="checkbox-label">
              <input type="checkbox" name="seed" value="true" checked />
              Seed with sample files (README.md and src/index.ts)
            </label>
          </div>

          {/* Cancel sits with the submit it backs out of, not in the page header,
              which on a phone is a screen away from the bottom of the form. */}
          <div class="form-actions">
            <button type="submit" class="btn btn-primary">
              <span class="submit-label-blank">Create project</span>
              <span class="submit-label-import">
                {acknowledgeFor !== undefined ? "Import anyway" : "Import project"}
              </span>
            </button>
            <a class="btn btn-secondary" href="/">
              Cancel
            </a>
          </div>
        </form>
      </div>

      <script nonce={nonce} dangerouslySetInnerHTML={{ __html: NEW_PROJECT_SCRIPT }} />
    </Layout>
  );
};
