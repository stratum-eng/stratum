/**
 * What people say about an AI review's findings (SI-263): each finding on a
 * change can be marked Useful or Wrong, so review precision can be measured on
 * real changes instead of only on the paid eval suite, and the verifier pass
 * (`review.verify`, SI-131) can be judged by whether it drops the findings
 * people mark wrong.
 *
 * Votes live in the `STATE` KV namespace, with no table: one key per voter per
 * finding, so a second vote replaces the first. The verdict, the model that
 * made the finding, whether the verifier ran and when the vote was cast are
 * also put in the key's metadata, which a KV list returns with each key, so the
 * weekly cost report counts votes from a list alone, without a read per vote.
 * Every vote expires after {@link FEEDBACK_TTL_SECONDS}: the counts are for
 * weekly reports and launch decisions, not a permanent record.
 *
 * A finding is named by its review run and its place in that run's stored
 * `issues` (`<run id>.<index>`). A run's issues are written once when the
 * review finishes and never rewritten, so the key names the same finding on
 * every render of the change page and in every `GET /api/changes/:id`
 * response, where an agent reads both the run id and the list.
 */

export type FindingVerdict = "useful" | "wrong";

export const FINDING_VERDICTS: readonly FindingVerdict[] = ["useful", "wrong"];

/** Prefix of every vote's KV key. */
export const FEEDBACK_PREFIX = "review-feedback:";

/** How long a vote is kept: long enough for a quarter's comparisons. */
export const FEEDBACK_TTL_SECONDS = 180 * 24 * 60 * 60;

/** The note on a Wrong vote is one line, at most this long. */
export const MAX_FEEDBACK_NOTE_CHARS = 200;

/** The most keys a weekly count lists: 1,000 per page, far above a week's votes. */
const MAX_LIST_PAGES = 50;

/**
 * A finding line as `formatFinding` writes it (`[major] path:12 Title: body
 * (category, confidence 0.9)`). Notes in the same list (files left
 * unreviewed, a diff cut for review) are not findings and take no vote.
 */
const FINDING_LINE = /^\[(?:blocker|major|minor|nit)\] \S/;

/**
 * Run ids are UUIDs or prefixed hex ids; the index is a small whole number
 * with no leading zero, so one finding has exactly one key (and one vote).
 */
const FINDING_KEY = /^([A-Za-z0-9_-]{1,64})\.(0|[1-9]\d{0,3})$/;

export function isFindingLine(issue: string): boolean {
  return FINDING_LINE.test(issue);
}

export function findingKey(runId: string, index: number): string {
  return `${runId}.${index}`;
}

export function parseFindingKey(key: string): { runId: string; index: number } | null {
  const match = FINDING_KEY.exec(key);
  if (!match) return null;
  return { runId: match[1] as string, index: Number(match[2]) };
}

export interface FeedbackVoter {
  type: "user" | "agent";
  id: string;
}

/** What a vote's KV metadata holds; short names keep it far under KV's 1 KiB limit. */
interface FeedbackMetadata {
  /** Verdict. */
  v: FindingVerdict;
  /** The model that made the finding, or null when the run recorded none. */
  m: string | null;
  /** 1 when the verifier pass ran on the review, else 0. */
  f: 0 | 1;
  /** When the vote was cast, ISO. */
  at: string;
}

export interface FindingVote {
  findingKey: string;
  voter: FeedbackVoter;
  verdict: FindingVerdict;
  at: string;
}

function changePrefix(changeId: string): string {
  return `${FEEDBACK_PREFIX}${changeId}:`;
}

/**
 * `<prefix><change id>:<finding key>:<voter type>:<voter id>`. The finding key
 * and voter type never hold a `:`, so the voter id is everything after the
 * second separator and may contain any number of colons ({@link parseVoteKey}).
 */
function voteKey(changeId: string, key: string, voter: FeedbackVoter): string {
  return `${changePrefix(changeId)}${key}:${voter.type}:${voter.id}`;
}

/**
 * Whether a vote by this finding key and voter id can be stored and listed
 * back: both non-empty, and the finding key free of `:`. {@link
 * recordFindingFeedback} and {@link parseVoteKey} both go by it, so no vote is
 * stored that the list would skip.
 */
function isVoteKeyable(findingKey: string, voterId: string): boolean {
  return findingKey.length > 0 && !findingKey.includes(":") && voterId.length > 0;
}

/** Read the part of a vote's key after its change's prefix; null when it is not a vote. */
function parseVoteKey(rest: string): { findingKey: string; voter: FeedbackVoter } | null {
  const first = rest.indexOf(":");
  if (first < 0) return null;
  const second = rest.indexOf(":", first + 1);
  if (second < 0) return null;
  const finding = rest.slice(0, first);
  const type = rest.slice(first + 1, second);
  const id = rest.slice(second + 1);
  if (type !== "user" && type !== "agent") return null;
  if (!isVoteKeyable(finding, id)) return null;
  return { findingKey: finding, voter: { type, id } };
}

/** The note as stored: one line, trimmed and cut to the limit; empty is none. */
export function normalizeFeedbackNote(note: string): string | undefined {
  const flat = note.replace(/\s+/g, " ").trim();
  if (flat.length === 0) return undefined;
  return flat.length > MAX_FEEDBACK_NOTE_CHARS
    ? `${flat.slice(0, MAX_FEEDBACK_NOTE_CHARS - 1)}…`
    : flat;
}

/**
 * Record a vote, replacing the voter's earlier vote on the same finding. The
 * note is stored as {@link normalizeFeedbackNote} gives it, whoever calls.
 * Null, with nothing stored, when the finding key or voter id is empty (or the
 * key holds a `:`), since such a vote could never be listed back.
 */
export async function recordFindingFeedback(
  kv: KVNamespace,
  vote: {
    changeId: string;
    findingKey: string;
    voter: FeedbackVoter;
    verdict: FindingVerdict;
    note?: string;
    model: string | null;
    verify: boolean;
    now?: Date;
  },
): Promise<FindingVote | null> {
  if (!isVoteKeyable(vote.findingKey, vote.voter.id)) return null;
  const at = (vote.now ?? new Date()).toISOString();
  const note = vote.note !== undefined ? normalizeFeedbackNote(vote.note) : undefined;
  const metadata: FeedbackMetadata = {
    v: vote.verdict,
    m: vote.model,
    f: vote.verify ? 1 : 0,
    at,
  };
  await kv.put(
    voteKey(vote.changeId, vote.findingKey, vote.voter),
    JSON.stringify({
      verdict: vote.verdict,
      ...(note !== undefined ? { note } : {}),
      at,
    }),
    { metadata, expirationTtl: FEEDBACK_TTL_SECONDS },
  );
  return { findingKey: vote.findingKey, voter: vote.voter, verdict: vote.verdict, at };
}

function readMetadata(raw: unknown): FeedbackMetadata | null {
  if (raw === null || typeof raw !== "object") return null;
  const { v, m, f, at } = raw as Record<string, unknown>;
  if (v !== "useful" && v !== "wrong") return null;
  if (typeof at !== "string") return null;
  return { v, m: typeof m === "string" && m.length > 0 ? m : null, f: f === 1 ? 1 : 0, at };
}

async function listAll(
  kv: KVNamespace,
  prefix: string,
): Promise<{ keys: Array<{ name: string; metadata?: unknown }>; complete: boolean }> {
  const keys: Array<{ name: string; metadata?: unknown }> = [];
  let cursor: string | undefined;
  for (let page = 0; page < MAX_LIST_PAGES; page++) {
    const result = await kv.list({ prefix, ...(cursor !== undefined ? { cursor } : {}) });
    keys.push(...result.keys);
    if (result.list_complete) return { keys, complete: true };
    cursor = result.cursor;
  }
  return { keys, complete: false };
}

/** Every vote on a change's findings. */
export async function listChangeFeedback(
  kv: KVNamespace,
  changeId: string,
): Promise<FindingVote[]> {
  const prefix = changePrefix(changeId);
  const { keys } = await listAll(kv, prefix);
  return keys.flatMap((key) => {
    const meta = readMetadata(key.metadata);
    if (meta === null) return [];
    const parsed = parseVoteKey(key.name.slice(prefix.length));
    if (parsed === null) return [];
    return [{ ...parsed, verdict: meta.v, at: meta.at }];
  });
}

export interface FeedbackCountRow {
  model: string | null;
  verify: boolean;
  useful: number;
  wrong: number;
}

export interface FeedbackCounts {
  rows: FeedbackCountRow[];
  /** False when there were more votes than one count reads. */
  complete: boolean;
}

/**
 * Votes cast between `start` (inclusive) and `end` (exclusive), as
 * `YYYY-MM-DD`, per model and verifier setting, most votes first. A vote that
 * was changed counts once, as its latest verdict, in the week it was changed.
 */
export async function countFindingFeedback(
  kv: KVNamespace,
  start: string,
  end: string,
): Promise<FeedbackCounts> {
  const { keys, complete } = await listAll(kv, FEEDBACK_PREFIX);
  const counts = new Map<string, FeedbackCountRow>();
  for (const key of keys) {
    const meta = readMetadata(key.metadata);
    if (meta === null) continue;
    const day = meta.at.slice(0, 10);
    if (day < start || day >= end) continue;
    const id = `${meta.m ?? ""}\u0000${meta.f}`;
    const row = counts.get(id) ?? { model: meta.m, verify: meta.f === 1, useful: 0, wrong: 0 };
    if (meta.v === "useful") row.useful++;
    else row.wrong++;
    counts.set(id, row);
  }
  return {
    rows: [...counts.values()].sort(
      (a, b) =>
        b.useful + b.wrong - (a.useful + a.wrong) ||
        (a.model ?? "").localeCompare(b.model ?? "") ||
        Number(a.verify) - Number(b.verify),
    ),
    complete,
  };
}

/** A vote with the change it is on, as {@link listFindingFeedbackSince} lists it. */
export interface ChangeFindingVote extends FindingVote {
  changeId: string;
}

/**
 * Every vote cast on or after `since` (`YYYY-MM-DD`, inclusive), on any
 * change, from one list of the namespace (SI-320). The caller narrows them to
 * one project: a vote's key names its change, not the change's project.
 * `complete` is false when there were more votes than one list reads.
 */
export async function listFindingFeedbackSince(
  kv: KVNamespace,
  since: string,
): Promise<{ votes: ChangeFindingVote[]; complete: boolean }> {
  const { keys, complete } = await listAll(kv, FEEDBACK_PREFIX);
  const votes = keys.flatMap((key): ChangeFindingVote[] => {
    const meta = readMetadata(key.metadata);
    if (meta === null || meta.at.slice(0, 10) < since) return [];
    const rest = key.name.slice(FEEDBACK_PREFIX.length);
    const sep = rest.indexOf(":");
    if (sep <= 0) return [];
    const parsed = parseVoteKey(rest.slice(sep + 1));
    if (parsed === null) return [];
    return [{ changeId: rest.slice(0, sep), ...parsed, verdict: meta.v, at: meta.at }];
  });
  return { votes, complete };
}

/** The note a voter left on a Wrong vote, or undefined when there is none. */
export async function readFeedbackNote(
  kv: KVNamespace,
  vote: {
    changeId: string;
    findingKey: string;
    voter: FeedbackVoter;
    verdict?: FindingVerdict;
    at?: string;
  },
): Promise<string | undefined> {
  const raw = await kv.get(voteKey(vote.changeId, vote.findingKey, vote.voter));
  if (raw === null) return undefined;
  try {
    const stored = JSON.parse(raw) as { note?: unknown; verdict?: unknown; at?: unknown } | null;
    // A caller that listed the vote passes what it listed: a vote cast again
    // since then is another vote, and its note isn't this one's.
    if (vote.verdict !== undefined && stored?.verdict !== vote.verdict) return undefined;
    if (vote.at !== undefined && stored?.at !== vote.at) return undefined;
    const note = stored?.note;
    return typeof note === "string" ? normalizeFeedbackNote(note) : undefined;
  } catch {
    return undefined;
  }
}
