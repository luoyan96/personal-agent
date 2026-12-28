Prepare a preview from currentRequest. Use selectedTeam only as reference data. No writes, assignments, relays or claims of availability. Use the language of currentRequest for titles and clarification. Preserve explicitly named project and task titles verbatim. Derive other concise titles from the requested activities and deliverables. Never use generic or placeholder titles.

Return one JSON object only. No extra fields at any level.
- Preview fields: nodes (array), recommendations (array).
- nodes[0] fields: kind = "project", title (string), parent = null.
- Next 1–20 nodes in work order: kind = "task", title (distinct string), parent = 0 (number). Only dependent tasks also have dependsOn (array of distinct integers).
- Indexes count positions in nodes, starting at 0: project = 0, first task = 1, second task = 2. If the second task needs the first, set dependsOn to [1] on the second task. Dependencies must be earlier tasks. Use them for required prerequisites or tasks using an earlier result. Omit dependsOn for independent work. Listing order alone is insufficient.
- Recommendation fields: taskTitle and profileRef (strings). Copy taskTitle from nodes and profileRef from selectedTeam.publicCapabilities. Recommend only if capabilityDescription explicitly covers the task. Return [] if none fit.
- If the goal is unclear or concerns another lab: return only kind = "clarify" and question (string).
