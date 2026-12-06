// Part of the app stylesheet, assembled in cascade order by src/ui/styles.ts.
// Where a new rule goes: docs/design/DESIGN.md › "Where styles live".

/** The activity feed and the agent tag. */
export const ACTIVITY_CSS = `/* Activity Feed: who, what, when. The actor column has one width so every
   description starts on the same edge; on a phone the actor and time share
   the first line and the description wraps below. */
.activity-list { list-style: none; padding: 0; margin: 0; }
.activity-item {
  display: grid;
  grid-template-columns: 11rem minmax(0, 1fr) auto;
  align-items: baseline;
  gap: var(--space-3);
  padding: var(--space-2) 0;
  border-bottom: 1px solid var(--divider);
  font-size: var(--text-sm);
}
.activity-who { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; color: var(--text-primary); }
/* An agent's long name is clipped, never its "agent" tag. */
.activity-who .actor-name { display: flex; align-items: baseline; gap: var(--space-1); min-width: 0; overflow-wrap: normal; }
.activity-who .actor-name-text { min-width: 0; overflow: hidden; text-overflow: ellipsis; }
.activity-who .activity-actor-agent { flex-shrink: 0; }
.activity-system { color: var(--text-muted); }
.activity-description { min-width: 0; color: var(--text-body); overflow-wrap: anywhere; }
.activity-description a { color: var(--accent-text); text-decoration: none; }
.activity-description a:hover { text-decoration: underline; }
.activity-count { color: var(--text-muted); }
.activity-time { color: var(--text-muted); font-size: var(--text-xs); white-space: nowrap; }
@media (max-width: 640px) {
  .activity-item {
    grid-template-columns: minmax(0, 1fr) auto;
    grid-template-areas: "actor time" "description description";
    row-gap: var(--space-1);
  }
  .activity-who { grid-area: actor; }
  .activity-time { grid-area: time; }
  .activity-description { grid-area: description; }
}
/* The agent tag beside an agent's name (ActorName). */
.activity-actor-agent {
  font-size: var(--text-xs);
  padding: 0 var(--space-1);
  border-radius: var(--radius-sm);
  background: var(--merged-surface);
  color: var(--merged-text);
}

`;
