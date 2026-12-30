import { createHash,randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { copyFile,lstat,mkdir,readFile,rename,unlink,writeFile } from "node:fs/promises";
import path from "node:path";
import type { TaskWorkingFile } from "../../../packages/contracts/src/team-work";

export type WorkingFileAnchor = TaskWorkingFile & { localName: string; uploadEnabled?:true };
export type WorkingFileTransport = {
  list:()=>Promise<{files:TaskWorkingFile[];canWrite:boolean}>;
  fetch:(file:TaskWorkingFile)=>Promise<{file:TaskWorkingFile;contentBase64:string}>;
  push:(name:string,base:{id:string;version:number}|null,contentBase64:string,key:string)
    =>Promise<{file:TaskWorkingFile;head:TaskWorkingFile}>;
};
export type WorkingFileSyncResult={files:WorkingFileAnchor[];changes:number;conflicts:number};
const limit=10*1024*1024;
const sha=(bytes:Buffer|string)=>createHash("sha256").update(bytes).digest("hex");
const keyFor=(name:string)=>name.replace(/\\/g,"/").normalize("NFC").toLowerCase();
const reserved=/^(?:execution-|delivery-|revision-|method-|shared-version-)/i;
const legalPath=(name:string)=>!!name&&name.length<=220&&!path.isAbsolute(name)&&name.split(/[\\/]/).length<=4&&
  !name.split(/[\\/]/).some(p=>!p||p.startsWith(".")||p.length>200||/[<>:"|?*\u0000-\u001f]|[. ]$/.test(p)||
    /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(p));
export function workingFileCanSync(name:string) {
  return legalPath(name)&&!reserved.test(name);
}

type Filesystem = {
  resolve:(name:string,create?:boolean)=>Promise<string>;
  authorize:()=>Promise<void>;
};
async function snapshot(fs:Filesystem,name:string){
  if(!legalPath(name))throw Error("任务工作文件路径无效。");
  try{
    const file=await fs.resolve(name),stat=await lstat(file);
    if(!stat.isFile()||stat.nlink!==1)throw Error("请选择任务中的普通工作文件。");
    if(stat.size<1||stat.size>limit)throw Error("工作文件同步支持 1 字节至 10 MiB。");
    const bytes=await readFile(file);
    if(bytes.length!==stat.size)throw Error("工作文件正在修改，请保存后重试。");
    return {bytes,sha256:sha(bytes)};
  }catch(error){
    if((error as NodeJS.ErrnoException).code!=="ENOENT")throw error;
  }
}

async function put(fs:Filesystem,name:string,bytes:Buffer,expected?:string){
  const parts=name.split(/[\\/]/);
  for(let depth=1;depth<parts.length;depth++){
    const directory=await fs.resolve(parts.slice(0,depth).join(path.sep),true);
    await mkdir(directory).catch((error:NodeJS.ErrnoException)=>{if(error.code!=="EEXIST")throw error;});
  }
  const file=await fs.resolve(name,true);
  const install=async()=>{
    const temp=file+".sync-new-"+randomUUID();
    await writeFile(temp,bytes,{flag:"wx",mode:0o600});
    try{
      await fs.authorize();
      await copyFile(temp,file,constants.COPYFILE_EXCL);
      return true;
    }catch(error){if((error as NodeJS.ErrnoException).code==="EEXIST")return false;throw error;}
    finally{await unlink(temp);}
  };
  if(!expected)return install();
  const previous=await snapshot(fs,name);
  if(previous?.sha256!==expected)return false;
  const old=file+".sync-"+randomUUID();
  await fs.authorize();
  await rename(file,old);
  let installed=false,originalVerified=false;
  try{
    const saved=await readFile(old);
    originalVerified=sha(saved)===expected;
    if(!originalVerified)return false;
    installed=await install();
    return installed;
  }finally{
    if(installed)await unlink(old);
    else{
      const restored=await copyFile(old,file,constants.COPYFILE_EXCL).then(()=>true).catch((error:NodeJS.ErrnoException)=>{
        if(error.code==="EEXIST")return false;
        throw error;
      });
      if(restored||originalVerified)await unlink(old);
    }
  }
}

/** Only explicit selections or previously enabled anchors may upload. */
export async function synchronizeWorkingFiles(
  port:WorkingFileTransport, fs:Filesystem, saved:WorkingFileAnchor[], selected?:string,
):Promise<WorkingFileSyncResult>{
  const listing=await port.list(),files=new Map(listing.files.map(file=>[file.id,file]));
  const anchors=new Map(saved.map(anchor=>[anchor.id,anchor]));
  const mayReplace=new Map<string,string>();
  const uploadedConflicts=new Set<string>();
  let changes=0,conflicts=0;
  const selectedAnchor=selected?saved.find(anchor=>keyFor(anchor.localName)===keyFor(selected)):undefined;
  if(selected&&!selectedAnchor&&!workingFileCanSync(selected))throw Error("请选择普通任务工作文件；授权执行和交付快照使用各自的流程。");
  if(selected&&!listing.canWrite)throw Error("当前任务文件只读。");
  const upload=selected?(selectedAnchor?[selectedAnchor]:[{name:selected,localName:selected}]):saved.filter(file=>file.uploadEnabled);
  function latest(file:TaskWorkingFile){
    if((files.get(file.id)?.version??0)<=file.version)files.set(file.id,file);
  }
  if(listing.canWrite)for(const anchor of upload){
    const local=await snapshot(fs,anchor.localName);
    if(!local&&selected)throw Error("所选工作文件不存在。");
    if(!local)continue;
    if("sha256" in anchor&&local.sha256===anchor.sha256){
      if(selected)anchors.set(anchor.id,{...anchor,uploadEnabled:true});
      continue;
    }
    const base="id" in anchor?{id:anchor.id,version:anchor.version}:null;
    const name=anchor.name.replace(/\\/g,"/"),key=sha(JSON.stringify([name,base,local.sha256]));
    const {file,head}=await port.push(name,base,local.bytes.toString("base64"),key);
    changes++;
    latest(file);
    latest(head);
    if(file.id===head.id)anchors.set(file.id,{...file,localName:anchor.localName,uploadEnabled:true});
    else{
      conflicts++;
      uploadedConflicts.add(file.id);
      mayReplace.set(head.id,local.sha256);
      const previous=anchors.get(head.id);
      if(previous){const {uploadEnabled:_,...readOnly}=previous;anchors.set(head.id,readOnly);}
    }
  }
  const ordered=[...files.values()].sort((a,b)=>Number(uploadedConflicts.has(b.id))-Number(uploadedConflicts.has(a.id)));
  for(const remote of ordered){
    if(!workingFileCanSync(remote.name))throw Error("远端工作文件路径无效。");
    const known=anchors.get(remote.id);
    const localName=known?.localName??remote.name;
    const local=await snapshot(fs,localName);
    if(local?.sha256===remote.sha256){
      anchors.set(remote.id,{...remote,localName,...(known?.uploadEnabled?{uploadEnabled:true as const}:{})});
      continue;
    }
    if(known?.sha256===remote.sha256&&local)continue;
    const received=await port.fetch(remote);
    const bytes=Buffer.from(received.contentBase64,"base64");
    if(received.file.id!==remote.id||received.file.version!==remote.version||bytes.length!==remote.byteLength||sha(bytes)!==remote.sha256)
      throw Error("远端工作版本校验失败。");
    let placed=localName;
    const clean=local?.sha256===known?.sha256||local?.sha256===mayReplace.get(remote.id);
    if(local&&!clean||!await put(fs,localName,bytes,local?.sha256)){
      const folder="shared-version-"+remote.id;
      placed=path.join(folder,path.basename(remote.name));
      const copy=await snapshot(fs,placed);
      if(copy&&copy.sha256!==remote.sha256)placed=path.join(folder,"v"+remote.version+"-"+path.basename(remote.name));
      const already=await snapshot(fs,placed);
      if(already?.sha256!==remote.sha256&&!await put(fs,placed,bytes))
        throw Error("工作文件的冲突副本路径已被占用。");
      conflicts++;
    }
    anchors.set(remote.id,{...remote,localName:placed,...(known?.uploadEnabled?{uploadEnabled:true as const}:{})});
    changes++;
  }
  return {files:[...anchors.values()],changes,conflicts};
}
