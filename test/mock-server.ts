// A stand-in for the model API: replays scripted replies over the real streaming protocol.
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';

type Block =
  | { type: 'thinking'; thinking: string }
  | { type: 'text'; text: string }
  | { type: 'tool_use'; id: string; name: string; input: unknown };

export interface Reply {
  blocks?: Block[];
  stop?: string;
  /** Answer with this HTTP status instead. */
  status?: number;
  /** Send the content, then keep the connection open without finishing. */
  hang?: boolean;
}

export interface RecordedRequest {
  key: string | undefined;
  body: { model: string; messages: { role: string; content: any }[] };
}

export async function startMock(replies: Reply[]) {
  const requests: RecordedRequest[] = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    requests.push({ key: req.headers.authorization?.replace('Bearer ', ''), body: JSON.parse(raw) });
    const reply = replies.shift() ?? { status: 400 };
    if (reply.status) {
      res.writeHead(reply.status, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ type: 'error', error: { type: 'mock', message: 'mock error' } }));
      return;
    }
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
    const blocks = reply.blocks ?? [];
    send('message_start', {
      message: {
        id: 'msg_mock', type: 'message', role: 'assistant', model: 'mock', content: [],
        stop_reason: null, stop_sequence: null, usage: { input_tokens: 100, output_tokens: 1 },
      },
    });
    blocks.forEach((b, index) => {
      const [start, deltas] =
        b.type === 'text'
          ? [{ type: 'text', text: '' }, [...b.text].map((text) => ({ type: 'text_delta', text }))]
          : b.type === 'thinking'
            ? [{ type: 'thinking', thinking: '', signature: '' }, [
                { type: 'thinking_delta', thinking: b.thinking },
                { type: 'signature_delta', signature: 'mock-signature' },
              ]]
            : [{ ...b, input: {} }, (JSON.stringify(b.input).match(/.{1,7}/gsu) ?? [])
                .map((partial_json) => ({ type: 'input_json_delta', partial_json }))];
      send('content_block_start', { index, content_block: start });
      for (const delta of deltas) send('content_block_delta', { index, delta });
      send('content_block_stop', { index });
    });
    if (reply.hang) return;
    const stop = reply.stop ?? (blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn');
    send('message_delta', { delta: { stop_reason: stop, stop_sequence: null }, usage: { output_tokens: 20 } });
    send('message_stop', {});
    res.end();
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    requests,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}
