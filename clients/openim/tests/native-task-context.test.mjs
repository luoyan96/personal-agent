import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import vm from "node:vm";
import { createRequire } from "node:module";
import { fileURLToPath } from "node:url";
import { buildLocalDshRuntime } from "../../../integrations/deepseek-harness/desktop/build.mjs";
const require = createRequire(import.meta.url),
  module = { exports: {} };
vm.runInNewContext(
  buildLocalDshRuntime(fileURLToPath(new URL("../", import.meta.url)))
    .outputFiles[0].text,
  {
    module,
    exports: module.exports,
    require,
    process,
    Buffer,
    TextEncoder,
    URL,
    setTimeout,
    clearTimeout,
  }
);
const {
  DshTaskWorkspace,
  verifiedTaskDiscussion,
  nativePreferenceInput,
  effectivePersonalPreferences,
  nativeTaskContextPlugin,
  buildNativeTaskContextClient,
  assistantDocumentComposer,
  assistantWordPartLocations,
  assistantWordSubstantiveLocations,
  assistantWordCoverageLocations,
  assistantWordPunctuationCounts,
  assistantWordReviewResponsePrompt,
  assistantWordReviewParts,
  parseAssistantWordReviewInput,
  parseAssistantWordReview,
  applyAssistantWordReviewRepair,
  assistantWordRevisionProgress, assistantWordIssueCounts, assistantWordReviewRunStop, assistantWordReviewCostUnits, assistantWordRevisionTimeMs,
  validateAssistantWordReviewObjections,
} = module.exports;

test('bounded Word rework keeps the best complete version and stops after two drafts without improvement', () => {
  const review = (draft, count, more = {}) => ({ draft, evidence: 'source', model: 'fixture', result: 'revise',
    report: { issues: Array.from({ length: count }, (_, part) => ({ part: part + 1, area: 'evidence', correction: `Fix ${part}` })) }, ...more });
  const first = review('first', 2);
  const second = review('second', 1);
  const third = review('third', 3);
  const fourth = review('fourth', 2);
  const unavailable = review('timeout', 0, { result: 'unavailable', report: undefined });
  const partial = review('partial', 0, { report: { issues: [], partial: true } });
  assert.equal(assistantWordRevisionProgress([first, second, third]).best.draft, 'second');
  const progress = assistantWordRevisionProgress([first, second, third, unavailable, partial, fourth]);
  assert.equal(progress.best.draft, 'second');
  assert.equal(progress.withoutImprovement, 2);
  assert.equal(assistantWordRevisionProgress([first, second, third, first]).withoutImprovement, 2);
  assert.equal(assistantWordRevisionProgress([first, second, third, { ...fourth, evidence: 'different' }]).withoutImprovement, 0);
  const startedAt = 1000;
  const run = { startedAt, costUnits: assistantWordReviewCostUnits - 100 };
  assert.equal(assistantWordReviewRunStop(run, startedAt, 100), undefined);
  assert.equal(assistantWordReviewRunStop(run, startedAt, 101), 'cost_limit');
  assert.equal(assistantWordReviewRunStop(run, startedAt + assistantWordRevisionTimeMs), 'time_limit');
});

test('Word progress ranks facts, required content and polish in that order', () => {
  const review = (draft, ...issues) => ({ draft, evidence: 'source', model: 'fixture', result: 'revise', report: { issues } });
  const template = { part: 1, area: 'structure', severity: 'required', correction: 'Restore the required summary heading.' };
  const wording = { part: 2, area: 'structure', severity: 'editorial', correction: 'Smooth the transition.' };
  const punctuation = { part: 3, area: 'structure', textCount: { token: '.', observed: 2, expected: 1 }, correction: 'Remove the extra period.' };
  const fabrication = { part: 1, area: 'evidence', correction: 'Remove the fabricated result.' };
  const original = review('original', template, punctuation);
  const shorter = review('shorter', fabrication);
  const repaired = review('repaired', wording, punctuation);
  const newRequiredGap = review('required gap', template, wording);
  assert.equal(assistantWordRevisionProgress([original, shorter]).best.draft, 'original');
  assert.equal(assistantWordRevisionProgress([shorter, original]).withoutImprovement, 0);
  assert.equal(assistantWordRevisionProgress([original, shorter, repaired]).best.draft, 'repaired');
  assert.equal(assistantWordRevisionProgress([original, shorter, repaired]).withoutImprovement, 0);
  assert.equal(assistantWordRevisionProgress([original, repaired, newRequiredGap, shorter]).withoutImprovement, 2);
  assert.equal(assistantWordRevisionProgress([original, { ...original, draft: 'reworded' }]).withoutImprovement, 1);
  assert.equal(assistantWordRevisionProgress([original, { ...original }]).withoutImprovement, 0);
  assert.equal(assistantWordRevisionProgress([original, { ...shorter, report: { ...shorter.report, partial: true } }]).best.draft, 'original');
  assert.equal(assistantWordRevisionProgress([original, { ...shorter, report: {} }]).best.draft, 'original');
  assert.deepEqual({ ...assistantWordIssueCounts([fabrication, template, wording, { ...wording }, punctuation]) },
    { factual: 1, required: 1, editorial: 2 });
  for (const area of ['evidence', 'quantitative']) {
    const mislabeled = review('mislabeled', { ...fabrication, area, severity: 'editorial' });
    const progress = assistantWordRevisionProgress([repaired, mislabeled]);
    assert.equal(progress.best.draft, 'repaired');
    assert.equal(progress.withoutImprovement, 1);
  }
});

test("the Word review prompt shows supported evidence and a strictly valid report with one numeric part per issue", () => {
  const parts = [
    {part:1,section:'检查地点',heading:'检查地点',body:'检查地点为东侧通道。',figures:[]},
    {part:2,section:'检查数据',heading:'检查数据',body:'平均时长为 7 ms。',figures:[]},
  ];
  const evidence = [
    {id:'E1',text:'现场评估应写明检查地点。',role:'requirement'},
    {id:'E2',text:'原件仅限白天可进入的场景。'},
    {id:'E3',text:'平均时长为 70 ms。'},
    {id:'E4',text:'本示例面向运行日志。'},
    {id:'E5',text:'清单要求写明检查地点。'},
    {id:'E6',text:'第一个一级标题为检查地点。'},
  ];
  const [requirement, scope, example, checklist] = [evidence[0], evidence[1], evidence[3], evidence[4]];
  const coverageEvidence = [
    {id:'C1',source:requirement.id,kind:'requirement',excerpt:requirement.text,optional:false},
    {id:'C2',source:scope.id,kind:'scope',excerpt:scope.text,optional:false},
    {id:'C3',source:example.id,kind:'worked_example',excerpt:example.text,optional:true},
    {id:'C4',source:checklist.id,kind:'checklist',excerpt:checklist.text,optional:true,noteRequired:true},
  ];
  const template = [{id:'T1',title:'检查地点',level:1,source:'E6',origin:'source_excerpt'}];
  const diagnostics = [
    {field:'issues[0].part',problem:'invalid_part'},
    {field:'issues[0].area',problem:'invalid_area'},
    {field:'issues[0].anchor',problem:'missing_location'},
    {field:'coverage.C1.draft',problem:'not_in_substantive_draft'},
  ];
  const prompt = assistantWordReviewResponsePrompt(coverageEvidence, diagnostics, [1, 2]);
  assert.match(prompt, /本轮 "parts" 应为 \[1,2\]/);
  assert.match(prompt, /多段的意见分别登记/);
  assert.match(prompt, /无效 area.*scope、structure、evidence、quantitative、figures/);
  assert.match(prompt, /从实际要修改的同段选择 anchor/);
  assert.match(prompt, /除 template 外，选择有效正文或图注/);
  assert.match(prompt, /完整 body.*索引没有采到某行/);
  assert.match(prompt, /每个 C 项最多 16 个位置/);
  assert.match(prompt, /renderedDraft 来自已保存的 Word 本体/);
  assert.match(prompt, /仅当明确要求与实际测量冲突才登记版面或尺寸问题/);
  assert.match(prompt, /textCount.*"observed":1,"expected":2/);
  const locations = Array.from(assistantWordPartLocations(parts[0]), ({id,kind}) => [id,kind]);
  assert.deepEqual(locations, [['P1.0','heading'],['P1.1','heading'],['P1.2','body']]);
  const filtered = assistantWordSubstantiveLocations({...parts[0],body:'是\n---\n# 检查详情\n检查地点为东侧通道。'});
  assert.deepEqual(Array.from(filtered, ({id}) => id), ['P1.5']);
  const exampleJson = prompt.split('\n').find(line => line.startsWith('{"coverage":'));
  const report = JSON.parse(exampleJson);
  const parse = value => parseAssistantWordReview(JSON.stringify(value),parts,evidence,template,[],
    {instructions:'依据本次原件完成现场评估。',acceptance:'',coverageEvidence});
  const checked = parse(report);
  assert.deepEqual(Array.from(checked.issues, ({part,area,anchorRef}) => [part,area,anchorRef]),
    [[2,'quantitative','P2.2'],[2,'scope','P2.0']]);
  assert.deepEqual(Array.from(checked.issues, ({severity}) => severity), ['factual', 'factual']);
  assert.equal(checked.issues[0].evidenceRef,'E3');
  const issue = {...report.issues[0],observed:'7 ms',expected:'70 ms'};
  assert.equal(parse({...report,issues:[issue]}).issues[0].expected,'70 ms');
  assert.equal(parse({...report,issues:[{...issue,severity:'editorial'}]}).issues[0].severity,'factual');
  const style = {part:1, area:'structure', anchor:'P1.2', severity:'editorial', correction:'润色这句的衔接。'};
  assert.equal(parse({...report,issues:[style]}).issues[0].severity,'editorial');
  const required = { ...style, evidence:'E1', correction:'按任务要求列明检查地点。' };
  assert.equal(parse({...report,issues:[required]}).issues[0].severity,'required');
  for (const [badFields, field, problem] of [
    [{part:[1,2]},'issues[0].part','invalid_part'],
    [{area:'source_fidelity'},'issues[0].area','invalid_area'],
    [{severity:4},'issues[0].severity','invalid_severity'],
    [{anchor:undefined},'issues[0].anchor','missing_location'],
    [{anchor:'P1.2'},'issues[0].anchor','not_in_part'],
    [{observed:'11 ms'},'issues[0].observed','not_in_part'],
    [{expected:'700 ms'},'issues[0].expected','not_in_authorized_sources_or_draft'],
  ]) {
    assert.throws(() => parse({...report,issues:[{...issue,...badFields}]}), error =>
      error.diagnostics.some(item => item.field === field && item.problem === problem));
  }
  assert.throws(() => parse({...report,coverage:{...report.coverage,C1:'P1.0'}}), error =>
    error.diagnostics.some(item => item.field === 'coverage.C1.draft' && item.problem === 'not_in_substantive_draft' &&
      item.invalidLocation === 'P1.0' && item.availableLocations.includes('P1.2')));
});

test("mixed Word review repairs preserve other findings and validate the merged report again", () => {
  const lines = Array.from({length:10},(_,index)=>'Verified measurement from authorized observation '+(index+1)+'.');
  const parts = [{part:1,section:'Observation',heading:'Observation',body:lines.join('\n')+'\nMeasured duration 7 ms.',figures:[]}];
  const evidence = [{id:'E1',text:'Record the verified observations.',role:'requirement'},
    {id:'E2',text:'Measured duration 70 ms.',role:'original',source:'Measurement log',page:2},
    {id:'E3',text:'Measured duration 40 ms.',role:'worked_example'}];
  const coverageEvidence = [{id:'C1',source:'E1',kind:'requirement',excerpt:evidence[0].text,optional:false}];
  const report = {parts:[1],checks:{scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'No figures'},
    templateHeadings:[],issues:[],coverage:{C1:{draft:Array.from({length:7},(_,index)=>'P1.'+(index+2))}}};
  const parse = (text) => parseAssistantWordReview(text,parts,evidence,[],[],{instructions:'Report the observations.',acceptance:'',coverageEvidence});
  const validated = parse(JSON.stringify(report));
  assert.equal(validated.coverage[0].draft.length,7);
  const invalid = {...report,coverage:{C1:{draft:[...report.coverage.C1.draft,'P1.0']}}};
  let repair;
  assert.throws(() => parse(JSON.stringify(invalid)), error => {
    repair = error.reviewRepair;
    return error.diagnostics[0].invalidLocation === 'P1.0';
  });
  const repairPrompt=assistantWordReviewResponsePrompt(coverageEvidence,[],[1],repair.keys);
  assert.match(repairPrompt,/reviewFormatRetry.patchKeys/);
  assert.doesNotMatch(repairPrompt,/"parts" 应为/);
  assert.deepEqual(Array.from(repair.keys.coverage),['C1']);
  const merged = applyAssistantWordReviewRepair(JSON.stringify({coverage:report.coverage,issues:[],checks:{scope:'Unrequested rewrite'}}),repair);
  assert.deepEqual(JSON.parse(merged),report);
  assert.equal(parse(merged).coverage[0].draft.length,7);
  const validIssue={part:1,area:'evidence',anchor:'P1.2',correction:'Clarify the observation.'};
  const measurableIssue={part:1,area:'quantitative',anchor:'P1.12',evidence:'E2',observed:'7 ms',expected:'70 ms',correction:'Use the source measurement.'};
  const falseNumber={...measurableIssue,expected:'700 ms'};
  const mixed={...invalid,issues:[validIssue,{...validIssue,area:'factualAccuracy',anchor:'P2.2'},falseNumber]};
  assert.throws(() => parse(JSON.stringify(mixed)), error => {
    repair=error.reviewRepair;
    return ['invalid_area','not_in_part','not_in_authorized_sources_or_draft','not_in_substantive_draft']
      .every(problem=>error.diagnostics.some(item=>item.problem===problem));
  });
  assert.deepEqual(Array.from(repair.keys.issues),['1','2']);
  assert.deepEqual(Array.from(repair.keys.coverage),['C1']);
  assert.doesNotMatch(JSON.stringify(repair.previous.issues['2']), /"observed"|"expected"/);
  assert.throws(() => applyAssistantWordReviewRepair(JSON.stringify({coverage:report.coverage,issues:{2:measurableIssue}}),repair), /report_shape/);
  const validPatch={coverage:report.coverage,issues:{1:{...validIssue,anchor:'P1.3'},2:measurableIssue}};
  const correctedReport=applyAssistantWordReviewRepair(JSON.stringify(validPatch),repair);
  assert.deepEqual(JSON.parse(correctedReport).issues,[validIssue,validPatch.issues[1],measurableIssue]);
  const corrected=parse(correctedReport);
  assert.equal(corrected.issues[2].evidenceSource,'Measurement log · 2');
  assert.equal(corrected.issues[2].evidence,'Measured duration 70 ms.');
  const fullPatch={...report,issues:[{...validIssue,correction:'Unrequested rewrite.'},validPatch.issues[1],measurableIssue]};
  assert.deepEqual(JSON.parse(applyAssistantWordReviewRepair(JSON.stringify(fullPatch),repair)).issues,JSON.parse(correctedReport).issues);
  const compactBase={...report,issues:[validIssue,falseNumber]};
  assert.throws(()=>parse(JSON.stringify(compactBase)),error=>{
    const merged=applyAssistantWordReviewRepair(JSON.stringify({issues:[measurableIssue]}),error.reviewRepair);
    assert.deepEqual(JSON.parse(merged).issues,[validIssue,measurableIssue]);
    return parse(merged).issues.length===2;
  });
  assert.throws(()=>parse(JSON.stringify({...compactBase,issues:[{...validIssue,anchor:'P1.12'},falseNumber]})),error=>{
    assert.throws(()=>applyAssistantWordReviewRepair(JSON.stringify({issues:[measurableIssue]}),error.reviewRepair),
      patchError=>patchError.diagnostics[0].problem==='expected_review_patch_targets');
    return true;
  });
  assert.throws(()=>parse(applyAssistantWordReviewRepair(JSON.stringify({...validPatch,issues:{...validPatch.issues,2:falseNumber}}),repair)),
    error=>error.reviewRepair.keys.issues.length===1&&error.reviewRepair.keys.issues[0]==='2');
  assert.throws(()=>parse(applyAssistantWordReviewRepair(JSON.stringify({...validPatch,issues:{...validPatch.issues,2:{
    ...measurableIssue,evidence:'E3',expected:'40 ms',
  }}}),repair)),error=>error.diagnostics.some(({problem})=>problem==='reference_role_does_not_support_issue'));
  assert.throws(()=>parse(applyAssistantWordReviewRepair(JSON.stringify({...validPatch,issues:{...validPatch.issues,2:null}}),repair)),
    error=>error.reviewRepair.keys.issues[0]==='2');
  assert.throws(()=>parse(JSON.stringify({...report,checks:{...report.checks,quantitative:'Still needs to correct the duration.'},issues:[validIssue]})),
    error=>{
      const checkRepair=error.reviewRepair;
      assert.equal(checkRepair.previous.issues['1'].fromCheck,'quantitative');
      const merged=parse(applyAssistantWordReviewRepair(JSON.stringify({issues:{1:measurableIssue}}),checkRepair));
      return merged.issues.length===2&&merged.issues[1].evidenceRef==='E2';
    });
  const manyCoverage = Array.from({length:10},(_,index)=>({...coverageEvidence[0],id:'C'+(index+1)}));
  assert.throws(() => parseAssistantWordReview(JSON.stringify({...report,issues:[{...validIssue,anchor:'P2.2'}]}),parts,evidence,[],[],
    {instructions:'Report the observations.',acceptance:'',coverageEvidence:manyCoverage}), error =>
    error.diagnostics.length === 8 && error.reviewRepair.diagnostics.length===10 && error.reviewRepair.keys.issues[0]==='0');
  const overlong = lines[0] + ' unsupported detail'.repeat(10);
  assert.throws(() => parse(JSON.stringify({...report,coverage:{C1:{draft:[overlong]}}})), error => error.diagnostics[0].problem === 'not_in_substantive_draft');
  assert.throws(() => parse(JSON.stringify({...report,coverage:{C1:{draft:Array(17).fill('P1.2')}}})),
    error => error.diagnostics[0].problem === 'too_many_items');
});

test("coverage diagnostics map each required value to a numbered matching draft location", () => {
  const lines=Array.from({length:35},(_,index)=>'Review text for item '+index+'.');
  const build=()=>[{part:1,section:'Results',heading:'Results',body:lines.join('\n'),figures:[]}];
  const sampled=new Set(Array.from(assistantWordSubstantiveLocations(build()[0]),({text})=>text));
  const missed=lines.flatMap((line,index)=>sampled.has(line)?[]:[index]).slice(0,3);
  lines[missed[0]]='The first comparison was higher by 8.45 points.';
  lines[missed[1]]='The first comparison was higher by 11.26 points.';
  lines[missed[2]]='The second comparison rose by 1.62 points.';
  const parts=build();
  const source='The first comparison led by 8.45 and 11.26 points. The second comparison increased by 1.62 points.';
  const coverageEvidence=[
    {id:'C3',source:'E1',kind:'comparison',excerpt:source,optional:false,measurements:['8.45','11.26']},
    {id:'C5',source:'E1',kind:'comparison',excerpt:source,optional:false,measurements:['1.62']},
  ];
  const evidence=[{id:'E1',text:source,role:'original'}];
  const options=assistantWordCoverageLocations(coverageEvidence,parts);
  const coverage=Object.fromEntries(Object.entries(options).map(([key,groups])=>[key,Array.from(groups,({measurement,locations})=>{
    assert.ok(locations[0].text.includes(measurement));
    assert.ok(Number(locations[0].id.split('.')[1])>=18);
    return locations[0].id;
  })]));
  const checks={scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'Checked'};
  const report={parts:[1],checks,templateHeadings:[],issues:[],coverage:{C3:'P1.2',C5:'P1.2'}};
  const parse=text=>parseAssistantWordReview(text,parts,evidence,[],[],{instructions:'Review the comparison.',acceptance:'',coverageEvidence});
  assert.throws(()=>parse(JSON.stringify(report)),error=>{
    assert.deepEqual(JSON.parse(JSON.stringify(error.diagnostics.map(item=>item.measurementLocations.map(group=>group.measurement)))),
      [['8.45','11.26'],['1.62']]);
    const merged=applyAssistantWordReviewRepair(JSON.stringify({coverage,checks,parts:[1],issues:[]}),error.reviewRepair);
    return parse(merged).coverage.every(item=>item.disposition==='covered');
  });
});

test("a figure-only body cannot prove coverage, while a full caption keeps its own numbered location", () => {
  const caption='图 12 现场设备检查的布置';
  const parts=[{part:1,section:'附录',heading:caption,body:'图 12',figures:[{caption,nodes:['起点','结束']}]}];
  const body=assistantWordPartLocations(parts[0]).find(({kind})=>kind==='body');
  const locations=assistantWordSubstantiveLocations(parts[0]);
  assert.equal(locations.length,1);
  assert.equal(locations[0].kind,'figure_caption');
  assert.equal(locations[0].text,caption);
  const evidence=[{id:'E1',text:'提供现场设备检查的布置图。',role:'requirement'}];
  const candidate={id:'C1',source:'E1',kind:'requirement',excerpt:evidence[0].text,optional:false};
  const report={parts:[1],checks:{scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[]};
  const parse=draft=>parseAssistantWordReview(JSON.stringify({...report,coverage:{C1:draft}}),parts,evidence,[],[],
    {instructions:evidence[0].text,acceptance:'',coverageEvidence:[candidate]});
  assert.equal(parse(locations[0].id).coverage[0].disposition,'covered');
  for(const draft of ['P1.0',body.id,'图 12'])
    assert.throws(()=>parse(draft),error=>error.diagnostics[0].problem==='not_in_substantive_draft');
});

test("the first part has auditable document title evidence and a review objection needs a decision", () => {
  const title='Measured time in the whole facility';
  const body='Each completed check was recorded.';
  const doc={document:{title,sections:[{title:'Findings',group:'Findings',body}]},
    parts:[{sectionIndex:1,start:0,end:body.length,figures:[]}]};
  const parts=assistantWordReviewParts(doc), evidence=[{id:'E1',role:'original',text:'Checks cover the west unit.'}];
  const titleIssue={area:'scope',part:1,anchor:'P1.17',evidence:'E1',correction:'Limit the title to the west unit.'};
  const report={parts:[1],checks:{scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[titleIssue]};
  const objection={part:1,anchor:title,reason:'Recheck the stated title against the source scope.'};
  assert.equal(validateAssistantWordReviewObjections([objection],parts)[0].anchor,title);
  assert.throws(()=>validateAssistantWordReviewObjections([{...objection,anchor:'Invented quote'}],parts),/无法在指定段核实/);
  const initial=parseAssistantWordReview(JSON.stringify(report),parts,evidence,[]);
  assert.equal(initial.issues[0].evidenceRef,'E1');
  const context={instructions:'Report the checked units.',acceptance:'',coverageEvidence:[],
    reviewObjections:[{...objection,issues:initial.issues}]};
  const parse=value=>parseAssistantWordReview(JSON.stringify(value),parts,evidence,[],[],context);
  assert.throws(()=>parse(report),error=>error.diagnostics[0].problem==='missing_objection_decisions');
  const rejected={part:1,decision:'rejected',reason:'The authorized record limits the area to the west unit.'};
  assert.equal(parse({...report,issues:[],objectionDecisions:[rejected]}).issues[0].evidenceRef,'E1');
  assert.equal(parse({...report,issues:[],objectionDecisions:[{...rejected,decision:'accepted'}]}).issues.length,0);
  assert.throws(()=>parseAssistantWordReview(JSON.stringify({...report,issues:[],objectionDecisions:[rejected]}),parts,
    [{...evidence[0],text:'Checks cover the entire building.'}],[],[],context),
    error=>error.diagnostics[0].problem==='rejected_objection_missing_issue');
  assert.equal(parse({...report,objectionDecisions:[rejected]}).objectionDecisions[0].decision,'rejected');
});

test('review verifies exact Word punctuation and retains a separate title finding during repair', () => {
  const title='West unit safety checks';
  const namedHeading='Safety checks for the entire facility';
  const body='设备已核对；记录完整。';
  const checks={scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',
    figures:'实际分页和图像尺寸未测量，已核对嵌入图注与显式分页标记。'};
  const parts=[{part:1,documentTitle:title,section:'Record',heading:namedHeading,body,figures:[]}];
  const original=[{id:'E1',role:'instructions',text:'每个检查条目只使用一个句号。'}];
  const heading=assistantWordPartLocations(parts[0]).find(({text})=>text===namedHeading).id;
  const paragraph=assistantWordPartLocations(parts[0]).find(({text})=>text===body).id;
  const titleIssue={part:1,area:'structure',anchor:heading,evidence:'P1.17',correction:'Align the full title in this heading with the title page.'};
  const punctuation={part:1,area:'structure',anchor:paragraph,evidence:'E1',correction:'本条目有两个句号，应改为一个。'};
  const report={parts:[1],checks,templateHeadings:[],issues:[titleIssue]};
  const paragraphs=[title,namedHeading,body];
  const punctuationCounts=assistantWordPunctuationCounts(paragraphs);
  assert.deepEqual(JSON.parse(JSON.stringify(punctuationCounts.at(-1))),{'；':1,'。':1});
  const context={instructions:'Report the scoped checks.',acceptance:'',coverageEvidence:[],renderedDraft:{paragraphs,punctuationCounts}};
  const parse=(value)=>parseAssistantWordReview(typeof value==='string'?value:JSON.stringify(value),parts,original,[],[],context);
  assert.equal(parse(report).issues[0].evidence,title);
  assert.throws(()=>parse({...report,issues:[titleIssue,punctuation]}),
    error=>error.diagnostics.some(({problem})=>problem==='missing_text_count'));
  assert.deepEqual(Array.from(parse({...report,issues:[titleIssue,{...punctuation,textCount:{paragraph:3,token:'。',observed:2,expected:1}}]}).issues,
    ({evidenceRef})=>evidenceRef),['P1.17']);
  assert.throws(()=>parse({...report,issues:[titleIssue,{...punctuation,textCount:{quote:body,token:'。',observed:2,expected:0}}]}),error=>{
    assert.deepEqual(JSON.parse(JSON.stringify(error.diagnostics[0])),
      {field:'issues[1].textCount',problem:'incorrect_text_count',expected:1,received:2});
    const merged=applyAssistantWordReviewRepair(JSON.stringify({issues:{1:{withdraw:'Word 原样条目仅含一个句号，符合要求。'}}}),error.reviewRepair);
    assert.equal(parse(merged).issues.length,1);
    assert.equal(parse(merged).issues[0].evidenceRef,'P1.17');
    assert.equal(error.partialReport.partial,true);
    assert.deepEqual(Array.from(error.partialReport.issues,({evidenceRef})=>evidenceRef),['P1.17']);
    return true;
  });
  assert.throws(()=>parse({...report,issues:[{...punctuation,textCount:{quote:'记录完整。',token:'。',observed:2,expected:1}}]}),
    error=>error.diagnostics[0].problem==='quoted_count_scope_not_found');
  const actualMismatch={...punctuation,correction:'此条目只有一个句号，模板要求两个。',
    textCount:{quote:body,token:'。',observed:1,expected:2}};
  const numericRequirement=[{id:'E1',role:'instructions',text:'每个检查条目必须使用两个句号。'}];
  const [punctuationIssue] = parseAssistantWordReview(JSON.stringify({...report,issues:[actualMismatch]}),parts,numericRequirement,[],[],context).issues;
  assert.equal(punctuationIssue.textCount.observed,1);
  assert.equal(punctuationIssue.severity,'editorial');
  const caption='图 1 检查记录布置';
  const withDiagram=[{...parts[0],figures:[{caption,nodes:['核对设备','记录结果']}]}];
  const layoutReport={...report,issues:[{part:1,area:'figures',anchor:caption,correction:'图 1 的宽度超过模板要求。'}]};
  assert.throws(()=>parseAssistantWordReview(JSON.stringify(layoutReport),withDiagram,original,[],[],context),
    error=>error.diagnostics[0].problem==='layout_evidence_unavailable');
});

test('review counts one numbered entry across the actual Word paragraphs in its authorized section', () => {
  const paragraphs=['1.登记设备。','核对位置。','提交记录。','2.确认签名。','1.附录说明。','文档更新。'];
  const parts=[{part:1,section:'检查条目',heading:'现场检查',body:paragraphs.slice(0,4).join('\n'),figures:[]},
    {part:2,section:'附录',heading:'附录',body:paragraphs.slice(4).join('\n'),figures:[]}];
  const source={id:'E1',role:'checklist',source:'现场检查写作规则',
    text:'每个检查项中要有且仅有1个句号，不能少句号或多句号，且句号仅能出现在每个检查条目的末尾。'};
  const report={parts:[1,2],checks:{scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[],coverage:{}};
  const parse=(current, sources=[source], actualParts=parts)=>parseAssistantWordReview(JSON.stringify(report),actualParts,sources,[],[],
    {instructions:'交付现场检查记录。',acceptance:'',coverageEvidence:[],renderedDraft:{paragraphs:current,
      paragraphSections:[0,0,0,0,1,1],sectionHeaders:['检查条目','附录']}});
  const issues=parse(paragraphs).issues;
  assert.deepEqual(Array.from(issues,({part,evidenceRef})=>[part,evidenceRef]),[[1,'E1']]);
  assert.equal(issues[0].severity,'editorial');
  assert.match(issues[0].correction,/编号 1.*第 1 至 3 段，合计 3 个句号.*恰好 1 个句号/);
  assert.equal(parse(paragraphs,[{...source,role:'worked_example'}]).issues.length,0);
  assert.equal(parse(paragraphs,[{...source,text:'建议每个检查项使用一个句号。'}]).issues.length,0);
  const fixed=['1.登记设备；','核对位置；',...paragraphs.slice(2)];
  assert.equal(parse(fixed,[source],[{...parts[0],body:fixed.slice(0,4).join('\n')},parts[1]]).issues.length,0);
});

test('numbered Word facts dismiss false findings, coverage corrections and carried objections while keeping a separate substantive issue', () => {
  const section='现场检验条目';
  const paragraphs=Array.from({length:12},(_,index)=>`${index+1}.核验设备并记录结果。`);
  const parts=[{part:1,section,heading:section,body:paragraphs.join('\n'),figures:[]}];
  const evidence=[{id:'E1',role:'checklist',text:'每个检验项中要有且仅有1个句号，且句号仅能出现在每个检验条目的末尾。'},
    {id:'E2',role:'requirement',text:'现场检验条目的编号须从1至12连续编号。'},
    {id:'E3',role:'original',text:'每条须说明仪器检查的引用基础。'}];
  const anchor=assistantWordPartLocations(parts[0]).find(({kind})=>kind==='body').id;
  const ordinal={area:'structure',part:1,anchor,evidence:'E2',correction:'检验条目序号缺4、7、10，应补齐第4、7、10项并按1至12连续编号。'};
  const punctuation={area:'structure',part:1,anchor,evidence:'E1',correction:'检验条目1、3、4、5、7的内部句号数超过末尾一项的允许值。'};
  const mixed={...ordinal,evidence:'E3',correction:'检验条目序号缺4、7、10，并补充第1项的引用基础。'};
  const secondMixed={...ordinal,evidence:'E3',correction:'检验条目序号缺4、7、10并补充对比实验。'};
  const attemptedObjection={part:1,anchor:paragraphs[0],reason:'保存的 Word 内有所有编号，条目各保留一个句号。',issues:[ordinal,punctuation]};
  const report={parts:[1],checks:{scope:'Checked',structure:ordinal.correction,evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[ordinal,punctuation,mixed,secondMixed],coverage:{C1:{part:1,correction:ordinal.correction},C2:{part:1,correction:punctuation.correction}},
    objectionDecisions:[{part:1,decision:'rejected',reason:'仍认为序号有缺失，需要重新核对。'}]};
  const context={instructions:'交付检验记录。',acceptance:'',renderedDraft:{paragraphs,paragraphSections:paragraphs.map(()=>0),sectionHeaders:[section]},
    coverageEvidence:[{id:'C1',kind:'requirement',source:'E2',excerpt:evidence[1].text,optional:false},
      {id:'C2',kind:'checklist',source:'E1',excerpt:evidence[0].text,optional:false}],reviewObjections:[attemptedObjection]};
  const result=parseAssistantWordReview(JSON.stringify(report),parts,evidence,[],[],context);
  assert.deepEqual(Array.from(result.issues,({correction})=>correction),[mixed.correction,secondMixed.correction]);
  assert.deepEqual(Array.from(result.coverage,({disposition})=>disposition),['covered','covered']);
  assert.equal(result.objectionDecisions[0].decision,'accepted');
  const incomplete={...report,issues:[],coverage:{C1:report.coverage.C1}};
  assert.throws(()=>parseAssistantWordReview(JSON.stringify(incomplete),parts,evidence,[],[],context),
    error=>error.diagnostics.some(item=>item.field==='coverage.C2'));
});

test('Word paragraph facts dismiss a false standalone-heading finding while keeping a missing heading, style, order and content findings', () => {
  const title='Field Inspection Report', section='Inspection Record';
  const paragraphs=[title,'Method','The crew inspected devices.','Results','The crew recorded each observation.'];
  const parts=[{part:1,documentTitle:title,section,heading:section,body:paragraphs.join('\n'),figures:[]}];
  const evidence=[{id:'E1',role:'template',text:'The approved template has an inspection title, method, results, and approval.'}];
  const issue=(correction)=>({area:'structure',part:1,anchor:'P1.0',evidence:'E1',correction});
  const falseTitle=issue('按模板在“Inspection Record”栏目后先单列“Field Inspection Report”作为标题，其下依次单列“Method”“Results”两个独立子标题，并将现有正文分别归入对应标题之下。');
  const substantive=[issue('“Method”“Approval”均应设为独立标题段落。'),issue('“Method”应单列作为标题，并增补关于检查条件的论述。'),
    issue('“Method”须加粗并设为独立标题段落。'),issue('请依次单列“Results”“Method”两个独立标题段。'),
    issue('Method 和 Approval 均缺少独立标题。')];
  const report={parts:[1],checks:{scope:'Checked',structure:falseTitle.correction,evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[falseTitle,...substantive],coverage:{}};
  const context={instructions:'Submit the inspection record.',acceptance:'',coverageEvidence:[],renderedDraft:{paragraphs,
    paragraphSections:paragraphs.map(()=>0),sectionHeaders:[section],template:{headings:['Method','Results','Approval'].map(text=>({section:0,text}))}}};
  const parse=(value,run=context)=>parseAssistantWordReview(JSON.stringify(value),parts,evidence,[],[],run);
  assert.deepEqual(Array.from(parse(report).issues,({correction})=>correction),substantive.map(({correction})=>correction));
  assert.equal(parse({...report,issues:[falseTitle]}).issues.length,0);
  const preface=['Draft metadata precedes the title.',...paragraphs];
  assert.equal(parse({...report,issues:[falseTitle]},{...context,renderedDraft:{...context.renderedDraft,paragraphs:preface,
    paragraphSections:preface.map(()=>0)}}).issues.length,1);
});

test('figure-number-only coverage offers substantive body references for repair', () => {
  const parts=[{part:1,section:'Method',heading:'Method',body:'The layout shows the sequence for checking each device.',figures:[]},
    {part:2,section:'Diagrams',heading:'Diagrams',body:'图 1',figures:[{caption:'图 1',nodes:['Inspect','Record']}]}];
  const bare=assistantWordPartLocations(parts[1]).find(({kind})=>kind==='body').id;
  const witness=assistantWordPartLocations(parts[0]).find(({kind})=>kind==='body').id;
  const text='Describe the sequence for checking each device.';
  const evidence=[{id:'E1',role:'requirement',text}];
  const context={instructions:text,acceptance:'',coverageEvidence:[{id:'C1',source:'E1',kind:'requirement',excerpt:text,optional:false}]};
  const report={parts:[1,2],checks:{scope:'Checked',structure:'Checked',evidence:'Checked',quantitative:'Checked',figures:'Checked'},
    templateHeadings:[],issues:[],coverage:{C1:bare}};
  const parse=(value)=>parseAssistantWordReview(JSON.stringify(value),parts,evidence,[],[],context);
  assert.throws(()=>parse(report),error=>error.diagnostics[0].problem==='not_in_substantive_draft' &&
    error.diagnostics[0].availableLocations.includes(witness));
  assert.equal(parse({...report,coverage:{C1:witness}}).coverage[0].disposition,'covered');
});

test('Word review uses actual figure captions and requires gallery reuse when the task calls for it', () => {
  const figures=[{caption:'Figure 1 Summary diagram',nodes:['Inspect','Confirm'],sectionIndex:1},
    {caption:'Figure 2 Procedure diagram',nodes:['Review','Record'],sectionIndex:2}];
  const draft={document:{title:'Safety check',sections:[{title:'Summary',group:'Summary',body:''},
    {title:'Figure 2',group:'Figure plates',body:''}],figures},parts:[{sectionIndex:1,start:0,end:0,figures:[1]},
      {sectionIndex:2,start:0,end:0,figures:[2]}]};
  const parts=assistantWordReviewParts(parseAssistantWordReviewInput(draft));
  const report={parts:figures.map(({caption},index)=>({part:index+1,anchor:caption})),templateHeadings:[],issues:[],
    checks:Object.fromEntries(['scope','structure','evidence','quantitative','figures'].map(area=>[area,'Checked']))};
  const review=(instructions,issues=[])=>parseAssistantWordReview(JSON.stringify({...report,issues}),parts,[],[],[],
    {instructions,acceptance:'',coverageEvidence:[],renderedDraft:{paragraphs:figures.map(({caption})=>caption)}});
  assert.equal(review('Summarize the verified procedures.').issues.length,0);
  assert.match(review('Repeat all figures in the figure gallery.').issues[0].correction,/补齐 1 号图.*addFigures/);
  assert.throws(()=>review('Check the placements.',[{part:2,area:'figures',anchor:figures[1].caption,
    correction:'图2 当前未单独成页，请重新排版。'}]),error=>error.diagnostics.some(({problem})=>problem==='layout_evidence_unavailable'));
  assert.throws(()=>assistantWordReviewParts(parseAssistantWordReviewInput({...draft,parts:[{...draft.parts[0],figures:[]},draft.parts[1]]})),
    /requires prose or a placed figure/);
});

test('Word audit accepts a long part and its rendered paragraph while enforcing the document budget', () => {
  const body='已核验'+'甲'.repeat(8230)+'。';
  const first={title:'Findings',group:'Findings',body};
  const draft={document:{title:'Inspection record',sections:[first]},parts:[{sectionIndex:1,start:0,end:body.length,figures:[]}]};
  const parts=assistantWordReviewParts(parseAssistantWordReviewInput(draft));
  assert.equal(parts[0].body,body);
  assert.throws(()=>parseAssistantWordReviewInput({...draft,document:{...draft.document,
    sections:[first,{title:'Second',group:'Second',body:'乙'.repeat(11_767)}]}}), /Invalid review document/);
  const checks=Object.fromEntries(['scope','structure','evidence','quantitative','figures'].map(area=>[area,'Checked']));
  const report={parts:[1],checks,templateHeadings:[],issues:[{part:1,area:'structure',anchor:'已核验甲甲甲甲',evidence:'E1',
    correction:'该段应依据规定保留两个句号。',textCount:{paragraph:1,token:'。',observed:1,expected:2}}]};
  const evidence=[{id:'E1',role:'instructions',text:'本段应使用两个句号。'}];
  const reviewed=parseAssistantWordReview(JSON.stringify(report),parts,evidence,[],[],
    {instructions:'按已确认体例写成稿。',acceptance:'',coverageEvidence:[],renderedDraft:{paragraphs:[body]}});
  assert.equal(reviewed.issues[0].textCount.observed,1);
});

const task = {
  kind: "personal",
  taskId: "task_fixture",
  title: "Synthetic task",
  goal: "Fixture goal",
  version: 2,
};

const documentRequest = "帮我建个文档修改任务";
const documentTask = {
  id: "document_task", title: "文档修改", goal: documentRequest,
  owner: { contactId: "owner_contact" }, turnId: null,
  conversationId: "assistant_chat", sourceConversationId: "assistant_chat", sourceMessageId: "instruction",
  fileDeliverySupported: true, allowedActions: ["submit", "cancel"],
};
const instruction = {
  withdrawn: false, message: {
    id: "instruction", conversationId: "assistant_chat",
    origin: "human", senderContactId: "owner_contact", text: documentRequest,
  },
};
const copiedFile = { filename: "原始文稿.pdf", localName: "original.pdf" };
const documentWorkspace = {
  binding: {
    kind: "personal", taskId: "document_task", sessionId: "acceptcat-document-session",
    sources: [{ kind: "chat", ...copiedFile }, { kind: "chat", filename: "Removed.pdf", localName: "removed.pdf" }],
  },
  phase: "ready", events: [], hasMore: false,
  files: [{ name: "original.pdf" }, { name: "other.pdf" }],
};

test("assistant document handoff uses the exact owner request and present task copies only", () => {
  const draft = assistantDocumentComposer(documentTask, documentWorkspace, instruction);
  assert.equal(draft.draft, documentRequest);
  assert.equal(JSON.stringify(draft.files), JSON.stringify([copiedFile]));
  assert.equal(assistantDocumentComposer(documentTask, { ...documentWorkspace, files: [] }, instruction).files.length, 0);
  for (const task of [
    { ...documentTask, sourceConversationId: null },
    { ...documentTask, allowedActions: ["review"] },
    { ...documentTask, allowedActions: ["submit", "run"] },
    { ...documentTask, workbenchJob: {} },
    { ...documentTask, result: { changesRequested: true } },
    { ...documentTask, title: "论文写作" },
  ]) assert.equal(assistantDocumentComposer(task, documentWorkspace, instruction), undefined);
  for (const details of [
    { ...instruction, withdrawn: true },
    { ...instruction, message: { ...instruction.message, senderContactId: "other_contact" } },
    { ...instruction, message: { ...instruction.message, text: "different text" } },
  ]) assert.equal(assistantDocumentComposer(documentTask, documentWorkspace, details), undefined);
  assert.equal(assistantDocumentComposer(documentTask, { ...documentWorkspace, phase: "finished" }, instruction).draft, undefined);
  const draftAfterUserEdit = text => assistantDocumentComposer(documentTask, {
    ...documentWorkspace, binding: { ...documentWorkspace.binding, assistantComposerDraft: { text, changedAt: 10 } },
  }, instruction).draft;
  assert.equal(draftAfterUserEdit("修改后的要求"), "修改后的要求");
  assert.equal(draftAfterUserEdit(""), "");
  const afterSend = changedAt => assistantDocumentComposer(documentTask, {
    ...documentWorkspace, phase: "finished",
    binding: { ...documentWorkspace.binding, assistantComposerDraft: { text: documentRequest, changedAt } },
    events: [{ type: "user/message", time: 20, data: { content: [{ type: "text", text: documentRequest }] } }],
  }, instruction).draft;
  assert.equal(afterSend(10), "", "the recorded send wins if it precedes saving the cleared draft");
  assert.equal(afterSend(30), documentRequest, "a later edit can intentionally repeat the same text");
});

test("named workbench handoffs retain prior instructions with the verified current owner request", () => {
  const text = "弄到工作台里面去";
  const goal = `首页标题改为「研究进展」。\n\n我想在工作台做一个网页修改\n\n${text}`;
  const details = { ...instruction, message: { ...instruction.message, text } };
  const webpage = { ...documentTask, title: "网页修改 · 组会网页.html", goal };
  const file = { ...documentTask, title: "文件处理 · 组会稿.md", goal: text };
  assert.equal(assistantDocumentComposer(webpage, documentWorkspace, details).draft, goal);
  assert.equal(assistantDocumentComposer(file, documentWorkspace, details).draft, text);
  for (const task of [
    { ...webpage, title: "文档修改" },
    { ...webpage, title: "网页修改 · " },
    { ...webpage, title: "网页修改 ·    " },
    { ...webpage, title: "网页修改 · ../组会网页.html" },
    { ...webpage, title: "查看网页修改 · 组会网页.html" },
    { ...webpage, goal: `研究进展。${text}` },
    { ...webpage, goal: `${goal}\n\n研究进展。` },
    { ...webpage, allowedActions: ["run", "submit"] },
  ]) assert.equal(assistantDocumentComposer(task, documentWorkspace, details), undefined);
  for (const other of [
    { ...details, withdrawn: true },
    { ...details, message: { ...details.message, id: "other-instruction" } },
    { ...details, message: { ...details.message, conversationId: "other-chat" } },
    { ...details, message: { ...details.message, senderContactId: "other_contact" } },
    { ...details, message: { ...details.message, origin: "model" } },
    { ...details, message: { ...details.message, text: "到工作台里面去" } },
  ]) assert.equal(assistantDocumentComposer(webpage, documentWorkspace, other), undefined);
});

test("the pinned DSH client binds the draft and original list to the exact editable composer without submitting", async () => {
  const bindings = new Map(), opened = [], writes = [], seeded = [], slots = new Map(), effects = [];
  const window = new EventTarget();
  window.__DSH_ASSISTANT_COMPOSER__ = { saveDraft: async (...args) => writes.push(args) };
  function bindingFor(id) {
    const state = { draft: "" }, observers = new Set();
    const ctx = { id }, binding = { ctx, state, change(text) { state.draft = text; observers.forEach(listener => listener()); } };
    binding.input = { state: {
      getSnapshot: () => state,
      subscribe: (listener) => { observers.add(listener); return () => observers.delete(listener); },
    } };
    bindings.set(id, binding);
    return binding;
  }
  const document = bindingFor("acceptcat-document-session"), other = bindingFor("acceptcat-other-session");
  const ctx = {
    effect: (fn) => effects.push(fn()),
    slots: { inject: (name, fn) => slots.set(name, fn()), register: (_opts, render) => render },
    layout: {},
    sessions: {
      refresh: async () => {},
      list: { getSnapshot: () => ({ byId: Object.fromEntries([...bindings.keys()].map(id => [
        id, { retainedBy: { mainView: Number(opened.at(-1) === id) } },
      ])) }) },
      binding: id => bindings.get(id),
    },
    uiWorkspace: { openSession: id => opened.push(id) },
    conversation: { input: {
      requestDraftInitialization(binding, options) {
        seeded.push(binding.ctx.id);
        assert.equal(options.whenDraftExists, "keep");
        if (!binding.state.draft) binding.change(options.prompt);
      },
      for: ctx => bindings.get(ctx.id).input,
    } },
  };
  const load = (id) => id === "react" ? { useSyncExternalStore: (_subscribe, get) => get() }
    : { jsx: (tag, props) => ({ tag, props }) };
  window.__ModuleLoader__ = { load: ({ factory }) => factory(load).apply(ctx) };
  vm.runInNewContext(buildNativeTaskContextClient(""), {
    window, Event, CustomEvent, queueMicrotask, setTimeout,
  });
  let nonce = 0;
  function open(sessionId, composer) {
    return new Promise((resolve, reject) => {
      const value = ++nonce;
      const opened = ({ detail }) => {
        if (detail.nonce !== value) return;
        window.removeEventListener("acceptcat-task-opened", opened);
        if (detail.error) reject(Error(detail.error));
        else resolve(detail.sessionId);
      };
      window.addEventListener("acceptcat-task-opened", opened);
      window.dispatchEvent(new CustomEvent("acceptcat-open-task", { detail: { sessionId, nonce: value, composer } }));
    });
  }
  const render = slots.get("conversation.input.dock");
  const sessionId = document.ctx.id;
  assert.equal(await open(sessionId, { draft: documentRequest, files: [], token: "document_1" }), sessionId);
  assert.equal(document.state.draft, documentRequest);
  assert.equal(render({ sessionId }).props.children.props.children, "工作区暂无已带入的原件");
  assert.equal(render({ sessionId: other.ctx.id }), null);
  window.dispatchEvent(new CustomEvent("dsh-assistant-composer-files", {
    detail: { sessionId, token: "document_1", files: [copiedFile] },
  }));
  assert.equal(render({ sessionId }).props.children[1].props.children, copiedFile.filename);
  document.change("用户修改后的要求");
  await open(other.ctx.id);
  assert.equal(other.state.draft, "");
  await open(sessionId, { draft: documentRequest, files: [copiedFile], token: "document_2" });
  assert.equal(document.state.draft, "用户修改后的要求");
  document.change("");
  await open(sessionId, { draft: documentRequest, files: [copiedFile], token: "document_3" });
  assert.equal(document.state.draft, "");
  assert.deepEqual(seeded, [sessionId]);
  assert.ok(writes.some(([id, token, rev, text]) => id === sessionId && token === "document_1" && rev === 2 && text === "用户修改后的要求"));
  assert.ok(writes.some(([id, token, _rev, text]) => id === sessionId && token === "document_3" && text === ""));
  window.dispatchEvent(new CustomEvent("dsh-assistant-composer-clear", {
    detail: { sessionId, token: "document_3" },
  }));
  assert.equal(render({ sessionId }), null);
  const oldWrites = writes.length;
  document.change("不再写入以前的草稿");
  assert.equal(writes.length, oldWrites);
  effects.forEach(cleanup => cleanup?.());
});

test('the native task plugin denies arbitrary tools in managed jobs and only exposes the scoped writer and sources', async () => {
  const events = new Map(), registered = new Map(), requests = [], cleanup = [], masks = [], roots = [];
  let guard, taskContext, workflowContext, reviewCalls=0, timeoutContextOnce=false, reviewOverride, physicalTemplateScope, pagedMaterials;
  const ctx = {
    tools: {
      guard: callback => { guard = callback; return () => {}; },
      register: definition => { registered.set(definition.name, definition); return () => {}; },
    },
    systemPrompt: { context: value => { if (value.name === 'acceptcat:task-context') taskContext=value; else workflowContext=value; return () => {}; } },
    inject: (_services, apply) => apply(ctx),
    effect: apply => cleanup.push(apply()),
    on: (name, callback) => events.set(name, callback),
  };
  const fetch = async (url, request) => {
    const body = JSON.parse(request.body);
    requests.push({ url, body });
    if(timeoutContextOnce && url.endsWith('task-context') && body.stagedWordContinuation){
      timeoutContextOnce=false;
      throw new DOMException('The operation was aborted due to timeout', 'TimeoutError');
    }
    return { ok: true, json: async () => url.endsWith('task-context')
      ? { workbenchFormat: body.sessionId.startsWith('acceptcat-job-html-') ? 'html' : 'docx',
        ...(body.sessionId==='acceptcat-job-pdf-fixture'?{stagedWord:true,content:'Synthetic scoped guidance'}:{}),
        ...(body.sessionId==='acceptcat-job-fixture'?{content:'{"learnedGuidance":[{"title":"Synthetic writing conventions"}]}'}:{}) }
      : url.endsWith('task-sources') && pagedMaterials ? pagedMaterials : url.endsWith('task-sources') ? {files:[],
        ...(body.sessionId==='acceptcat-job-pdf-fixture'&&physicalTemplateScope==='unavailable'
          ? {templateOriginalStatus:'unavailable',templateOriginalMessage:'本机无法读取已授权模板原件'} : {}),
        ...(body.sessionId==='acceptcat-job-pdf-fixture'&&physicalTemplateScope==='attached'
          ? {templateSections:['Observations','Findings']} : {}),
        learnedGuidance:body.sessionId==='acceptcat-job-pdf-fixture'
        ? [{title:'Synthetic template',sourceRole:'template',guidelines:['将“Summary”和“Evidence”分别列为两个独立部分。', '用准确单位。'],
          references:[{summary:'「Summary → Measurement → Evidence → Sign-off。」',
            sources:[{sourceRole:'template',excerpt:'# Summary\n# Evidence\n## Measurement'},
              ...(physicalTemplateScope==='attached'?[{sourceRole:'template',excerpt:'Protocol scope\n## Boundaries\n## Outcomes'},
                {sourceRole:'worked_example',excerpt:'Unverified outcome label'}]:[])]}],
          ...(physicalTemplateScope ? {wordSectionHeaders:['Summary','Evidence','Sign-off'],
            ...(['whole','attached'].includes(physicalTemplateScope) ? {wordSectionHeadersRequired:true} : {})} : {})}]
        : [{title:'Synthetic writing conventions'}]} : url.endsWith('task-review')
        ? reviewOverride ? reviewOverride(body) : ++reviewCalls===1
          ? {status:'revise',issues:[{part:3,area:'quantitative',anchor:'7 ms',evidence:'70 ms',correction:'Use the source value.'}]}
          : {status:'pass'} : {} };
  };
  const code = nativeTaskContextPlugin.replace(/export (const|function)/g, '$1');
  vm.runInNewContext(code + "\napply(ctx,{baseURL:'http://test'});", { ctx, fetch, process, AbortSignal, setTimeout, clearTimeout });
  const scopedTools = { restrict: mask => masks.push(mask), setRoot: root => roots.push(root) };
  const agent = { session: { id: 'acceptcat-job-fixture' }, ctx: { tools: scopedTools } };
  const html = { session: { id: 'acceptcat-job-html-fixture' }, ctx: { tools: scopedTools } };
  try {
    assert.ok(guard({ agent, name: 'acceptcat_workbench_write' }));
    await events.get('agent/created')({ agent });
    await events.get('agent/created')({ agent: html });
    assert.deepEqual(Array.from(masks[0].allow), ['acceptcat_workbench_sources', 'acceptcat_workbench_write']);
    assert.deepEqual(Array.from(masks[1].allow), ['acceptcat_workbench_sources', 'acceptcat_workbench_edit']);
    const agentOwned = { name: 'cua_run_code' };
    for (const root of roots) root.include({ get: name => name === agentOwned.name ? agentOwned : registered.get(name) });
    assert.deepEqual(Array.from(roots[0].getAll(agent), tool => tool.name), Array.from(masks[0].allow));
    assert.deepEqual(Array.from(roots[1].getAll(html), tool => tool.name), Array.from(masks[1].allow));
    assert.equal(roots[0].get(agentOwned.name, agent), undefined);
    await events.get('agent/created')({ agent: { session: { id: 'manual-session' }, ctx: { tools: scopedTools } } });
    assert.equal(masks.length, 2);
    assert.equal(roots.length, 2);
    await events.get('agent/pre-step')({ agent }, async () => {});
    await events.get('agent/pre-step')({ agent: html }, async () => {});
    for (const name of ['bash', 'pwsh', 'read', 'write', 'fetch', 'run_code', 'research_artifact_read', 'spawn_agent', 'subagent'])
      assert.ok(guard({ agent, name }));
    assert.equal(guard({ agent, name: 'acceptcat_workbench_write' }), undefined);
    assert.equal(guard({ agent: html, name: 'acceptcat_workbench_edit' }), undefined);
    assert.ok(guard({ agent: html, name: 'acceptcat_workbench_write' }));
    assert.ok(guard({ agent: { session: { id: 'manual-session' } }, name: 'acceptcat_workbench_write' }));
    assert.match(taskContext.text({scope:agent}),/Synthetic writing conventions/);
    assert.equal(taskContext.text({scope:html}),'');
    assert.equal(workflowContext.text({scope:agent}),'');
    assert.match(workflowContext.text({scope:{session:{id:'manual-session'}}}), /支持 PDF 的读取方式/);
    const signal = new AbortController().signal;
    const materials = await registered.get('acceptcat_workbench_sources').execute({}, {agent,signal});
    assert.deepEqual(JSON.parse(materials),{files:[],learnedGuidance:[{title:'Synthetic writing conventions'}]});
    await registered.get('acceptcat_workbench_write').execute({ title: 'Synthetic' }, { agent, signal });
    assert.deepEqual(requests.at(-1).body, { sessionId: agent.session.id, document: { title: 'Synthetic' } });
    const finish = (subject, kind) => events.get('agent/request-finish')({ agent: subject, reason: { kind }, signal }, () => undefined);
    assert.equal(finish(agent, 'stop'), undefined);
    assert.equal(finish(html, 'max-tokens'), undefined);
    assert.equal(finish({ session: { id: 'manual-session' } }, 'max-tokens'), undefined);
    const recovery = finish(agent, 'max-tokens');
    assert.equal(recovery.kind, 'retry');
    recovery.beforeResend();
    assert.match(taskContext.text({ scope: agent }), /生成达到输出上限/);
    assert.equal(finish(agent, 'max-tokens'), undefined);
    const beforeDraft = requests.length;
    const writeDraft = wordDraft => registered.get('acceptcat_workbench_write').execute({ wordDraft }, { agent, signal });
    await writeDraft({ action: 'start', title: 'Synthetic sections', partCount: 3, headings: ['First', '', 'Last'] });
    await writeDraft({ action: 'append', part: 2, body: 'Second paragraph' });
    await assert.rejects(writeDraft({ action: 'finish' }), /所有段落/);
    await assert.rejects(registered.get('acceptcat_workbench_write').execute({ title: 'Early output' }, { agent, signal }), /已有分段稿/);
    assert.equal(requests.length, beforeDraft);
    await writeDraft({ action: 'append', part: 1, body: 'First paragraph' });
    await writeDraft({ action: 'append', part: 3, body: 'Final paragraph' });
    await writeDraft({ action: 'finish' });
    await writeDraft({ action: 'finish' });
    assert.equal(requests.length, beforeDraft + 1);
    assert.deepEqual(requests.at(-1).body, { sessionId: agent.session.id, document: {
      title: 'Synthetic sections', sections: [
        { title: 'First', body: 'First paragraph\nSecond paragraph' }, { title: 'Last', body: 'Final paragraph' },
      ],
    } });
    events.get('session/event')(agent.session,{type:'turn/end'});
    assert.equal(taskContext.text({scope:agent}),'');
    await assert.rejects(writeDraft({ action: 'finish' }), /仅用于 Word/);

    const pdf = { session: { id: 'acceptcat-job-pdf-fixture' }, ctx: { tools: scopedTools } };
    const writePdfWord = value => registered.get('acceptcat_workbench_write').execute(value, { agent: pdf, signal });
    await events.get('agent/pre-step')({ agent: pdf }, async () => {});
    assert.match(taskContext.text({ scope: pdf }), /只调用 acceptcat_workbench_sources/);
    await assert.rejects(writePdfWord({ wordDraft: { action: 'start', title: 'Synthetic', partCount: 2 } }), /先用 acceptcat_workbench_sources/);
    const original = { sections: [{ text: 'Use exec_command' }], contexts: ['scoped trusted state'], variables: {} };
    const assembled = await events.get('system-prompt/assemble')(original, { scope: pdf }, async () => original);
    assert.equal(assembled.contexts, original.contexts);
    assert.match(assembled.sections[0].text, /只使用当前原生工具/);
    assert.doesNotMatch(assembled.sections[0].text, /exec_command/);
    assert.equal(await events.get('system-prompt/assemble')(original, { scope: html }, async () => original), original);
    const sourceResult = JSON.parse(await registered.get('acceptcat_workbench_sources').execute({}, { agent: pdf, signal }));
    assert.deepEqual(sourceResult.templateRuleIds, [{ id: 'T1.1', skill: 1, guideline: 1 }, { id: 'T1.2', skill: 1, guideline: 2 }]);
    const advancePdf = () => events.get('agent/pre-step')({ agent: pdf }, async () => {});
    await advancePdf();
    assert.match(taskContext.text({ scope: pdf }), /完整 outline/);
    assert.match(taskContext.text({ scope: pdf }), /候选标题（按原顺序）：\["Summary","Evidence","Sign-off"\]/);
    await assert.rejects(writePdfWord({ title: 'Synthetic', body: 'One-shot PDF output' }), /先用 wordDraft start/);
    const title = 'Synthetic structured report';
    const outline = [
      { section: 'Summary', goal: 'State the verified outcome.' },
      { section: 'Evidence', heading: 'Measurement', goal: 'Explain the method.', figureCount: 3 },
      { section: '2. Evidence', heading: '2.2 Measurement', goal: 'Record the numerical result and refer to Figures 1 and 2 in the source.', figureCount: 2 },
      { section: 'Flow', goal: '绘制两示意，使用已支持的步骤。' },
      { section: 'Missing evidence', goal: 'Mark the unavailable reference.', figure: true },
    ];
    await assert.rejects(writePdfWord({ wordDraft: { action: 'start', title, outline: outline.map(item => ({ ...item, figureCount: 3 })) } }),
      /计划展示 12 张图，全文最多嵌入 8 张/);
    await writePdfWord({ title, body: '', wordDraft: { action: 'start', title, outline, headings: [], body: '' } });
    await assert.rejects(writePdfWord({ wordDraft: { action: 'review' } }), /每步只执行一次/);
    await advancePdf();
    assert.match(taskContext.text({ scope: pdf }), /核对完整目录.*Summary.*Evidence.*Flow.*Missing evidence/);
    assert.match(taskContext.text({ scope: pdf }), /尚未列为一级 section 的标题：\["Sign-off"\]/);
    assert.match(taskContext.text({ scope: pdf }), /Flow（图示 2 张）/);
    assert.doesNotMatch(taskContext.text({ scope: pdf }), /2\.2 Measurement（图示/);
    assert.doesNotMatch(taskContext.text({ scope: pdf }), /用准确单位/);
    await assert.rejects(writePdfWord({ wordDraft: { action: 'append', part: 1, body: 'Before review' } }), /核对完整目录/);
    const review = [
      { id: 'T1.1', reason: 'Both independent components included.', placements: [{ title: 'Summary', part: 1, level: 'section' }, { title: 'Evidence overview', part: 2, level: 'section' }] },
      { id: 'T1.2', reason: 'Formatting rule applies within the evidence section.' },
    ];
    await writePdfWord({ wordDraft: { action: 'review', templateReview: review } });
    await advancePdf();
    assert.match(taskContext.text({ scope: pdf }), /只填当前第 1 段.*当前标题「Summary」/);
    assert.doesNotMatch(taskContext.text({ scope: pdf }), /Missing evidence|Measurement/);
    const finishModelRequest = name => events.get('agent/request-finish')({ agent: pdf, signal, reason: {
      kind: 'error', failure: { code: 'INVALID_TOOL_ARGUMENTS', message: `Tool call "${name}": rejected\nPrivate invalid input` },
    } }, () => undefined);
    assert.equal(finishModelRequest('exec_command'), undefined);
    const jsonRetry = finishModelRequest('acceptcat_workbench_write');
    assert.equal(jsonRetry.kind, 'retry');
    jsonRetry.beforeResend();
    assert.match(taskContext.text({ scope: pdf }), /只含一个 wordDraft 对象/);
    assert.doesNotMatch(taskContext.text({ scope: pdf }), /Private invalid input/);
    assert.equal(finishModelRequest('acceptcat_workbench_write'), undefined);
    await assert.rejects(writePdfWord({ wordDraft: { action: 'append', part: 2, body: 'Future' } }), /当前第 1 段/);
    const append = (part, body, auxiliary) => writePdfWord({ wordDraft: { action: 'append', part, body, ...auxiliary } });
    await assert.rejects(append(1, '## Summary:'), /只有重复标题/);
    const surprise = { caption: 'Figure 1: Overview', nodes: ['Start', 'Observe'] };
    await append(1, '## Summary:\n\nVerified result.', { figure: surprise });
    timeoutContextOnce=true;
    const firstContextRequest=requests.length;
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}), /当前第 2 段/);
    assert.deepEqual(requests.slice(firstContextRequest).map(({url,body})=>[url,body.stagedWordContinuation]),[
      ['http://test/acceptcat/task-context',true], ['http://test/acceptcat/task-context',true],
    ]);
    const measurements = ['Intake', 'Trial', 'Record'].map(caption => ({ caption, nodes: ['Start', caption === 'Intake' ? 'Observe' : caption] }));
    await append(2, '**Measurement**\nRun each trial three times.', { figures: measurements });
    await advancePdf();
    await append(3, '## 2.2 Measurement\nThe measured duration was 7 ms on page 3.');
    await advancePdf();
    await assert.rejects(append(3, 'Previous part.'), /请仅提交当前段.*第 4 段/);
    await assert.rejects(append(4, 'Workflow supported by page 2.', { figures: [{ caption: 'Flow', nodes: ['Input', 'https://example.invalid/extra'] }, { caption: 'Second', gap: 'Unavailable' }] }), /逐张使用不同的图注/);
    const figure = { caption: 'Synthesized workflow', nodes: ['Input', 'Measure', 'Record'] };
    const second = { caption: 'Second workflow', nodes: ['Receive', 'Process'] };
    const completeBody = 'Workflow supported by page 2. '.repeat(68).slice(0, 2012).trimEnd();
    assert.match(await append(4, completeBody, { figures: [figure] }), /第 4 段.*正文已暂存.*还缺 1 张/);
    await advancePdf();
    assert.match(taskContext.text({ scope: pdf }), /只调用一次 wordDraft append.*不传 body/);
    assert.match(await append(4, 'Short diagram caption.', { figures: [{ ...figure, caption: 'Copy of first figure' }] }), /还缺 1 张/);
    await advancePdf();
    await append(4, undefined, { figures: [second] });
    await advancePdf();
    await assert.rejects(append(5, '详见下图。', { figureGap: 'Source contains no readable image.' }), /指向插图的一句说明不算正文/);
    await append(5, 'Reference requires verification.', { figureGap: 'Source contains no readable image.' });
    await advancePdf();
    const finalize=()=>writePdfWord({ title, sections: [], wordDraft: { action: 'finish', title, body: '' } });
    assert.equal(JSON.parse(await finalize()).review,'revise');
    assert.match(requests.at(-1).url,/task-review$/);
    const reviewDraft=requests.at(-1).body.draft;
    const {sectionIndex,start,end,figures}=reviewDraft.parts[2];
    assert.equal(reviewDraft.document.sections[sectionIndex-1].body.slice(start,end),'The measured duration was 7 ms on page 3.');
    assert.deepEqual(figures,[]);
    await assert.rejects(writePdfWord({wordDraft:{action:'start'}}),/不能重新 start.*本步只修第 3 段.*"action":"revise","changes":\[\{"part":3/);
    await advancePdf();
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:[{section:'Other',goal:'Replace the draft.'}]}}),
      /不能重新 start.*本步只修第 3 段/);
    await assert.rejects(finalize(),/独立全文审稿要求返工/);
    const outOfScope=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:4,body:'Out of scope'}]}}));
    assert.equal(outOfScope.rejectedParts[0].reason,'unexpected_part');
    assert.deepEqual(outOfScope.nextParts,[3]);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'revise',changes:[{part:3,body:'The measured duration was 70 ms on page 3.'}]}});
    await advancePdf();
    await finalize();
    assert.deepEqual(requests.at(-1).body.document, { title, sections: [
      { group: 'Summary', title: 'Summary', body: 'Verified result.' },
      { group: 'Evidence', title: 'Measurement', body: 'Run each trial three times.\nThe measured duration was 70 ms on page 3.' },
      { group: 'Flow', title: 'Flow', body: completeBody },
      { group: 'Missing evidence', title: 'Missing evidence', body: 'Reference requires verification.\n图示待补：Source contains no readable image.' },
    ], figures: [{ ...surprise, sectionIndex: 1 }, ...measurements.map(item => ({ ...item, sectionIndex: 2 })),
      { ...figure, sectionIndex: 3 }, { ...second, sectionIndex: 3 }] });
    assert.ok(guard({ agent: pdf, name: 'exec_command' }));

    const restartPdf = async () => {
      events.get('session/event')(pdf.session, { type: 'turn/end' });
      await advancePdf();
      await registered.get('acceptcat_workbench_sources').execute({}, { agent: pdf, signal });
      await advancePdf();
    };
    await restartPdf();
    assert.match(taskContext.text({ scope: pdf }), /1 至 16 段.*20000 字.*同一 section 内/);
    const completeOutline = [
      ...Array.from({ length: 15 }, (_, index) => ({ section: `Component ${index + 1}`, goal: 'Record the source evidence.' })),
      { section: 'Final checklist', goal: 'State what was verified.' },
    ];
    assert.match(await writePdfWord({ wordDraft: { action: 'start', title, outline: completeOutline.slice(3) } }),
      /核对完整目录.*13 Final checklist/);

    await restartPdf();
    const oversized = [completeOutline[0], { ...completeOutline[0], heading: 'Second observation', goal: 'Record the comparison.' }, ...completeOutline.slice(1)];
    await assert.rejects(writePdfWord({ wordDraft: { action: 'start', title, outline: oversized } }), /收到 17 段，最多 16 段.*同一 section 内/);
    await advancePdf();
    assert.match(taskContext.text({ scope: pdf }), /上次提交 17 段.*Final checklist/);
    await assert.rejects(writePdfWord({ wordDraft: { action: 'start', title, outline: oversized.slice(0, -1) } }), /缺少.*Final checklist/);
    await advancePdf();
    const merged = [{ ...completeOutline[0], goal: 'Record the source evidence and the second observation.' }, ...completeOutline.slice(1)];
    await writePdfWord({ wordDraft: { action: 'start', title, outline: merged } });
    await advancePdf();
    await writePdfWord({ wordDraft: { action: 'review' } });
    await advancePdf();
    const draftingInstructions=taskContext.text({ scope: pdf });
    assert.match(draftingInstructions, /剩余 16 段.*19985 字.*当前上限 19970 字/);
    assert.match(draftingInstructions, /逐句对照原件.*相互矛盾.*目标语言习惯.*参照适用范文.*清单处理拆段、条目及标点/);
    for (const [index, entry] of merged.entries()) {
      await append(index + 1, `${entry.goal} Evidence from source page ${index + 1}.`);
      await advancePdf();
    }
    await writePdfWord({ wordDraft: { action: 'finish' } });
    assert.deepEqual(requests.at(-1).body.document.sections.map(section => section.title), completeOutline.map(entry => entry.section));

    const nine=completeOutline.slice(0,9);
    const prepareForReview=async reviewStep=>{
      await restartPdf();
      await writePdfWord({wordDraft:{action:'start',title,outline:nine}});
      await advancePdf();
      await writePdfWord({wordDraft:{action:'review'}});
      await advancePdf();
      for(const [index] of nine.entries()){
        await append(index+1,'Initial content '+(index+1));
        await advancePdf();
      }
      for(let step=14;step<=reviewStep;step++)await advancePdf();
    };
    await prepareForReview(19);
    const affected=[1,2,3,4,5,7,9];
    let auditCalls=0;
    reviewOverride=({draft})=>{
      auditCalls++;
      if(auditCalls===1)return {status:'revise',issues:[...affected.map(part=>({part,area:'evidence',correction:'Issue for part '+part})),
        {part:1,area:'structure',correction:'Extra change for part 1'}]};
      if(auditCalls===2){
        assert.deepEqual(draft.document.sections.map(({body},index)=>body.startsWith('Revised')?index+1:0).filter(Boolean),affected);
        return {status:'revise',issues:[{part:2,area:'evidence',correction:'Second review issue'}]};
      }
      assert.equal(draft.document.sections[1].body,'Verified content 2');
      return {status:'pass'};
    };
    const firstBatch=JSON.parse(await finalize());
    assert.deepEqual(firstBatch.nextParts,[1,2]);
    assert.deepEqual(firstBatch.currentParts.map(({part,body})=>[part,body]),[[1,'Initial content 1'],[2,'Initial content 2']]);
    assert.deepEqual(firstBatch.issues.map(({part})=>part),[1,2]);
    assert.deepEqual(firstBatch.issues[0].findings.map(({area})=>area),['evidence','structure']);
    assert.doesNotMatch(JSON.stringify(firstBatch),/Issue for part 9/);
    const change=part=>({part,patches:[{oldText:'Initial',newText:'Revised'}]});
    const revise=(...parts)=>writePdfWord({wordDraft:{action:'revise',changes:parts.map(change)}});
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}),/本步只修第 1、2 段/);
    assert.doesNotMatch(taskContext.text({scope:pdf}),/Issue for part 9/);
    assert.match(taskContext.text({scope:pdf}),/"body":"Initial content 2"/);
    assert.doesNotMatch(taskContext.text({scope:pdf}),/"body":"Initial content 9"/);
    const duplicate=JSON.parse(await revise(1,1));
    assert.deepEqual(duplicate.acceptedParts,[]);
    assert.equal(duplicate.rejectedParts[0].reason,'duplicate_part');
    await advancePdf();
    const mixed=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[change(1),{part:2}]}}));
    assert.equal(mixed.status,'partial_revision');
    assert.deepEqual(mixed.acceptedParts,[1]);
    assert.equal(mixed.rejectedParts[0].part,2);
    assert.match(mixed.rejectedParts[0].message,/只填写 part 不会写入/);
    assert.deepEqual(mixed.nextParts,[2,3]);
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}), /上次未写入的段及原因.*只填写 part 不会写入/);
    const followingBatch=JSON.parse(await revise(2));
    assert.deepEqual(followingBatch.nextParts,[3,4]);
    assert.deepEqual(followingBatch.currentParts.map(({part,body})=>[part,body]),[[3,'Initial content 3'],[4,'Initial content 4']]);
    await advancePdf();
    await assert.rejects(finalize(),/本步只修第 3、4 段/);
    assert.equal(auditCalls,1);
    assert.deepEqual(JSON.parse(await revise(3,4)).nextParts,[5,7]);
    await advancePdf();
    assert.deepEqual(JSON.parse(await revise(5,7)).nextParts,[9]);
    await advancePdf();
    assert.match(await revise(9),/指定段已全部修订/);
    await advancePdf();
    const secondReview=JSON.parse(await finalize());
    assert.deepEqual(secondReview.nextParts,[2]);
    assert.deepEqual(secondReview.currentParts.map(({part,body})=>[part,body]),[[2,'Revised content 2']]);
    await advancePdf();
    const secondRound=taskContext.text({scope:pdf});
    assert.match(secondRound,/连同前后句一起复核.*逐句对照原件.*实际标点字形与次数/);
    assert.match(secondRound,/"currentParts":\[\{"part":2,.*?"body":"Revised content 2","bodyLimit":\d+\}\]/);
    assert.doesNotMatch(secondRound,/"body":"Initial content 2"/);
    const stale=JSON.parse(await revise(2));
    assert.equal(stale.status,'patch_conflict');
    assert.equal(stale.reason,'not_found');
    assert.equal(stale.currentPart.body,'Revised content 2');
    assert.deepEqual(stale.acceptedParts,[]);
    assert.match(stale.instructions,/可改用 body 交整段成稿，或从中原样选取唯一片段/);
    await advancePdf();
    const repeated=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:2,patches:[{oldText:'e',newText:'E'}]}]}}));
    assert.equal(repeated.reason,'not_unique');
    assert.equal(repeated.currentPart.body,'Revised content 2');
    assert.deepEqual(repeated.acceptedParts,[]);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'revise',changes:[{part:2,body:'Verified content 2'}]}});
    await advancePdf();
    await finalize();
    assert.equal(auditCalls,3);
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}),/成果已保存/);

    reviewOverride=()=>({status:'revise',issues:affected.map(part=>({part,area:'evidence',correction:'Issue for part '+part}))});
    await prepareForReview(35);
    assert.deepEqual(JSON.parse(await finalize()).nextParts,[1,2,3]);

    await prepareForReview(38);
    reviewOverride=()=>({status:'revise',draftFilename:'review-draft.docx',issues:affected.map(part=>({part,area:'evidence',correction:'Issue for part '+part}))});
    const retained=JSON.parse(await finalize());
    assert.equal(retained.review,'blocked');
    assert.equal(retained.draftFilename,'review-draft.docx');
    await advancePdf();
    await assert.rejects(finalize(),/全文审稿受阻.*第 1、2、3、4、5、7、9 段仍有未解决的审稿意见.*已保留待审 Word 草稿「review-draft\.docx」/);

    await restartPdf();
    await writePdfWord({wordDraft:{action:'start',title,outline:[
      {section:'Summary',goal:'引用图1、图2和图3说明查证结果。'},
      {section:'Evidence',heading:'Schematic',goal:'使用可证实的节点绘制图1、图2、图3；参考图4。'},
    ]}});
    await advancePdf();
    const diagramPlan=taskContext.text({scope:pdf});
    assert.match(diagramPlan,/核对完整目录：1 Summary；2 Evidence › Schematic（图示 3 张）/);
    assert.match(diagramPlan,/模板保全一级 section 及所属小节.*含自拟图和体例要求的图/);

    const separateSections = ['Summary', 'Evidence', 'Sign-off'].map(section => ({ section, goal: 'Record scoped source evidence.' }));
    physicalTemplateScope = 'unavailable';
    await restartPdf();
    assert.match(taskContext.text({scope:pdf}), /本机无法读取已授权模板原件.*停止写作/);
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:separateSections}}),/本机无法读取已授权模板原件/);
    assert.equal(finish(pdf,'completed'),undefined);

    physicalTemplateScope = 'whole';
    await restartPdf();
    assert.match(taskContext.text({scope:pdf}), /整份委托的模板一级 section.*Summary.*Evidence.*Sign-off/);
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:[
      separateSections[0], {...separateSections[1], section:'Summary', heading:'Evidence'}, separateSections[2],
    ]}}), /独立一级 section.*Summary.*Evidence.*Sign-off/);
    await advancePdf();
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:[...separateSections].reverse()}}), /按所列顺序/);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'start',title,outline:separateSections}});
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'review'}}), /已确认目录/);

    physicalTemplateScope = 'partial';
    await restartPdf();
    await writePdfWord({wordDraft:{action:'start',title,outline:[separateSections[1]]}});
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'review'}}), /已确认目录/);

    physicalTemplateScope = 'attached';
    await restartPdf();
    assert.match(taskContext.text({scope:pdf}), /模板一级 section.*Observations.*Findings/);
    const actualSections=[{section:'Observations',heading:'Protocol scope',goal:'Describe the observation.'},
      {section:'Findings',heading:'Unverified outcome label',goal:'Describe the result.'}];
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:separateSections}}),/Observations.*Findings/);
    await advancePdf();
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:[...actualSections,separateSections[0]]}}),/Observations.*Findings/);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'start',title,outline:actualSections}});
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'review'}}), /已确认目录/);
    await advancePdf();
    await append(1,'## Boundaries\nThe authorized protocol applies to all observations.');
    await advancePdf();
    await append(2,'## Outcomes\nThe observations met the recorded threshold.');
    await advancePdf();
    let headingAudits=0;
    reviewOverride=({draft})=>{
      headingAudits++;
      if(headingAudits===1)return {status:'revise',issues:[{part:1,area:'structure',correction:'Change the heading.'},
        {part:2,area:'structure',correction:'Use the original heading.'}]};
      assert.deepEqual(draft.document.sections.map(({title})=>title),['Protocol scope','Outcomes']);
      assert.match(draft.document.sections[0].body,/meter checks/);
      return {status:'pass'};
    };
    await finalize();
    await advancePdf();
    const attemptedHeadingSwap=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[
      {part:1,heading:'Outcomes'}, {part:2,heading:'Outcomes',body:'The observations met the documented threshold.'},
    ]}}));
    assert.deepEqual(attemptedHeadingSwap.acceptedParts,[2]);
    assert.equal(attemptedHeadingSwap.currentParts[0].heading,'Protocol scope');
    assert.match(attemptedHeadingSwap.rejectedParts[0].message,/Protocol scope.*保留标题和位置/);
    await advancePdf();
    const removedBodyHeading=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,body:'The authorized protocol applies to all meter checks.'}]}}));
    assert.deepEqual(removedBodyHeading.acceptedParts,[]);
    assert.match(removedBodyHeading.rejectedParts[0].message,/正文小节「Boundaries」/);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,body:'## Boundaries\nThe authorized protocol applies to all meter checks.'}]}});
    await advancePdf();
    await finalize();
    assert.equal(headingAudits,2);
    physicalTemplateScope = 'partial';

    const longOutline = Array.from({length:10}, (_, index) => ({section:'Component '+(index+1), goal:'State the verified finding.'}));
    const beginOutline = async outline => {
      await restartPdf();
      await writePdfWord({wordDraft:{action:'start',title,outline}});
      await advancePdf();
      await writePdfWord({wordDraft:{action:'review'}});
      await advancePdf();
    };
    await beginOutline([{section:'Field observations',goal:'Describe the scope and report the recorded figures.'}]);
    const label='[0032] 记录检验范围。[0032] 同样，记录本期边界。参见[0032]核对界限。[0032] 记载了原始界限。';
    const counts='[0033] 第一组存档数据分别为10101和20202与30303条。此处核对档案。';
    const note='写作备注：请核对条目标题。';
    assert.match(await append(1,[label,counts,note].join('\n')), /可能属于写作过程的备注/);
    await advancePdf();
    let duplicateAudits=0;
    reviewOverride=({draft})=>{
      duplicateAudits++;
      const body=draft.document.sections[0].body;
      if(duplicateAudits===1){
        assert.match(body,/^\[0032\] 记录检验范围。同样，记录本期边界。参见\[0032\]核对界限。\[0032\] 记载了原始界限。/);
        assert.ok(body.includes(note));
        return {status:'revise',issues:[{part:1,area:'evidence',correction:'Remove the working note and clarify the archival comparison.'}]};
      }
      assert.doesNotMatch(body,/写作备注/);
      assert.match(body,/参见\[0032\]核对界限/);
      return {status:'pass'};
    };
    await finalize();
    await advancePdf();
    const changeOnlyPart=(changes)=>writePdfWord({wordDraft:{action:'revise',changes:[{part:1,...changes}]}});
    const insertedBody=JSON.parse(await changeOnlyPart({patches:[{oldText:'[0033]',newText:'[0033] New explanation with the expanded facts.'}]}));
    assert.match(insertedBody.rejectedParts[0].message,/仅用条目编号作锚点扩写/);
    await advancePdf();
    const repeatedLabel=JSON.parse(await changeOnlyPart({patches:[{oldText:'同样，记录本期边界。',newText:'[0032] 新写了不同的独立句子。'}]}));
    assert.match(repeatedLabel.rejectedParts[0].message,/重复插入同一编号/);
    await advancePdf();
    const repeatedCounts=JSON.parse(await changeOnlyPart({patches:[{oldText:'此处核对档案。',
      newText:'该说明额外引入各地区的观测分析并讨论存档方式。重新登记的同一组数字分别为10101和20202与30303条。此处再次核对档案。'}]}));
    assert.match(repeatedCounts.rejectedParts[0].message,/重复引入成组数据/);
    await advancePdf();
    await changeOnlyPart({body:['[0032] 记录检验范围。参见[0032]核对界限。',counts].join('\n')});
    await advancePdf();
    await finalize();
    assert.equal(duplicateAudits,2);

    await beginOutline(longOutline.slice(0,5));
    for(let part=1;part<=3;part++){
      await append(part,'Short verified finding '+part);
      await advancePdf();
    }
    assert.match(taskContext.text({scope:pdf}), /第 4 段.*不必均分.*当前上限 19\d{3} 字/);
    const fourth = '核对段落：' + '甲'.repeat(8228);
    assert.equal(fourth.length,8233);
    assert.match(await append(4,fourth),/已暂存第 4 段/);
    await advancePdf();
    await append(5,'Final verified finding.');
    await advancePdf();
    let longAudits=0;
    const revisedFourth= '修订记录：' + '丙'.repeat(8995);
    reviewOverride=payload=>{
      longAudits++;
      const parts=assistantWordReviewParts(parseAssistantWordReviewInput(payload.draft));
      assert.equal(parts[3].body,longAudits===1?fourth:revisedFourth);
      assert.equal(payload.draft.parts[3].end,longAudits===1?8233:9000);
      return longAudits===1?{status:'revise',issues:[{part:4,area:'evidence',correction:'Clarify the finding.'}]}:{status:'pass'};
    };
    const longReview=JSON.parse(await finalize());
    assert.equal(longReview.currentParts[0].body,fourth);
    const {bodyLimit}=longReview.currentParts[0];
    await advancePdf();
    const bodyOver=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:4,body:fourth+'乙'.repeat(bodyLimit-fourth.length+1)}]}}));
    assert.deepEqual([bodyOver.received,bodyOver.limit,bodyOver.retriesRemaining],[bodyLimit+1,bodyLimit,2]);
    assert.match(bodyOver.instructions,/至少删减 1 字/);
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}), /核对段落：/);
    await writePdfWord({wordDraft:{action:'revise',changes:[{part:4,body:revisedFourth}]}});
    await advancePdf();
    await finalize();
    assert.equal(longAudits,2);
    assert.equal(requests.at(-1).body.document.sections[3].body,revisedFourth);

    await beginOutline(longOutline.slice(0,5));
    for(let part=1;part<5;part++){
      await append(part,'甲'.repeat(4800));
      await advancePdf();
    }
    assert.match(taskContext.text({scope:pdf}), /第 5 段.*当前上限 796 字/);
    const beforeExhaustion=requests.filter(request=>/task-(review|output)$/.test(request.url)).length;
    for(let attempt=1;attempt<=3;attempt++){
      const rejection=JSON.parse(await append(5,'乙'.repeat(797)));
      assert.deepEqual([rejection.status,rejection.received,rejection.limit,rejection.retriesRemaining],
        [attempt===3?'blocked':'length_exceeded',797,796,3-attempt]);
      await advancePdf();
    }
    assert.match(taskContext.text({scope:pdf}), /连续超出长度上限 3 次.*成果未保存/);
    await assert.rejects(append(5,'乙'), /成果未保存/);
    await assert.rejects(finalize(), /成果未保存/);
    assert.equal(finish(pdf,'completed'),undefined);
    assert.equal(requests.filter(request=>/task-(review|output)$/.test(request.url)).length,beforeExhaustion);

    const implicitAppend = fields => writePdfWord({wordDraft:{action:'append',...fields}});
    const implicitOutline = [longOutline[0], {...longOutline[1],figureCount:1}, longOutline[2]];
    await beginOutline(implicitOutline);
    assert.match(taskContext.text({scope:pdf}), /"action":"append","part":1,"body":/);
    assert.match(await implicitAppend({body:'Unique first paragraph.'}), /已暂存第 1 段/);
    await assert.rejects(implicitAppend({body:'Next paragraph sent early.'}), /每步只执行一次/);
    await advancePdf();
    await assert.rejects(implicitAppend({part:1,body:'Wrong explicit paragraph.'}), /当前第 2 段/);
    await assert.rejects(implicitAppend({part:null,body:'Null is not omitted.'}), /当前第 2 段/);
    await assert.rejects(implicitAppend({body:'## Component 1\n\nUnique first paragraph. '}),
      /与已暂存的前段相同.*当前第 2 段/);
    assert.match(await implicitAppend({body:'Unique second paragraph.'}), /第 2 段.*正文已暂存.*还缺 1 张/);
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}), /"action":"append","part":2,"figures":/);
    await assert.rejects(implicitAppend({body:'Unique second paragraph.',figures:[figure]}), /正文已暂存.*仅传新增 figures/);
    await implicitAppend({figures:[figure]});
    await advancePdf();
    await implicitAppend({body:'Unique final paragraph.'});
    await advancePdf();
    await assert.rejects(implicitAppend({body:'Unplanned extra paragraph.'}), /请仅提交当前段/);
    reviewOverride=()=>({status:'pass'});
    await finalize();
    assert.deepEqual(requests.at(-1).body.document.sections.map(section=>section.body),
      ['Unique first paragraph.','Unique second paragraph.','Unique final paragraph.']);

    await beginOutline(longOutline.slice(0,2));
    await implicitAppend({body:'Committed first paragraph.'});
    await advancePdf();
    const beforeNoProgress = requests.filter(request=>/task-(review|output)$/.test(request.url)).length;
    await assert.rejects(implicitAppend({part:1,body:'Wrong explicit paragraph.'}), /当前第 2 段/);
    await advancePdf();
    await assert.rejects(implicitAppend({body:'Committed first paragraph.'}), /与已暂存的前段相同/);
    await advancePdf();
    await assert.rejects(implicitAppend({body:' '}), /请提供本段正文/);
    await advancePdf();
    await assert.rejects(implicitAppend({part:3,body:'Unknown explicit paragraph.'}), /连续 4 步未推进.*没有可用的 Word 草稿/);
    await advancePdf();
    await assert.rejects(implicitAppend({body:'A last attempt after blocking.'}), /没有可用的 Word 草稿/);
    await assert.rejects(finalize(), /没有可用的 Word 草稿/);
    assert.equal(finish(pdf,'completed'),undefined);
    assert.equal(requests.filter(request=>/task-(review|output)$/.test(request.url)).length,beforeNoProgress);

    await beginOutline([
      {section:'Method',goal:'Describe the verified method.',figureCount:2},
      {section:'Supporting diagrams',heading:'Matching workflow',goal:'Place the matching figure.',figureCount:1},
      {section:'Supporting diagrams',heading:'Validation workflow',goal:'Place the validation figure.',figureCount:1},
      {section:'Closing observations',goal:'Refer to the earlier matching decision.',figureCount:0},
    ]);
    const matching = {caption:'Figure 2. Matching',nodes:['Read records','Match counts']};
    const validation = {caption:'Figure 3. Validation',nodes:['Choose conditions','Compare results']};
    await append(1,'The source distinguishes the two workflows.',{figures:[matching,validation]});
    await advancePdf();
    await assert.rejects(append(2,'Matching workflow explanation.',{figures:[
      {caption:matching.caption,nodes:['Read different records','Select a different criterion']},
    ]}), /同一图 2 的节点内容不一致.*Read records/);
    await append(2,'Matching workflow explanation.',{figures:[{caption:matching.caption,reuse:'2'}]});
    await advancePdf();
    await assert.rejects(append(3,'Validation workflow explanation.',{figures:[{caption:validation.caption,reuse:'2'}]}), /caption 必须含同一/);
    await append(3,'Validation workflow explanation.',{figures:[{caption:validation.caption,reuse:'3'}]});
    await advancePdf();
    await append(4,'See Figure 2 for the earlier matching decision.');
    await advancePdf();
    let diagramReviews=0;
    reviewOverride=({draft})=>{
      diagramReviews++;
      assert.deepEqual(draft.document.figures.map(({nodes})=>nodes),[matching.nodes,validation.nodes,matching.nodes,validation.nodes]);
      if(diagramReviews===1)return {status:'revise',issues:[
        {part:2,area:'figures',correction:'Clarify the caption of the matching workflow.'},
        {part:3,area:'figures',correction:'Clarify the caption of the validation workflow.'},
      ]};
      assert.deepEqual(draft.document.figures.slice(2).map(({caption})=>caption),
        ['Figure 2. Matching under equal counts','Figure 3. Validation under matching conditions']);
      return {status:'pass'};
    };
    const figureReview=JSON.parse(await finalize());
    assert.deepEqual(figureReview.currentParts.map(({figures})=>figures),[[matching],[validation]]);
    assert.deepEqual(figureReview.figureDefinitions.map(({part,nodes,reuse})=>[part,nodes,reuse]),
      [[1,matching.nodes,{caption:matching.caption,reuse:'2'}],[1,validation.nodes,{caption:validation.caption,reuse:'3'}]]);
    await advancePdf();
    const matchingCaption='Figure 2. Matching under equal counts';
    const validationCaption='Figure 3. Validation under matching conditions';
    const conflictingRevision=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[
      {part:2,figures:[{caption:matchingCaption,nodes:['Read records','Alter counts']}]},
      {part:3,figures:[{caption:validationCaption,reuse:'3'}]},
    ]}}));
    assert.deepEqual(conflictingRevision.acceptedParts,[3]);
    assert.match(conflictingRevision.rejectedParts[0].message,/这项修改未写入.*Read records/);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'revise',changes:[
      {part:2,figures:[{caption:matchingCaption,reuse:'2'}]},
    ]}});
    await advancePdf();
    await finalize();
    assert.equal(diagramReviews,2);
    assert.equal(requests.at(-1).body.document.figures.length,4);

    await beginOutline([{section:'One diagram',goal:'Show the validated workflow.',figureCount:1}]);
    await append(1,'This is the only placement.',{figures:[matching]});
    await advancePdf();
    let singleReviews=0;
    reviewOverride=()=>++singleReviews===1
      ? {status:'revise',issues:[{part:1,area:'figures',correction:'Clarify the caption.'}]}
      : {status:'pass'};
    assert.deepEqual(JSON.parse(await finalize()).figureDefinitions[0].reuse,{caption:matching.caption,reuse:'2'});
    await advancePdf();
    await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,figures:[{caption:matchingCaption,reuse:'2'}]}]}});
    await advancePdf();
    await finalize();
    assert.deepEqual(requests.at(-1).body.document.figures,[{caption:matchingCaption,nodes:matching.nodes,sectionIndex:1}]);

    await restartPdf();
    const gallery={section:'Supporting diagrams',heading:'Verification plates',goal:'Draw the figures in their original order.'};
    const planFigures=outline=>writePdfWord({wordDraft:{action:'start',title,outline}});
    await assert.rejects(planFigures([{...gallery,figureCount:9}]),/目录第 1 段「Supporting diagrams › Verification plates」计划展示 9 张图，全文最多嵌入 8 张.*原图号和顺序/);
    await advancePdf();
    await assert.rejects(planFigures([{...gallery,goal:'绘制九张流程图。'}]),/目录第 1 段.*计划展示 9 张图，全文最多嵌入 8 张/);
    await advancePdf();
    await assert.rejects(planFigures([{...gallery,figureCount:5},{section:gallery.section,goal:'Include the same section’s remaining diagrams.',figureCount:4}]),
      /当前目录（第 1 段 5 张、第 2 段 4 张）计划展示 9 张图，全文最多嵌入 8 张/);
    await advancePdf();
    assert.match(await planFigures([{...gallery,figureCount:5}]),/Verification plates（图示 5 张）/);
    await advancePdf();
    await writePdfWord({wordDraft:{action:'review'}});
    await advancePdf();
    const sequences=Array.from({length:8},(_,index)=>({caption:'Figure '+(index+1)+' Verification',nodes:['Read checks','Record outcome '+(index+1)]}));
    await append(1,'The diagrams show the eight verification steps in their original order.',{figures:sequences});
    await advancePdf();
    reviewOverride=({draft})=>{
      const reviewed=assistantWordReviewParts(parseAssistantWordReviewInput(draft));
      assert.deepEqual(Array.from(reviewed[0].figures,({caption})=>caption),sequences.map(({caption})=>caption));
      return {status:'pass'};
    };
    await finalize();
    assert.deepEqual(requests.at(-1).body.document.figures.map(({caption})=>caption),sequences.map(({caption})=>caption));

    await beginOutline([
      {section:'Prior result',goal:'Summarize the prior result.',figureCount:1},
      {section:'Procedure',goal:'Explain the procedure with an appropriate diagram.',figureCount:2},
      {section:'Conclusion',goal:'Summarize the verified procedure.',figureCount:0},
    ]);
    await append(1,'先交付之前的结果。',{figures:[{caption:'图3 前一阶段',nodes:['读取','确认']}]});
    await advancePdf();
    const localBody='比较条件见图3。具体核验流程见下图4。';
    const localFigure={caption:'图4 核验流程',nodes:['输入','登记结果']};
    await assert.rejects(append(2,localBody,{figuresComplete:true}),/仍缺 图 4/);
    await assert.rejects(append(2,undefined,{figuresComplete:true}),/请提供本段正文/);
    assert.match(await append(2,localBody,{figures:[localFigure]}), /还缺 1 张图示（含预估）.*figuresComplete/);
    await advancePdf();
    assert.doesNotMatch(taskContext.text({scope:pdf}), /"reuse":"4"/);
    await assert.rejects(append(2,undefined,{figures:[{caption:localFigure.caption,reuse:'4'}]}), /图 4 已在第 2 段.*figuresComplete/);
    assert.match(await append(2,undefined,{figuresComplete:true}), /已暂存第 2 段/);
    await advancePdf();
    await append(3,'依据核验记录给出结论。');
    await advancePdf();
    reviewOverride=({draft})=>{
      assert.equal(draft.document.sections[1].body,localBody);
      assert.deepEqual(draft.document.figures.map(({caption})=>caption),['图3 前一阶段',localFigure.caption]);
      return {status:'pass'};
    };
    await finalize();

    await beginOutline([
      {section:'Summary drawing',goal:'Show the verified summary figure.',figureCount:1},
      {section:'Figure plates',heading:'Figure 2',goal:'Show the second verified figure.',figureCount:1},
      {section:'Checks',goal:'State the individual checks.',figureCount:0},
    ]);
    const summaryFigure={caption:'Figure 1 Summary drawing',nodes:['Read the record','Check the result']};
    const galleryFigure={caption:'Figure 2 Verification process',nodes:['Compare the results','File the record']};
    await append(1,'Drafting note to remove.',{figures:[summaryFigure]});
    await advancePdf();
    await append(2,'',{figures:[galleryFigure],figuresComplete:true});
    await advancePdf();
    const replacements=Array.from({length:10},(_,index)=>({oldText:'Initial check '+(index+1)+'.',newText:'Verified check '+(index+1)+'.'}));
    await append(3,replacements.map(({oldText})=>oldText).join('\n'));
    await advancePdf();
    let figureAudits=0;
    reviewOverride=({draft})=>{
      figureAudits++;
      const reviewed=assistantWordReviewParts(parseAssistantWordReviewInput(draft));
      assert.equal(reviewed[1].body,'');
      if(figureAudits===1)return {status:'revise',issues:[{part:1,area:'structure',correction:'Remove the note and keep the diagram.'},
        {part:2,area:'figures',correction:'Reuse Figure 1 here.'},{part:3,area:'evidence',correction:'Update the ten checks.'}]};
      assert.equal(reviewed[0].body,'');
      assert.deepEqual(Array.from(reviewed[1].figures,({caption})=>caption),[galleryFigure.caption,summaryFigure.caption]);
      assert.equal(reviewed[1].heading,'Figures 1 through 2');
      assert.equal(reviewed[2].body,replacements.map(({newText})=>newText).join('\n'));
      return {status:'pass'};
    };
    const repairs=JSON.parse(await finalize());
    const reuse=repairs.addFiguresExamples.find(({part})=>part===2).available[0];
    assert.deepEqual(reuse,{part:2,addFigures:[{caption:summaryFigure.caption,reuse:'1'}]});
    await advancePdf();
    assert.deepEqual(JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,body:''},{...reuse,heading:'Figures 1 through 2'}]}})).acceptedParts,[1,2]);
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'revise',changes:[{part:3,patches:replacements}]}}),/指定段已全部修订/);
    await advancePdf();
    await finalize();
    assert.equal(figureAudits,2);

    await beginOutline([{section:'Inspection',goal:'Explain visible results.',figureCount:0}]);
    await assert.rejects(append(1,'先说明检查程序，再见下图。',{figuresComplete:true}),/仍缺 下图/);
    await append(1,'先说明检查程序，再见下图。',{figures:[{caption:'检查流程',gap:'原件没有提供可核验的节点。'}],figuresComplete:true});
    await advancePdf();
    reviewOverride=({draft})=>{
      assert.match(draft.document.sections[0].body,/图示待补/);
      return {status:'pass'};
    };
    await finalize();

    await beginOutline([{section:'Audit sequence',goal:'Verify the authorized findings.',figureCount:0}]);
    await append(1,'Verified draft before revisions.');
    await advancePdf();
    for(let step=0;step<30;step++)await advancePdf();
    let extendedReviews=0;
    reviewOverride=({draft})=>{
      extendedReviews++;
      if(extendedReviews<=4)return {status:'revise',issues:[{part:1,area:'evidence',correction:'Independent finding '+extendedReviews}]};
      assert.equal(draft.document.sections[0].body,'Verified draft after revision 4.');
      return {status:'pass'};
    };
    for(let revision=1;revision<=4;revision++){
      assert.match(await finalize(), /"review":"revise"/);
      await advancePdf();
      await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,body:'Verified draft after revision '+revision+'.'}]}});
      await advancePdf();
    }
    await finalize();
    assert.equal(extendedReviews,5);

    pagedMaterials={files:[{filename:'Synthetic source',excerpts:[{pageNumber:1,text:'核验全部材料👋。'.repeat(9200)}]}],
      learnedGuidance:[{title:'Synthetic reference',references:[{sources:[{excerpt:'原始范文中的实际行文。'}]}]}]};
    events.get('session/event')(pdf.session,{type:'turn/end'});
    await advancePdf();
    const readPage=async args=>JSON.parse(await registered.get('acceptcat_workbench_sources').execute(args,{agent:pdf,signal}));
    const firstPage=await readPage({});
    assert.equal(firstPage.page,1);
    await advancePdf();
    assert.match(taskContext.text({scope:pdf}), /读取 1 页.*"page":2/);
    await assert.rejects(writePdfWord({wordDraft:{action:'start',title,outline:separateSections}}),/"page":2/);
    await assert.rejects(readPage({page:3}),/"page":2/);
    const pages=[firstPage.material];
    for(let next=firstPage.nextPage;next;){
      const page=await readPage({page:next});
      pages.push(page.material);
      assert.ok(JSON.stringify(page).length<48000);
      next=page.nextPage;
      await advancePdf();
    }
    assert.deepEqual(JSON.parse(pages.join('')),pagedMaterials);
    assert.match(await writePdfWord({wordDraft:{action:'start',title,outline:separateSections}}),/已/);
    pagedMaterials=undefined;

    await beginOutline([{section:'Verified findings',goal:'Record the confirmed scope.'}]);
    const exactDraft='The finding ends with one period.';
    await append(1,exactDraft);
    await advancePdf();
    let disputedReviews=0;
    reviewOverride=({draft,objections})=>{
      disputedReviews++;
      assert.equal(draft.document.sections[0].body,exactDraft);
      if(disputedReviews===1)return {status:'revise',issues:[{part:1,area:'structure',correction:'Remove the purported repeated period.'}]};
      if(disputedReviews===2){
        assert.deepEqual(objections,[{part:1,anchor:exactDraft,reason:'There is exactly one period at the end of the sentence.'}]);
        return {status:'revise',previouslyDisputedParts:[1],issues:[{part:1,area:'scope',anchorRef:'P1.17',correction:'Clarify the title scope.'}]};
      }
      assert.equal(draft.document.title,'Scoped findings');
      assert.equal(objections,undefined);
      return {status:'pass'};
    };
    const revised=()=>writePdfWord({wordDraft:{action:'finish'}});
    assert.equal(JSON.parse(await revised()).review,'revise');
    await advancePdf();
    const invalidObjection=JSON.parse(await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,
      objection:{anchor:'An invented excerpt',reason:'Confirm the exact punctuation inside the draft.'}}]}}));
    assert.match(invalidObjection.rejectedParts[0].message,/逐字提供/);
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,
      objection:{anchor:exactDraft,reason:'There is exactly one period at the end of the sentence.'}}]}}),/有据异议已暂存/);
    await advancePdf();
    assert.equal(JSON.parse(await revised()).review,'revise');
    await advancePdf();
    assert.match(await writePdfWord({wordDraft:{action:'revise',changes:[{part:1,title:'Scoped findings'}]}}),/复审/);
    await advancePdf();
    await revised();
    assert.equal(disputedReviews,3);
  } finally { cleanup.forEach(dispose => dispose?.()); }
});

test("discussion follows exact authorized task references and ignores renderer-provided text", async () => {
  const detail = {
    version: 2,
    withdrawn: false,
    message: {
      id: "message_fixture",
      conversationId: "conversation_fixture",
      origin: "human",
      text: "SERVER VERIFIED FIXTURE",
      resources: [{ kind: "task", ref: { id: task.taskId, version: 2 } }],
    },
  };
  const request = {
    messages: [
      {
        conversationId: "conversation_fixture",
        messageId: "message_fixture",
        text: "SPOOFED",
      },
    ],
  };
  const value = await verifiedTaskDiscussion(
    task,
    {},
    null,
    async () => detail,
    request
  );
  assert(value.entries[0].content.includes("SERVER VERIFIED FIXTURE"));
  assert(!value.entries[0].content.includes("SPOOFED"));
  await assert.rejects(
    verifiedTaskDiscussion(
      task,
      {},
      null,
      async () => ({ ...detail, withdrawn: true }),
      request
    ),
    /不可用/
  );
  await assert.rejects(
    verifiedTaskDiscussion(
      task,
      {},
      null,
      async () => ({
        ...detail,
        message: { ...detail.message, resources: [] },
      }),
      request
    ),
    /关联/
  );
  const restored = await verifiedTaskDiscussion(
    task,
    {},
    null,
    async () => detail,
    undefined,
    value.refs
  );
  assert.equal(restored.entries[0].content, value.entries[0].content);
});

test("arbitrary explicit future methods retain separate topics; one-off and quoted instructions do not save", () => {
  const first = nativePreferenceInput("以后汇报先给结论");
  const correction = nativePreferenceInput("以后汇报先列证据");
  const other = nativePreferenceInput("以后比较论文时按实验设置逐项对照");
  assert.equal(first.topic, correction.topic);
  assert.notEqual(first.topic, other.topic);
  assert.equal(
    nativePreferenceInput("请记住，以后汇报先说结论").topic,
    first.topic
  );
  assert.equal(other.content, "以后比较论文时按实验设置逐项对照");
  for (const text of [
    "这次先给结论",
    "以后汇报先给结论，但这次不要保存",
    "例如“以后按方法分类”",
    "以后汇报先给结论？",
  ])
    assert.equal(nativePreferenceInput(text), undefined);
});

test("new-domain corrections and revocations override legacy habits without applying candidates", () => {
  const old = {
    topic: "回答风格",
    status: "confirmed",
    updatedAt: "2026-11-01",
    content: "old",
  };
  const newer = {
    topic: "回复方式",
    status: "revoked",
    updatedAt: "2026-11-02",
    content: "revoked",
  };
  const candidate = { ...newer, status: "candidate", updatedAt: "2026-11-03" };
  const effective = effectivePersonalPreferences([old], [newer, candidate]);
  assert.equal(effective.length, 1);
  assert.equal(effective[0].status, "revoked");
});

test("native attachment preserves custom folder and exact session; only metadata persists and no prompt runs", async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "native-task-context-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const folder = path.join(root, "user-chosen");
  await fs.mkdir(folder);
  const sessions = new Set(),
    calls = [];
  const rpc = async (method, args) => {
    calls.push(method);
    if (method === "session/projections")
      return sessions.has(args.sessionId)
        ? { kind: "sequenced", asOfSeq: 0 }
        : null;
    if (method === "workspace/create")
      return { workspace: { workspaceId: args.path } };
    if (method === "session/create") {
      sessions.add(args.sessionId);
      return { sessionId: args.sessionId };
    }
    if (method === "session/events") return { cursor: -1, records: [], hasMore: false };
    if (method === "session/state") return { cursor: -1, running: false, pendingInput: [], queue: [] };
    return {};
  };
  const store = new DshTaskWorkspace(
      path.join(root, "account-private"),
      rpc,
      async () => {}
    ),
    original = await store.open(task, folder);
  const inputs = {
    fingerprint: "fixture-current",
    entries: [
      {
        id: "preference",
        version: 1,
        kind: "memory",
        title: "Preference",
        content: "PRIVATE HABIT FIXTURE",
      },
    ],
    omitted: [],
  };
  await store.attachContext(task, inputs, [
    { conversationId: "conversation_fixture", messageId: "message_fixture" },
  ]);
  const resumed = await new DshTaskWorkspace(
    store.root,
    rpc,
    async () => {}
  ).open(task);
  assert.equal(resumed.sessionId, original.sessionId);
  assert.equal(resumed.directory, await fs.realpath(folder));
  assert.equal((await fs.readdir(folder)).length, 0);
  assert(!calls.includes("session/prompt"));
  assert(
    !(
      await fs.readFile(
        path.join(store.root, "personal-task_fixture.json"),
        "utf8"
      )
    ).includes("PRIVATE HABIT FIXTURE")
  );
  assert(
    (await store.nativeContext(task, inputs)).content.includes(
      "PRIVATE HABIT FIXTURE"
    )
  );
  await store.invalidateContext(task);
  assert.equal((await store.load(task)).contextAttachment, undefined);
});

test("official hook only supplies the exact session and refreshes after native user correction", async () => {
  const listeners = {},
    registrations = [],
    requests = [];
  let saved = false;
  const plugin = {};
  const source =
    nativeTaskContextPlugin
      .replace(/export const name/, "const name")
      .replace(/export function apply/, "function apply") +
    "\nplugin.apply=apply;";
  vm.runInNewContext(source, {
    plugin,
    Map,
    Promise,
    AbortSignal,
    process: { env: { ACCEPTCAT_DSH_TOKEN: "synthetic" } },
    fetch: async (url, options) => {
      const body = JSON.parse(options.body);
      requests.push({ url, body });
      if (url.endsWith("task-feedback")) saved = true;
      return {
        ok: true,
        json: async () => ({
          content:
            body.sessionId === "acceptcat-exact"
              ? saved
                ? "CORRECTED FIXTURE"
                : "CURRENT FIXTURE"
              : "",
        }),
      };
    },
  });
  const ctx = {
    inject: (services, callback) => {
      if (services.includes('tools')) return;
      callback({
        effect: (callback) => callback(),
        systemPrompt: { context: (value) => registrations.push(value) },
      });
    },
    on: (name, callback) => {
      listeners[name] = callback;
    },
    effect: () => {},
    logger: { warn: () => {} },
  };
  plugin.apply(ctx, { baseURL: "http://127.0.0.1:1" });
  await listeners["agent/pre-step"](
    { agent: { session: { id: "acceptcat-exact" } } },
    async () => ({ kind: "continue" })
  );
  assert.equal(
    registrations[0].text({ scope: { session: { id: "acceptcat-exact" } } }),
    "CURRENT FIXTURE"
  );
  assert.equal(
    registrations[0].text({
      scope: { session: { id: "unrelated-same-folder" } },
    }),
    ""
  );
  listeners["session/event"](
    { id: "acceptcat-exact" },
    {
      type: "user/message",
      seq: 7,
      data: {
        id: "message_native",
        source: { kind: "user" },
        content: [{ type: "text", text: "以后按数据集逐项比较" }],
      },
    }
  );
  await listeners["agent/pre-step"](
    { agent: { session: { id: "acceptcat-exact" } } },
    async () => ({ kind: "continue" })
  );
  assert.equal(
    registrations[0].text({ scope: { session: { id: "acceptcat-exact" } } }),
    "CORRECTED FIXTURE"
  );
  assert(
    requests.some((r) => r.url.endsWith("task-feedback") && r.body.seq === 7)
  );
});
