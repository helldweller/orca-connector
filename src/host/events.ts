import { z } from 'zod'
import { ConnectorEventSchema, ConnectorPendingPromptSchema } from '../contract/event-messages.js'
import { CONNECTOR_LIMITS } from '../contract/connector-limits.js'
import { ConnectorConversationSchema } from '../contract/connector-wire-scalars.js'
import { EpochMsSchema, OpaqueIdSchema } from '../contract/wire-scalars.js'
import type { ReadEvent } from '../store/store.js'

const Snapshot = z.object({ kind: z.literal('snapshot'), conversations: z.array(z.unknown()) })
const SnapshotEntry = z.object({
  conversation: ConnectorConversationSchema,
  paneKey: OpaqueIdSchema,
  working: z.boolean(),
  turnId: EpochMsSchema.optional().catch(undefined),
  prompt: ConnectorPendingPromptSchema.nullable().optional().catch(undefined)
})

/** Reads a batch one event at a time, and a snapshot one conversation at a time, dropping only what is
 *  unreadable: a refused batch would hold up everything behind it. */
export function readEvents(raw: readonly unknown[]): { events: ReadEvent[]; dropped: number } {
  let dropped = 0
  const events = raw.flatMap((item): ReadEvent[] => {
    const snapshot = Snapshot.safeParse(item)
    if (!snapshot.success) {
      const event = ConnectorEventSchema.safeParse(item)
      if (event.success && event.data.kind !== 'snapshot') {
        return [event.data]
      }
      dropped++
      return []
    }
    // As many as Orca puts in one, newest first.
    const listed = snapshot.data.conversations.slice(0, CONNECTOR_LIMITS.maxSnapshotConversations)
    const conversations = listed.flatMap((entry) => {
      const read = SnapshotEntry.safeParse(entry)
      if (!read.success) {
        dropped++
        return []
      }
      const { conversation, paneKey, working, turnId, prompt } = read.data
      return conversation.source === 'slack'
        ? [{ externalId: conversation.externalId, paneKey, working, turnId, prompt }]
        : []
    })
    return [{ kind: 'snapshot', conversations }]
  })
  return { events, dropped }
}
