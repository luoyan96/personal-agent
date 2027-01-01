import { randomUUID } from 'node:crypto'
import type { DatabaseSync } from 'node:sqlite'
import { AndroidFcm } from './android-fcm.js'
import { AndroidJPush } from './android-jpush.js'
import type { AndroidPushProvider, AndroidPushProviderName, AndroidPushResult } from './android-push-provider.js'
import { authorizeAssistantProactiveDelivery } from './personal-priority-worker.js'
import { ChatService } from './chat.js'
import type { Config } from './config.js'
import { transaction } from './database.js'
import { ApiError } from './errors.js'
import { serviceFor } from './execution-worker.js'
import { waitForWorkerDatabase } from './worker-database.js'

const leaseMs = 30_000
const maxAttempts = 8

type Job = {
  message_id: string
  installation_id: string
  binding_id: string
  provider: AndroidPushProviderName
  expires_at: number
  attempts: number
}
type Claim = Job & { lease: string; leaseUntil: number }

export class AndroidPushWorker {
  constructor(
    readonly db: DatabaseSync,
    readonly config: Config,
    readonly providers: Partial<Record<AndroidPushProviderName, AndroidPushProvider>> = {
      fcm: config.androidFcmCredentialsFile ? new AndroidFcm(config.androidFcmCredentialsFile) : undefined,
      jpush: config.androidJPushCredentialsFile ? new AndroidJPush(config.androidJPushCredentialsFile) : undefined,
    },
    readonly clock = Date.now,
    readonly random = Math.random,
  ) {}

  async tick() {
    if (!this.providers.fcm && !this.providers.jpush) return false
    const claim = transaction(this.db, () => this.claim(this.clock()))
    if (claim === undefined) return false
    if (claim === null) return true

    // Obtaining OAuth credentials can await the network. Recheck the policy,
    // unread message and exact device binding immediately before submitting.
    const provider = this.providers[claim.provider]!
    let send: Awaited<ReturnType<AndroidPushProvider['authorize']>>
    try {
      send = await provider.authorize()
    } catch {
      await waitForWorkerDatabase(() => this.settle(claim, { outcome: 'retry' }))
      return true
    }
    const target = await waitForWorkerDatabase(() => transaction(this.db, () => this.target(claim, this.clock())))
    if (!target) return true

    let result: AndroidPushResult
    try {
      result = await send(target.token, {
        type: 'deepchat.assistant.push.v1',
        conversationId: target.conversationId,
        messageId: claim.message_id,
        bindingId: claim.binding_id,
      }, target.ttl)
    } catch {
      result = { outcome: 'retry' }
    }
    await waitForWorkerDatabase(() => this.settle(claim, result))
    return true
  }

  private claim(at: number): Claim | null | undefined {
    this.db.prepare(`UPDATE android_assistant_push_jobs SET status='discarded',lease_id=NULL
      WHERE status='pending' AND (expires_at<=? OR EXISTS (SELECT 1 FROM assistant_progress_deliveries p
        JOIN im_message_outbox o ON o.message_id=p.message_id AND o.status='denied' WHERE p.message_id=android_assistant_push_jobs.message_id))`).run(at)
    const job = this.db.prepare(`SELECT j.message_id,j.installation_id,j.binding_id,j.provider,j.expires_at,j.attempts
      FROM android_assistant_push_jobs j WHERE j.status='pending' AND j.available_at<=?
        AND (NOT EXISTS (SELECT 1 FROM assistant_progress_deliveries p WHERE p.message_id=j.message_id)
          OR EXISTS (SELECT 1 FROM im_message_outbox o WHERE o.message_id=j.message_id AND o.status IN ('sent','mirrored')))
        AND ((provider='fcm' AND ?) OR (provider='jpush' AND ?))
      ORDER BY available_at,rowid LIMIT 1`).get(at, Number(!!this.providers.fcm), Number(!!this.providers.jpush)) as Job | undefined
    if (!job) return
    const lease = randomUUID()
    const leaseUntil = at + leaseMs
    this.db.prepare(`UPDATE android_assistant_push_jobs SET lease_id=?,available_at=?,attempts=attempts+1
      WHERE message_id=? AND binding_id=?`).run(lease, leaseUntil, job.message_id, job.binding_id)
    const claim = { ...job, attempts: job.attempts + 1, lease, leaseUntil }
    if (claim.attempts > maxAttempts) {
      this.finish(claim, 'failed', at)
      return null
    }
    // Filter invalid bindings and account policy before contacting the provider.
    if (!this.target(claim, at)) return null
    return claim
  }

  private target(claim: Claim, at: number) {
    if (claim.leaseUntil <= at) return
    const row = this.db.prepare(`SELECT p.member_id,d.registration_token,m.conversation_id
      FROM android_assistant_push_jobs j
      JOIN assistant_proactive_deliveries p ON p.message_id=j.message_id
      JOIN chat_messages m ON m.id=p.message_id
      JOIN android_push_devices d ON d.installation_id=j.installation_id AND d.binding_id=j.binding_id
        AND d.member_id=p.member_id AND d.provider=j.provider
      JOIN auth_accounts a ON a.member_id=d.member_id AND a.disabled=0
      JOIN sessions s ON s.token_hash=d.session_hash AND s.member_id=d.member_id AND s.revoked_at IS NULL
      LEFT JOIN chat_viewer_states v ON v.member_id=p.member_id AND v.conversation_id=m.conversation_id
      LEFT JOIN chat_message_retractions r ON r.message_id=m.id
      WHERE j.message_id=? AND j.binding_id=? AND j.lease_id=? AND j.status='pending'
        AND (NOT EXISTS (SELECT 1 FROM assistant_progress_deliveries p WHERE p.message_id=j.message_id)
          OR EXISTS (SELECT 1 FROM im_message_outbox o WHERE o.message_id=j.message_id AND o.status IN ('sent','mirrored')))
        AND j.available_at>? AND j.expires_at>? AND m.sequence>COALESCE(v.read_sequence,0) AND r.message_id IS NULL`)
      .get(claim.message_id, claim.binding_id, claim.lease, at, at)
    if (row && typeof row.registration_token === 'string') {
      try {
        const chat = new ChatService(serviceFor(this.db, String(row.member_id), this.config).c, this.config)
        const message = chat.projectedMessage(claim.message_id)
        authorizeAssistantProactiveDelivery(chat, message, at)
        return { token: row.registration_token, conversationId: String(row.conversation_id), ttl: Math.ceil((claim.expires_at - at) / 1000) }
      } catch (error) {
        if (!(error instanceof ApiError)) throw error
      }
    }
    this.finish(claim, 'discarded', at)
  }

  private settle(claim: Claim, result: AndroidPushResult) {
    transaction(this.db, () => {
      const at = this.clock()
      if (result.outcome === 'unregistered') {
        // A token rotation or account switch may have replaced the binding during the HTTP call.
        this.db.prepare(`UPDATE android_push_devices SET registration_token=NULL,binding_id=NULL,session_hash=NULL,updated_at=?
          WHERE installation_id=? AND binding_id=? AND provider=? AND EXISTS (
            SELECT 1 FROM android_assistant_push_jobs WHERE message_id=? AND binding_id=? AND lease_id=? AND status='pending'
          )`).run(new Date(at).toISOString(), claim.installation_id, claim.binding_id, claim.provider,
            claim.message_id, claim.binding_id, claim.lease)
      }
      if (result.outcome === 'retry') {
        // FCM's quota backoff starts at a minute. Jitter spreads simultaneous retries.
        const backoff = 60_000 * 2 ** (claim.attempts - 1)
        const available = at + Math.max(result.retryAfterMs ?? 0, backoff) + Math.floor(this.random() * 15_000)
        if (claim.attempts < maxAttempts && available < claim.expires_at) this.finish(claim, 'pending', available)
        else this.finish(claim, 'failed', at)
      } else {
        this.finish(claim, result.outcome === 'unregistered' ? 'discarded' : result.outcome, at)
      }
    })
  }

  private finish(claim: Claim, status: 'pending' | 'accepted' | 'discarded' | 'failed', at: number) {
    this.db.prepare(`UPDATE android_assistant_push_jobs SET status=?,available_at=?,lease_id=NULL
      WHERE message_id=? AND binding_id=? AND lease_id=? AND status='pending'`)
      .run(status, at, claim.message_id, claim.binding_id, claim.lease)
  }
}
