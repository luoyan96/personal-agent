import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import vm from "node:vm";
import ts from "typescript";

test("folder index reads on demand, searches terms, and reveals only the exact local version", async () => {
  const source = {id:"folder",name:"Reports",version:3};
  const latest = { sourceId:source.id,sourceName:source.name,fileId:"report",revision:"b".repeat(64),
    relativePath:"project/report.txt",latest:true,uploadedAt:"2026-12-01T12:00:00Z",designation:"unconfirmed" };
  const earlier = {...latest,revision:"a".repeat(64),latest:false,designation:"formal"};
  const local = {files:[{id:latest.fileId,relativePath:latest.relativePath,revision:latest.revision,status:"excerpt"}]};
  const records = [
    {id:"current",purpose:"facts",truncated:true,liveSourceCount:2,references:[latest],related:[]},
    {id:"history",purpose:"facts",truncated:true,liveSourceCount:0,references:[earlier],related:[]},
  ];
  const args = [], requests = [], revealed = [], states = [];
  let cursor = 0;
  const jsx = (type,props) => ({type,props});
  const imports = {
    "antd": {Button:"Button",Input:{Search:"Search"},Tag:"Tag",Select:"Select",Space:"Space",Alert:"Alert",Empty:"Empty"},
    "react/jsx-runtime": {jsx,jsxs:jsx,Fragment:"Fragment"},
    "react": {useState(initial) {
      const at = cursor++;
      if (!(at in states)) states[at] = initial;
      return [states[at],value=>{ states[at] = value; }];
    }},
    "./useResearchRead": {useResearchRead(read,identity,enabled) {
      args.push({read,identity,enabled});
      return {data:enabled ? records : undefined};
    }},
    "./api": {researchApi:async (name,options)=>{
      requests.push({name,options});
      return {data:records};
    }},
  };
  const module = {exports:{}};
  const text = await readFile(new URL("../src/research/LearningDocumentIndex.tsx",import.meta.url),"utf8");
  const compiled = ts.transpileModule(text,{
    compilerOptions:{target:ts.ScriptTarget.ES2022,module:ts.ModuleKind.CommonJS,jsx:ts.JsxEmit.ReactJSX},
  }).outputText;
  vm.runInNewContext(compiled,{
    module,exports:module.exports,require:name=>imports[name],
    window:{electronAPI:{libraryLearning:{reveal:(...location)=>revealed.push(location)}}},
  });
  const render = () => {
    cursor = 0;
    return module.exports.LearningDocumentIndex({ source,local,busy:false,run:(_id,action)=>action() });
  };
  const flatten = (node) => !node || typeof node!=="object" ? [] : Array.isArray(node) ? node.flatMap(flatten) :
    [node,...flatten(node.props.children)];
  const closed = render();
  assert.equal(args.at(-1).enabled,false);
  assert.equal(flatten(closed).some(node=>node.type==="Search"),false);
  closed.props.onToggle({currentTarget:{open:true}});
  const open = flatten(render());
  assert.equal(args.at(-1).enabled,true);
  assert(open.some(node=>node.type==="Tag" && node.props.children==="仅有部分文字"));
  const links = open.filter(node=>node.type==="Button" && node.props.type==="link");
  assert.equal(links.length,1);
  links[0].props.onClick();
  assert.deepEqual(revealed,[[source.id,latest.fileId,latest.revision]]);
  open.find(node=>node.type==="Search").props.onSearch("  实验结果  ");
  const searched = flatten(render());
  await args.at(-1).read(new AbortController().signal);
  assert.equal(requests.at(-1).name,"learningDocuments");
  assert.equal(requests.at(-1).options.query.query,"实验结果");
  searched.find(node=>node.type==="Select" && node.props.value==="formal").props.onChange("reference");
  assert.equal(requests.at(-1).name,"setLearningDocumentDesignation");
  assert.equal(requests.at(-1).options.body.revision,earlier.revision);
  assert.equal(requests.at(-1).options.body.expectedVersion,3);
});
