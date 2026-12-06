import type { FC } from "hono/jsx";
import type { ActorNames } from "../../storage/actor-names";

/**
 * A person as `@handle`, an agent as its display name with an "agent" tag.
 * Never the id: one that could not be resolved reads "unknown user" or
 * "unknown agent".
 */
export const ActorName: FC<{ type: "user" | "agent"; id: string; names: ActorNames }> = ({
  type,
  id,
  names,
}) => {
  if (type === "user") {
    const username = names.users[id];
    return username !== undefined ? (
      <span class="actor-name">@{username}</span>
    ) : (
      <span class="actor-name">unknown user</span>
    );
  }
  return (
    <span class="actor-name">
      <span class="actor-name-text">{names.agents[id] ?? "unknown agent"}</span>{" "}
      <span class="activity-actor activity-actor-agent">agent</span>
    </span>
  );
};
