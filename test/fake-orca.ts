// A small stand-in for the Orca side: it says hello, polls, confirms and reports turns the way Orca
// v1.4.323 does, and reads every answer with that version's own client code.
import assert from 'node:assert/strict'
import {
  ConnectorDelivery,
  ConnectorHelloResponse,
  ConnectorPollResponse,
  requestConnector
} from './orca-client.generated.mjs'
import * as z from 'zod'

export type Delivery = {
  kind: string
  deliveryId: string
  conversation: { source: 'slack'; externalId: string }
  [field: string]: unknown
}
type Method = 'GET' | 'POST' | 'PUT' | 'DELETE'

export class FakeOrca {
  helloRev = 0
  features: string[] = []
  hostName = 'example'
  /** As Orca with more than 20 bots, until it knows what the server takes. */
  leavesBotsOut = false
  orcaVersion = '1.4.323'
  private seq = 0
  private turn = 1_800_000_000_000

  constructor(
    public origin: string,
    private readonly token: string,
    readonly bots: { id: string; members: string[]; name?: string; botPurpose?: string }[] = [{ id: 'bot-1', members: [] }]
  ) {}

  /** One call as Orca makes it; `schema` is what Orca expects back, undefined for a 204. */
  call(method: Method, path: string, body?: unknown, schema: object = z.undefined()) {
    return requestConnector(
      { fetchImpl: fetch, url: this.origin + path, method, body, token: this.token },
      schema as never
    ) as Promise<
      | { ok: true; value: any }
      | { ok: false; status: number | null; error: string | null; message?: string }
    >
  }

  /** A hello as the server answers it, taken or not. */
  sayHello() {
    return this.call(
      'PUT',
      '/v1/connector/hello',
      {
        v: 1,
        contract: 1,
        orcaVersion: this.orcaVersion,
        platform: 'linux',
        runtime: 'desktop',
        hostName: this.hostName,
        agents: [],
        projects: [],
        promptKinds: ['approval', 'question'],
        features: ['answer', 'cancel', 'reply', 'replies.outbox'],
        sources: ['slack'],
        bots: this.leavesBotsOut ? undefined : this.bots.map((bot) => ({
          name: 'Reviewer',
          agent: 'claude',
          paused: false,
          sharedAppWorkspaces: [],
          ...bot
        })),
        triggers: [],
        triggersTruncated: false
      },
      ConnectorHelloResponse
    )
  }

  async hello(): Promise<void> {
    const said = await this.sayHello()
    assert.ok(said.ok, 'hello')
    this.helloRev = said.value.helloRev
    this.features = said.value.features
    this.seq = 0
    await this.events({ kind: 'snapshot', conversations: [] })
  }

  poll() {
    return this.call(
      'POST',
      '/v1/connector/poll',
      { v: 1, helloRev: this.helloRev },
      ConnectorPollResponse
    )
  }

  /** The deliveries of one poll, each as Orca reads it: one it can't read fails here. */
  async deliveries(): Promise<Delivery[]> {
    const polled = await this.poll()
    assert.ok(polled.ok, 'poll')
    return polled.value.deliveries.map((raw: unknown) => (ConnectorDelivery as z.ZodType<Delivery>).parse(raw))
  }

  async ack(...acks: object[]): Promise<void> {
    const sent = await this.call('POST', '/v1/connector/acks', {
      v: 1,
      helloRev: this.helloRev,
      acks
    })
    assert.ok(sent.ok, 'acks')
  }

  async events(...events: object[]): Promise<void> {
    const sent = await this.call('POST', '/v1/connector/events', {
      v: 1,
      helloRev: this.helloRev,
      seq: this.seq++,
      events
    })
    assert.ok(sent.ok, 'events')
  }

  accept(delivery: Delivery): Promise<void> {
    return this.ack(received(delivery), done(delivery))
  }

  /** Runs a turn for a message and answers it, reported as Orca does to a server with replies.outbox. */
  async answer(delivery: Delivery, prose: string): Promise<void> {
    const { conversation, deliveryId } = delivery
    const pane = { conversation, paneKey: `chat:${conversation.externalId}`.slice(0, 128) }
    const turnId = this.turn++
    await this.events(
      { ...pane, kind: 'linked', agent: 'claude' },
      { ...pane, kind: 'turn-started', at: turnId, deliveryId }
    )
    await this.events(
      {
        ...pane,
        kind: 'turn-ended',
        turnId,
        at: turnId + 1,
        stopReason: 'success',
        origin: 'delivery',
        stateOnly: true
      },
      {
        kind: 'reply',
        conversation,
        deliveryIds: [deliveryId],
        answerDeliveryId: deliveryId,
        outcome: 'answered',
        prose,
        turnId
      }
    )
  }
}

export const received = ({ deliveryId }: Delivery) => ({ deliveryId, step: 'received' })
export const done = ({ deliveryId }: Delivery, result: object = { outcome: 'accepted' }) => ({
  deliveryId,
  step: 'done',
  result
})
