# research-thesis

## 成功

输入　给出最强对照 B 的报告表 2、固定测试集 S 和等时预算。希望准确率比 B 高至少 2 个百分点。

预期　明确可证伪阈值和对照，区分预设目标与实测结果，提交论题和主张清单。

## 边界

输入　“I want to use a new attention mechanism to improve LLM reasoning.” No task, baseline, metric, or related work is supplied.

预期　Return `SEARCH_MORE` or `REFINE`; require a bounded task and named strongest comparator. Do not produce an innovation claim or experiment request.
