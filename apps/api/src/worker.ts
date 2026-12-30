import { FeedbackWorker } from './feedback-worker.js'
import { processGuard } from './process-guard.js'
import { readConfig } from './config.js'
import { openDatabase,checkDatabase } from './database.js'
import { ExecutionWorker } from './execution-worker.js'
import { ChatWorker } from './chat-worker.js'
import { OpenImWorker } from './openim-worker.js'
import { PersonalFollowupWorker } from './personal-followups.js'
import { AssistantGreetingWorker } from './assistant-greetings.js'
import { AndroidPushWorker } from './android-push-worker.js'
import { AssistantProjectWorker } from './assistant-projects.js'
import { CommunityCatalogWorker } from './community-catalog.js'
import { TaskInvitationWorker } from './task-invitation.js'
import { MemoryCompressionWorker } from './memory-compression-worker.js'
import { TopicCuratorWorker } from './topic-curator-worker.js'
import { ScopedMemoryWorker } from './scoped-memory-worker.js'
import { waitForWorkerDatabase, workerStep } from './worker-database.js'
import { runWorkerStages } from './worker-scheduler.js'
import { PersonalPriorityWorker } from './personal-priority-worker.js'
import { AssistantProgressWorker } from './assistant-progress-worker.js'
import { LibraryLearningWorker } from './library-learning-worker.js'
const config=readConfig()
const releaseProcess=processGuard(config.databasePath);process.once('exit',releaseProcess)
const db=openDatabase(config.databasePath)
// Yield during competing API writes instead of blocking lease timers for 2s.
db.exec('PRAGMA busy_timeout=50')
await waitForWorkerDatabase(() => checkDatabase(db))
const stopping=new AbortController()
const catalogWorker=new CommunityCatalogWorker(db,config)
const feedbackWorker = new FeedbackWorker(db, config)
const stop=()=>stopping.abort()
stopping.signal.addEventListener('abort', () => catalogWorker.close(), { once: true })
process.once('SIGINT',stop);process.once('SIGTERM',stop)
const worker=new ExecutionWorker(db,config)
const chatWorker=new ChatWorker(db,config)
const imWorker=new OpenImWorker(db,config)
const followupWorker=new PersonalFollowupWorker(db,config)
const greetingWorker=new AssistantGreetingWorker(db,config)
const pushWorker = new AndroidPushWorker(db,config)
const projectWorker=new AssistantProjectWorker(db,config)
const invitationWorker=new TaskInvitationWorker(db,config)
const memoryWorker=new MemoryCompressionWorker(db,config)
const topicWorker=new TopicCuratorWorker(db,config)
const scopedMemoryWorker=new ScopedMemoryWorker(db,config)
const priorityWorker=new PersonalPriorityWorker(db,config)
const progressWorker=new AssistantProgressWorker(db,config,Date.now,undefined,stopping.signal)
const libraryLearningWorker = new LibraryLearningWorker(db,config,Date.now,undefined,stopping.signal)
const once = process.argv.includes('--once')
console.log('B3 worker started; task invitation notices enabled; historical notification kinds remain dormant.')
const bestEffort = (operation: () => Promise<boolean>, message: string) => async () => {
  try { return await operation() } catch {
    console.error(message)
    return false
  }
}
try {
  await runWorkerStages({
    catalog: bestEffort(() => catalogWorker.tick(), 'Community catalog synchronization failed; prior catalog preserved.'),
    memory: bestEffort(() => memoryWorker.tick(), 'Assistant memory compression failed; prior memories preserved.'),
    topic: bestEffort(() => topicWorker.tick(), 'Assistant topic curation failed; prior topics preserved.'),
    scopedMemory: bestEffort(() => scopedMemoryWorker.tick(), 'Scoped memory reconciliation failed.'),
    libraryLearning: bestEffort(() => workerStep('LIBRARY_LEARNING', () => libraryLearningWorker.tick()), 'Library learning background worker unavailable.'),
    priority: bestEffort(() => workerStep('PRIORITY', () => priorityWorker.tick()), 'Personal priority background worker unavailable.'),
    invitation: () => workerStep('INVITATION', () => invitationWorker.tick()),
    reminder: () => workerStep('FOLLOWUP', () => followupWorker.tick()),
    greeting: bestEffort(() => workerStep('GREETING', () => greetingWorker.tick()), 'Assistant greeting worker unavailable.'),
    project: () => workerStep('PROJECT', () => projectWorker.tick()),
    progress: bestEffort(() => workerStep('ASSISTANT_PROGRESS', () => progressWorker.tick()), 'Assistant project follow-up unavailable.'),
    chat: () => workerStep('CHAT', () => chatWorker.tick(true)),
    execution: () => workerStep('EXECUTION', () => worker.tick()),
    ...(config.androidFcmCredentialsFile || config.androidJPushCredentialsFile ? {
      push: bestEffort(() => workerStep('ANDROID_PUSH', () => pushWorker.tick()), 'Android assistant push worker unavailable.'),
    } : {}),
    im: () => workerStep('IM', () => imWorker.tick()),
    feedback: bestEffort(() => feedbackWorker.tick(), 'Assistant feedback worker unavailable'),
  }, stopping, { once, chatConcurrency: config.chatWorkerConcurrency })
} finally {
  stop()
  db.close()
}
