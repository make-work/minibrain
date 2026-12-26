// A slow transcript must not fan out into parallel reads against the same host.
// The two desktop apps share a lane. T3 has its own transport and can run alongside it.
import { hostOfId, t3Env } from './util.js';
import { readChat, readThread } from './server.js';

const desktop = new Map(), t3 = new Map();

async function drain(queue) {
  while (queue.size) {
    const [key, job] = queue.entries().next().value;
    const {agent, opts, controller, clients} = job;
    if (clients.size) {
      const read = opts.thread ? readThread : readChat;
      try {
        const page = await read(agent, {...opts, signal: controller.signal});
        for (const client of clients) client.resolve(page);
      } catch (error) {
        for (const client of clients) client.reject(error);
      }
    }
    // An aborted request still occupies its lane until the transport returns.
    if (queue.get(key) === job) queue.delete(key);
  }
}

export function queuedRead(agent, {signal, ...opts}) {
  const host = agent.host || hostOfId(agent.id), queue = host === 't3code' ? t3 : desktop;
  const key = JSON.stringify([host, t3Env(agent), agent.id, opts.thread || null, opts.before ?? null]);
  if (signal.aborted) return Promise.reject(signal.reason);
  const idle = !queue.size;
  let job = queue.get(key);
  if (!job || job.controller.signal.aborted) {
    job = {agent: agent.id, opts, controller: new AbortController(), clients: new Set()};
    queue.set(key, job);
  }
  const client = {};
  const cancel = () => {
    job.clients.delete(client);
    if (!job.clients.size) job.controller.abort();
    client.reject(signal.reason);
  };
  const result = new Promise((resolve, reject) => {
    Object.assign(client, {resolve, reject});
    job.clients.add(client);
    signal.addEventListener('abort', cancel, {once: true});
  });
  if (idle) void drain(queue);
  return result.finally(() => signal.removeEventListener('abort', cancel));
}
