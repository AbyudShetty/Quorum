// Work that must wait until a tool's reply has actually been written to the vendor (audit V1).
// `quorum_inbox` marks mail read only once the result carrying it is out of this process: a crash
// or a failed write before then leaves the mail unread, so the next read offers it again
// (at-least-once; a repeat is possible, a loss is not). A request that ends in a JSON-RPC error
// never showed the mail, so its pending work is dropped.
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';

export type RequestId = string | number;

export interface ReplyHooks {
  /** Run `work` after the reply to request `id` has been written. */
  after(id: RequestId, work: () => Promise<void>): void;
  /** The transport, with replies followed by their pending work. */
  wrap<T extends Transport>(transport: T): T;
}

export const createReplyHooks = (): ReplyHooks => {
  const pending = new Map<RequestId, (() => Promise<void>)[]>();
  return {
    after(id, work) {
      pending.set(id, [...(pending.get(id) ?? []), work]);
    },
    wrap(transport) {
      const send = transport.send.bind(transport);
      transport.send = async (message, options) => {
        await send(message, options);
        if (!('id' in message) || (!('result' in message) && !('error' in message))) return;
        const id = message.id;
        if (id === undefined) return;
        const works = pending.get(id);
        if (!works) return;
        pending.delete(id);
        if ('error' in message) return;
        for (const work of works) await work().catch(() => undefined);
      };
      return transport;
    },
  };
};
