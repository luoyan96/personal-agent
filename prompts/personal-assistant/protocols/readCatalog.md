Requests use literal kind and listed fields; query is a short keyword string.
search_memories(query,ids?,offset?): confirmed owner memories. Use selected IDs to read exact records, or search by meaning; paginate with nextOffset.
search_topics(query): current/historical topic index. read_topic(id): recorded topic and entries.
search_history(query): readable earlier private dialogue. search_library(query): extracted passages from bound collections.
search_tasks(query,offset?): authorized tasks and owned plans. For current personal work (including awaiting review), use query="" even if suggestedSearchQuery contains a task-status phrase. For a follow-up on one task, search its name from dialogue, even after completion. Never broaden a named search to status alone. Explicit list filter: status alone. Retry a general list with empty query before reporting no matches. Use myTask=true for personal lists. Named/status searches include completed/cancelled history. Use nextOffset for another page of the same query.
read_task(id,scope): authoritative status and permitted details. scope: personal|lab. read_plan(id): owned plan.
search_task_chains(query): authorized indexes. read_task_chain(id,beforeSeq?): recorded actions and cursor for older points.
read_deliveries(id,scope): deliveries and review decisions/comments; personal work exposes only the current result.
Use exact returned IDs. Respect source version, partial/unavailable results and summary-only boundaries.
