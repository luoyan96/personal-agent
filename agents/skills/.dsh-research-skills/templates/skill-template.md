---
name: skill-name
description: State what the research workflow does and concrete user situations that trigger it; state its safety boundary when needed.
---

# Skill title

Describe the deliverable, identify adjacent tasks and choose the smallest matching module. Use a short action-oriented description for each choice. Keep this template outside the discovery path. When creating a real skill, save the completed entry as SKILL.md in its own directory.

## Selection

Use relative Markdown links to each modules/<module-id>/workflow.md. Read the selected workflow only. Read its references when the task requires a specific template or check. Do not load other workflows as background. When several outputs are explicitly requested, handle each in dependency order.

## Failure and quality gate

Identify source-tracing requirements, approval boundaries, expected paths and handling of uncertainty. Use available tools according to their actual schemas. When persistence is available, use `artifact_save` and retain the returned identifier. Otherwise, supply an explicitly unsaved draft.
