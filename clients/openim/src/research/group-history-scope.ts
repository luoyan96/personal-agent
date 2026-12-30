import type { MessageItem } from '@openim/wasm-client-sdk';
import { researchPointer } from './chat-timeline';

export type GroupHistoryBoundary = { messageFloor:number; joinedAtMs:number };

export function inGroupHistory(message:MessageItem,boundary:GroupHistoryBoundary) {
  const pointer=researchPointer(message);
  if(pointer)return pointer.sequence>boundary.messageFloor;
  if(!boundary.joinedAtMs)return true;
  if(message.sendTime<=boundary.joinedAtMs||!Number.isFinite(message.sendTime))return false;
  const quote=message.quoteElem?.quoteMessage;
  const quotePointer=quote&&researchPointer(quote);
  return !quote||(quotePointer?quotePointer.sequence>boundary.messageFloor:Number.isFinite(quote.sendTime)&&quote.sendTime>boundary.joinedAtMs);
}
