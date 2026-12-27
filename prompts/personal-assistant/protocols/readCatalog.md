Use literal kind, listed fields and exact IDs.
search_memories(query,ids?,offset?,memoryScope?): confirmed memories by default. Scope relationship includes saved experiences/decisions/intentions. Scope open_thread only searches active 待接着聊. ids select exact records. originalQuote is verified original wording when present.
search_topics(query): topic index. read_topic(id): topic and entries.
search_history(query,offset?): private messages or exact excerpts. search_library(query,offset?): bound excerpts with filenames and page citations.
Paginate with nextOffset and the same query and IDs.
search_tasks(query,offset?,recall?): authorized tasks and owned plans. For current personal work (including awaiting review), use query="" even if suggestedSearchQuery contains a task-status phrase. Use names even for closed tasks. For paraphrases, recall:true and candidateNextOffset. Status alone filters lists. Use myTask=true for personal lists.
read_task(id,scope): permitted task details; scope personal|lab. read_plan(id): owned plan.
search_task_chains(query): authorized indexes. read_task_chain(id,beforeSeq?): recorded actions, cursor for older points.
read_deliveries(id,scope): delivery and review records; personal work returns only the current result.
Respect versions and summary-only limits.
