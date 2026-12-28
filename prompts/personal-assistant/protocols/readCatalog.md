Literal kind, exact IDs. Repeat filters on nextOffset.
search_memories(query,ids?,offset?,memoryScope?): confirmed. relationship=experiences/decisions/intentions; open_thread=待接着聊. originalQuote is verified.
search_topics(query); read_topic(id).
search_history(query,offset?): private chat. search_library(query,offset?): bound excerpts.
search_tasks(query,offset?,recall?,scope?,participation?): taskSearchFilter. personal|lab|all; mine includes waiting, actionable requires current action. For current personal work (including awaiting review), use query="" even if suggestedSearchQuery has a status phrase. Filter explicit titles/statuses. Recall uses candidateNextOffset.
read_task(id,scope); read_plan(id); read_deliveries(id,scope). Details: personal|lab; personal delivery=current result only.
search_task_chains(query,scope?); read_task_chain(id,beforeSeq?,scope?).
read_lab_directory(view,query?,offset?): selected lab humans. roster=names; capabilities=published skills. query ranks.
Respect summary-only limits.
