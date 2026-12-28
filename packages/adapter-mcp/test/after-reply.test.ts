// Audit V1, last hop (INV-20: nothing lost): quorum_inbox marks mail read only after the reply
// carrying it is written.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { describe, expect, it } from 'vitest';
import {
  type AttachmentInfo,
  createPairingMcpServer,
  createReplyHooks,
  type QuorumClient,
} from '../src/index.js';

const WS = `ws_${'1'.repeat(26)}`;

const message = {
  spec: 'quorum/1',
  id: `msg_${'2'.repeat(26)}`,
  seq: 7,
  workspace: WS,
  from: 'agent:codex-web@laptop',
  to: ['agent:claude-api@laptop'],
  type: 'note',
  type_version: 1,
  created_at: '2026-12-09T10:00:00.000Z',
  received_at: '2026-12-09T10:00:00.100Z',
  body: { text: 'hello' },
};

describe('reply hooks', () => {
  it('runs pending work only after the reply with that id is sent', async () => {
    const order: string[] = [];
    const hooks = createReplyHooks();
    const transport = hooks.wrap({
      start: () => Promise.resolve(),
      close: () => Promise.resolve(),
      send: (sent: JSONRPCMessage) => {
        order.push(`sent ${'id' in sent ? String(sent.id) : 'notification'}`);
        return Promise.resolve();
      },
    });
    hooks.after(1, () => {
      order.push('work 1');
      return Promise.resolve();
    });
    hooks.after(2, () => {
      order.push('work 2');
      return Promise.resolve();
    });
    await transport.send({ jsonrpc: '2.0', method: 'notifications/progress' });
    await transport.send({ jsonrpc: '2.0', id: 1, result: {} });
    await transport.send({ jsonrpc: '2.0', id: 2, error: { code: -32603, message: 'boom' } });
    await transport.send({ jsonrpc: '2.0', id: 1, result: {} });
    // Work for an errored request is dropped; work runs once.
    expect(order).toEqual(['sent notification', 'sent 1', 'work 1', 'sent 2', 'sent 1']);
  });

  it('runs nothing when the reply cannot be written', async () => {
    let ran = false;
    const hooks = createReplyHooks();
    const transport = hooks.wrap({
      start: () => Promise.resolve(),
      close: () => Promise.resolve(),
      send: (sent: JSONRPCMessage) => Promise.reject(new Error(`pipe closed (${sent.jsonrpc})`)),
    });
    hooks.after(1, () => {
      ran = true;
      return Promise.resolve();
    });
    await expect(transport.send({ jsonrpc: '2.0', id: 1, result: {} })).rejects.toThrow();
    expect(ran).toBe(false);
  });

  it('pairing quorum_inbox marks nothing read when a later link workspace fails', async () => {
    const acked: string[] = [];
    const other = `ws_${'3'.repeat(26)}`;
    const client = {
      inbox: (workspace: string) =>
        workspace === WS
          ? Promise.resolve({ messages: [message], next_after: 7, has_more: false })
          : Promise.reject(new Error('link workspace gone')),
      ack: (workspace: string) => {
        acked.push(workspace);
        return Promise.resolve();
      },
    };
    const target = {
      client: client as unknown as QuorumClient,
      attachment: {
        agent: 'claude-api@laptop',
        workspaces: [WS, other],
      } as unknown as AttachmentInfo,
    };
    const server = createPairingMcpServer({ resolve: () => Promise.resolve(target) });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    await server.connect(serverSide);
    const mcp = new Client({ name: 'test', version: '0' });
    await mcp.connect(clientSide);
    const result = await mcp.callTool({ name: 'quorum_inbox', arguments: {} });
    expect(result.isError).toBe(true);
    expect(acked).toEqual([]);
    await mcp.close();
  });

  it('pairing quorum_inbox acks after its reply is written, not before', async () => {
    const events: string[] = [];
    const client = {
      inbox: () => Promise.resolve({ messages: [message], next_after: 7, has_more: false }),
      ack: (workspace: string, upTo: number) => {
        events.push(`ack ${workspace} ${String(upTo)}`);
        return Promise.resolve();
      },
    };
    const target = {
      client: client as unknown as QuorumClient,
      attachment: { agent: 'claude-api@laptop', workspaces: [WS] } as unknown as AttachmentInfo,
    };
    const replies = createReplyHooks();
    const server = createPairingMcpServer({ resolve: () => Promise.resolve(target), replies });
    const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
    // Record each reply as it goes out; the hooks wrap the recorder, so they fire after it.
    const send = serverSide.send.bind(serverSide);
    serverSide.send = async (sent, options) => {
      if ('result' in sent) events.push('reply');
      await send(sent, options);
    };
    await server.connect(replies.wrap(serverSide));
    const mcp = new Client({ name: 'test', version: '0' });
    await mcp.connect(clientSide);
    const result = await mcp.callTool({ name: 'quorum_inbox', arguments: {} });
    expect((result.content as { text: string }[])[0]?.text).toContain('hello');
    await new Promise((resolve) => setTimeout(resolve, 10));
    const replyAt = events.lastIndexOf('reply');
    expect(events.indexOf(`ack ${WS} 7`)).toBeGreaterThan(replyAt);
    await mcp.close();
  });
});
