import { followupWriteRefused } from './personal-command-intent.js'
import { PersonalTaskTime } from '@research-agent-platform/contracts'

type LocalTime={year:number;month:number;day:number;hour:number;minute:number}
export function parts(at:number,timeZone:string):LocalTime{
 const p=new Intl.DateTimeFormat('en-CA',{timeZone,year:'numeric',month:'2-digit',day:'2-digit',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).formatToParts(at)
 const get=(key:string)=>Number(p.find(v=>v.type===key)!.value)
 return {year:get('year'),month:get('month'),day:get('day'),hour:get('hour'),minute:get('minute')}
}

// Resolve only expressions with calendar boundaries. Preserve looser words and
// ranges with an unspecified locale as the user's original text.
const broadTime = /\d{4}-\d{2}-\d{2}\s*(?:至|到|~|–|—|to)\s*\d{4}-\d{2}-\d{2}|(?:下下周|下周|本周|这周|下个月|下月|这个月|本月)(?:之前|以后|上旬|中旬|下旬|初|末|底|前|后|内)?|(?:今天|明天|后天)(?:早上|上午|中午|下午|晚上)|月底前|近期|最近|尽快|抽空|有空(?:时)?|过几天|\b(?:(?:this|next) (?:week|month)|soon|sometime)\b/giu
export function quotedTaskTime(text:string){
 const value=text.trim()
 for(const match of value.matchAll(broadTime)){
  const rest=value.slice(match.index+match[0].length)
  if(!/^(?:[一二三四五六日天\d]|末|初|底|中|之前|以后|前|后|\s+(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b)/iu.test(rest))return match[0]
 }
 return undefined
}

export function personalTaskTime(text:string,timeZone:string,at:number):PersonalTaskTime{
 const expression=text.trim().toLowerCase().replace(/内$/u,'')
 const {year,month,day}=parts(at,timeZone)
 const today=new Date(Date.UTC(year,month-1,day))
 const shift=(days:number)=>new Date(Date.UTC(year,month-1,day+days))
 const date=(value:Date)=>value.toISOString().slice(0,10)
 let range:PersonalTaskTime['range']=null
 const weekOffset = /^(?:本周|这周|this week)$/u.test(expression) ? 0 : /^(?:下周|next week)$/u.test(expression) ? 7 : expression==='下下周' ? 14 : null
 const monthOffset = /^(?:这个月|本月|this month)$/u.test(expression) ? 0 : /^(?:下个月|下月|next month)$/u.test(expression) ? 1 : null
 const period=/^(今天|明天|后天)(?:早上|上午|中午|下午|晚上)$/u.exec(expression)
 const weekday=/^(下周|本周|这周|周|星期)([一二三四五六日天])$/u.exec(expression)
 if(weekOffset!==null){
  const first=1-(today.getUTCDay()||7)+weekOffset
  range={start:date(shift(first)),end:date(shift(first+6))}
 }else if(monthOffset!==null){
  range={start:date(new Date(Date.UTC(year,month-1+monthOffset,1))),end:date(new Date(Date.UTC(year,month+monthOffset,0)))}
 }else if(weekday){
  const dayOfWeek=Math.min('一二三四五六日天'.indexOf(weekday[2]!)+1,7)
  const difference=dayOfWeek-(today.getUTCDay()||7)
  const next=weekday[1]==='下周'||((weekday[1]==='周'||weekday[1]==='星期')&&difference<0)
  const day=date(shift(difference+(next?7:0)))
  range={start:day,end:day}
 }else if(period||['今天','明天','后天'].includes(expression)){
  const day=date(shift(['今天','明天','后天'].indexOf(period?.[1]??expression)))
  range={start:day,end:day}
 }else{
  const explicit=/^(\d{4}-\d{2}-\d{2})\s*(?:至|到|~|–|—|to)\s*(\d{4}-\d{2}-\d{2})$/u.exec(expression)
  if(explicit){
   const parsed=PersonalTaskTime.shape.range.safeParse({start:explicit[1],end:explicit[2]})
   if(parsed.success)range=parsed.data
  }
 }
 return PersonalTaskTime.parse({text,range})
}
function chineseNumber(v:string){if(/^\d+$/.test(v))return Number(v);const digits='零一二三四五六七八九';if(v==='两')return 2;if(v.includes('十')){const [a,b]=v.split('十');return (a?digits.indexOf(a):1)*10+(b?digits.indexOf(b):0)}return digits.indexOf(v)}
// Check every plausible UTC offset around the local date. Zero matches is a DST
// gap; two matches is an overlap. Neither silently chooses an instant.
export function localInstant(local:LocalTime,timeZone:string):number|null{
 const nominal=Date.UTC(local.year,local.month-1,local.day,local.hour,local.minute)
 const check=new Date(nominal);if(check.getUTCFullYear()!==local.year||check.getUTCMonth()+1!==local.month||check.getUTCDate()!==local.day||local.hour<0||local.hour>23||local.minute<0||local.minute>59)return null
 const offsets=new Set<number>()
 for(let delta=-36;delta<=36;delta+=6){const at=nominal+delta*3600000,p=parts(at,timeZone);offsets.add(Date.UTC(p.year,p.month-1,p.day,p.hour,p.minute)-at)}
 const matches=[...offsets].map(offset=>nominal-offset).filter(at=>{const p=parts(at,timeZone);return Object.keys(local).every(k=>p[k as keyof LocalTime]===local[k as keyof LocalTime])})
 return matches.length===1?matches[0]!:null
}
const reminderAction=/^(?:请(?:你)?\s*)?(?:提醒我|帮我提醒|跟进)\s*/u
export function parseFollowupTime(text:string,timeZone:string,now=Date.now()):{due:number;body:string;remind:boolean}|null{
 if(followupWriteRefused(text))return null
 let value=text.trim(),remind=reminderAction.test(value)
 value=value.replace(reminderAction,'').replace(/^在\s*/,'')
 const result=(due:number,rest:string)=>{
  const action=rest.trim()
  const body=action.replace(reminderAction,'').trim().replace(/[。.]$/u,'').trim()
  // Keep a bare time parser for project deadlines. Scheduling callers still
  // have to establish what action the user explicitly requested.
  return Number.isFinite(due)&&body.length>0&&body.length<=1000?{due,body,remind:remind||reminderAction.test(action)}:null
 }
 const iso=/^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:\d{2}))\s+(.{1,1000})$/.exec(value)
 if(iso){const stamp=iso[1]!,n=stamp.match(/^([0-9]{4})-([0-9]{2})-([0-9]{2})T([0-9]{2}):([0-9]{2})/)!;const [year,month,day,hour,minute]=n.slice(1).map(Number),calendar=new Date(Date.UTC(year!,month!-1,day!));if(calendar.getUTCFullYear()!==year||calendar.getUTCMonth()+1!==month||calendar.getUTCDate()!==day||hour!>23||minute!>59)return null;return result(Date.parse(stamp),iso[2]!)}
 const date=/^(今天|明天|后天|\d{4}-\d{1,2}-\d{1,2}|\d{4}年\d{1,2}月\d{1,2}日)\s*/.exec(value);if(!date)return null
 let base=parts(now,timeZone);const d=date[1]!
 if(['今天','明天','后天'].includes(d)){const day=new Date(Date.UTC(base.year,base.month-1,base.day+['今天','明天','后天'].indexOf(d)));base={...base,year:day.getUTCFullYear(),month:day.getUTCMonth()+1,day:day.getUTCDate()}}
 else {const n=d.match(/\d+/g)!.map(Number);base={...base,year:n[0]!,month:n[1]!,day:n[2]!}}
 value=value.slice(date[0].length)
 const time=/^(凌晨|早上|上午|中午|下午|晚上)?\s*(\d{1,2}|[零一二两三四五六七八九十]{1,3})(?::(\d{2})|点(?:(半)|(?:(\d{1,2}|[零一二三四五六七八九十]{1,3})分)?)?)\s*/.exec(value);if(!time)return null
 let hour=chineseNumber(time[2]!),minute=time[3]?Number(time[3]):time[4]?30:time[5]?chineseNumber(time[5]):0
 if(time[1]){if(hour<1||hour>12)return null;if(['下午','晚上'].includes(time[1])&&hour<12)hour+=12;if(['凌晨','早上','上午'].includes(time[1])&&hour===12)hour=0;if(time[1]==='中午'&&hour<11)hour+=12}
 const due=localInstant({...base,hour,minute},timeZone)
 return due===null?null:result(due,value.slice(time[0].length))
}
export function reminderRequest(text:string,timeZone:string,now=Date.now()):{due:number;body:string}|null{
 const parsed=parseFollowupTime(text,timeZone,now)
 return parsed?{due:parsed.due,body:parsed.body}:null
}
export function displayReminderTime(at:string,timeZone:string){return new Intl.DateTimeFormat('zh-CN',{timeZone,year:'numeric',month:'long',day:'numeric',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(Date.parse(at))}
