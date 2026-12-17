### Fixed
- **A project deletion started by an agent is now recorded as the agent's.** The audit log entry for `deletion.requested` named a person with no id when an agent token deleted its owner's project; it now records the agent, with its owner's id, as branch writes already do.
