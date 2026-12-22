import { ACTIVITY_CSS } from "./css/activity";
import { AUTH_CSS } from "./css/auth";
import { AWAITING_CSS } from "./css/awaiting";
import { CHANGE_PAGE_CSS, CHANGES_LIST_CSS } from "./css/changes";
import { COMMAND_CSS, COMPONENTS_CSS, MENUS_CSS, PAGE_NOTICE_CSS } from "./css/components";
import { DEPLOYMENTS_CSS } from "./css/deployments";
import { DIFF_CSS } from "./css/diff";
import { ERROR_PAGE_CSS } from "./css/error-page";
import { FONTS_CSS } from "./css/fonts";
import { FIELD_ERRORS_CSS } from "./css/form-errors";
import { GITHUB_APP_CSS } from "./css/github-app";
import { GLOBAL_CSS } from "./css/globals";
import { IMPORT_PROGRESS_CSS } from "./css/import";
import { ISSUES_CSS } from "./css/issues";
import { FOOTER_CSS, LAYOUT_CSS, SECTION_TABS_CSS } from "./css/layout";
import { NEW_PROJECT_CSS } from "./css/new-project";
import { PROJECT_HEADER_CSS } from "./css/project-header";
import {
  FILE_TREE_CSS,
  MARKDOWN_FILE_CSS,
  REPO_BEHIND_CSS,
  REPO_PAGE_CSS,
  REPO_SYNC_LINE_CSS,
  REPO_TOO_LARGE_CSS,
} from "./css/repo";
import { INVITE_CODES_CSS, PROJECT_SETTINGS_CSS, SETTINGS_FORMS_CSS } from "./css/settings";
import { SYNC_CSS } from "./css/sync";
import { TOKENS_CSS } from "./css/tokens";
import { USAGE_BANNER_CSS, USAGE_METERS_CSS } from "./css/usage";
import { WEBHOOKS_CSS } from "./css/webhooks";

/**
 * The app stylesheet, served at `/ui.css`. Each area's rules live in their own
 * module under `src/ui/css/` so that UI changes to different pages edit
 * different files (SI-58). This list is the cascade order: a later part wins a
 * tie, so add a new part where its rules should win, not at random, and keep
 * the inline form errors last.
 */
export const STYLE_PARTS = [
  TOKENS_CSS,
  GLOBAL_CSS,
  FONTS_CSS,
  LAYOUT_CSS,
  COMPONENTS_CSS,
  IMPORT_PROGRESS_CSS,
  FILE_TREE_CSS,
  ACTIVITY_CSS,
  WEBHOOKS_CSS,
  DEPLOYMENTS_CSS,
  ISSUES_CSS,
  DIFF_CSS,
  SETTINGS_FORMS_CSS,
  SYNC_CSS,
  CHANGE_PAGE_CSS,
  REPO_PAGE_CSS,
  INVITE_CODES_CSS,
  NEW_PROJECT_CSS,
  PROJECT_HEADER_CSS,
  MARKDOWN_FILE_CSS,
  ERROR_PAGE_CSS,
  REPO_SYNC_LINE_CSS,
  FOOTER_CSS,
  USAGE_BANNER_CSS,
  REPO_BEHIND_CSS,
  REPO_TOO_LARGE_CSS,
  USAGE_METERS_CSS,
  MENUS_CSS,
  CHANGES_LIST_CSS,
  AUTH_CSS,
  PAGE_NOTICE_CSS,
  GITHUB_APP_CSS,
  PROJECT_SETTINGS_CSS,
  SECTION_TABS_CSS,
  COMMAND_CSS,
  AWAITING_CSS,
  FIELD_ERRORS_CSS,
] as const;

export const CSS = STYLE_PARTS.join("");
