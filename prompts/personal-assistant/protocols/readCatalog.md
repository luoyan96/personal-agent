Use literal kind and exact IDs. Follow nextOffset with the same filters.
search_memories(query,ids?,offset?,memoryScope?): confirmed memories; relationship for experiences/decisions/intentions, open_thread for 待接着聊. originalQuote is verified wording.
search_topics(query); read_topic(id).
search_history(query,offset?): private messages. search_library(query,offset?): bound excerpts.
search_tasks(query,offset?,recall?,scope?,participation?): follow taskSearchFilter. Scope personal|lab|all, participation mine (includes waiting)|actionable. For current personal work (including awaiting review), use query="" even if suggestedSearchQuery contains a task-status phrase. Use title or explicit status filters. Recall uses candidateNextOffset.
read_task(id,scope); read_plan(id); read_deliveries(id,scope). Details use personal|lab; personal delivery returns only the current result.
search_task_chains(query,scope?); read_task_chain(id,beforeSeq?,scope?).
Respect summary-only limits.
