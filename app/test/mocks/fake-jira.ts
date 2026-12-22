/**
 * A stand-in for Jira in tests (plan T-202): routes by method and path, records every call with
 * its actor, and answers with a status, a JSON body and headers. Unrouted calls answer 404, so a
 * test only declares what it uses.
 */
import { pathText, type Actor, type JiraPath, type JiraResponse, type JiraTransport } from '../../src/jira/client';

export interface FakeReply {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface FakeCall {
  actor: Actor;
  method: string;
  path: string;
  body: unknown;
}

type Handler = (call: FakeCall) => FakeReply | Promise<FakeReply>;

export interface FakeJira extends JiraTransport {
  calls: FakeCall[];
  /** Answers calls whose method matches and whose path (with its query) matches `pattern`. Later routes win. */
  on(method: string, pattern: RegExp, reply: FakeReply | Handler): FakeJira;
  /** Makes the transport throw, as when Jira is out of reach. */
  unreachable(): void;
}

export function createFakeJira(): FakeJira {
  const routes: Array<{ method: string; pattern: RegExp; handler: Handler }> = [];
  const calls: FakeCall[] = [];
  let down = false;
  const fake: FakeJira = {
    calls,
    on(method, pattern, reply) {
      routes.unshift({ method, pattern, handler: typeof reply === 'function' ? reply : () => reply });
      return fake;
    },
    unreachable() {
      down = true;
    },
    async request(actor: Actor, target: JiraPath, init): Promise<JiraResponse> {
      const call: FakeCall = { actor, method: init.method, path: pathText(target), body: init.body === undefined ? undefined : JSON.parse(init.body) };
      calls.push(call);
      if (down) throw new Error('getaddrinfo ENOTFOUND');
      const route = routes.find((candidate) => candidate.method === init.method && candidate.pattern.test(call.path));
      const reply = route ? await route.handler(call) : { status: 404, body: { errorMessages: ['Not routed in the fake'] } };
      const headers = new Map(Object.entries(reply.headers ?? {}).map(([name, value]) => [name.toLowerCase(), value]));
      return {
        status: reply.status,
        headers: { get: (name: string) => headers.get(name.toLowerCase()) ?? null },
        text: async () => (reply.body === undefined ? '' : typeof reply.body === 'string' ? reply.body : JSON.stringify(reply.body)),
      };
    },
  };
  return fake;
}
