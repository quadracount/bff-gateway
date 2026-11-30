/**
 * Servicios falsos para los tests de integración del BFF: groups-service y
 * balances-service por gRPC, activity-service por RabbitMQ (request-reply con
 * el formato de NestJS) y el mcp-server por HTTP. Guardan todo en memoria.
 */
import * as grpc from '@grpc/grpc-js';
import { status } from '@grpc/grpc-js';
import * as protoLoader from '@grpc/proto-loader';
import * as amqplib from 'amqplib';
import { createServer, type Server } from 'node:http';
import {
  BALANCES_PROTO,
  GROUPS_PROTO,
  PROTO_LOADER_OPTIONS,
} from '../src/grpc/grpc-options';

/** Interruptores para simular servicios caídos. */
export const outage = { balances: false, activity: false };

interface Member {
  user_id: string;
  name: string;
}
interface FakeGroup {
  id: string;
  name: string;
  members: Member[];
  created_at: string;
}
interface FakeExpense {
  id: string;
  group_id: string;
  description: string;
  amount: number;
  paid_by: string;
  shares: { user_id: string; amount: number }[];
  source: string;
  created_at: string;
}

const users = new Map<string, { id: string; name: string; email: string }>(
  [
    ['u-martin', 'Martín'],
    ['u-camila', 'Camila'],
    ['u-diego', 'Diego'],
    ['u-ana', 'Ana'],
  ].map(([id, name]) => [
    id,
    { id, name, email: `${id.slice(2)}@quadracount.dev` },
  ]),
);
const member = (id: string): Member => ({
  user_id: id,
  name: users.get(id)!.name,
});
const groups = new Map<string, FakeGroup>([
  [
    'g-depto',
    {
      id: 'g-depto',
      name: 'Depto Los Carrera 1450',
      members: ['u-martin', 'u-camila', 'u-diego'].map(member),
      created_at: '2026-11-01T12:00:00.000Z',
    },
  ],
]);
const expenses: FakeExpense[] = [
  {
    id: 'e-gas',
    group_id: 'g-depto',
    description: 'Gas',
    amount: 18000,
    paid_by: 'u-camila',
    shares: [
      { user_id: 'u-martin', amount: 6000 },
      { user_id: 'u-camila', amount: 6000 },
      { user_id: 'u-diego', amount: 6000 },
    ],
    source: 'MANUAL',
    created_at: '2026-11-09T13:40:00.000Z',
  },
];

type Callback = grpc.sendUnaryData<unknown>;
type Call<T> = grpc.ServerUnaryCall<T, unknown>;

function fail(callback: Callback, code: status, details: string) {
  callback({ code, details });
}

function groupFor(
  groupId: string,
  requesterId: string,
  callback: Callback,
): FakeGroup | undefined {
  const group = groups.get(groupId);
  if (!group) {
    fail(callback, status.NOT_FOUND, 'Grupo no encontrado');
    return undefined;
  }
  if (!group.members.some((m) => m.user_id === requesterId)) {
    fail(callback, status.PERMISSION_DENIED, 'No eres miembro de este grupo');
    return undefined;
  }
  return group;
}

const groupsImpl = {
  RegisterUser: (
    { request }: Call<{ name: string; email: string }>,
    cb: Callback,
  ) => {
    if ([...users.values()].some((u) => u.email === request.email)) {
      return fail(cb, status.ALREADY_EXISTS, 'Ese correo ya está registrado');
    }
    const user = {
      id: `u-${users.size}`,
      name: request.name,
      email: request.email,
    };
    users.set(user.id, user);
    cb(null, user);
  },
  VerifyCredentials: (
    { request }: Call<{ email: string; password: string }>,
    cb: Callback,
  ) => {
    const user = [...users.values()].find((u) => u.email === request.email);
    if (!user || request.password !== 'quadra123') {
      return fail(
        cb,
        status.UNAUTHENTICATED,
        'Correo o contraseña incorrectos',
      );
    }
    cb(null, user);
  },
  GetUser: ({ request }: Call<{ user_id: string }>, cb: Callback) => {
    const user = users.get(request.user_id);
    if (!user) return fail(cb, status.NOT_FOUND, 'Usuario no encontrado');
    cb(null, user);
  },
  ListGroupsForUser: ({ request }: Call<{ user_id: string }>, cb: Callback) => {
    cb(null, {
      groups: [...groups.values()].filter((g) =>
        g.members.some((m) => m.user_id === request.user_id),
      ),
    });
  },
  GetGroup: (
    { request }: Call<{ group_id: string; requester_id: string }>,
    cb: Callback,
  ) => {
    const group = groupFor(request.group_id, request.requester_id, cb);
    if (group) cb(null, group);
  },
  CreateGroup: (
    { request }: Call<{ name: string; requester_id: string }>,
    cb: Callback,
  ) => {
    const group = {
      id: `g-${groups.size}`,
      name: request.name,
      members: [member(request.requester_id)],
      created_at: new Date().toISOString(),
    };
    groups.set(group.id, group);
    cb(null, group);
  },
  AddMember: (
    {
      request,
    }: Call<{ group_id: string; email: string; requester_id: string }>,
    cb: Callback,
  ) => {
    const group = groupFor(request.group_id, request.requester_id, cb);
    if (!group) return;
    const user = [...users.values()].find((u) => u.email === request.email);
    if (!user) {
      return fail(cb, status.NOT_FOUND, 'No hay ninguna cuenta con ese correo');
    }
    group.members.push(member(user.id));
    cb(null, group);
  },
  RemoveMember: (
    {
      request,
    }: Call<{ group_id: string; user_id: string; requester_id: string }>,
    cb: Callback,
  ) => {
    const group = groupFor(request.group_id, request.requester_id, cb);
    if (!group) return;
    if (request.user_id === 'u-diego') {
      return fail(
        cb,
        status.FAILED_PRECONDITION,
        'No se puede quitar a Diego: debe $8.000 en el grupo',
      );
    }
    group.members = group.members.filter((m) => m.user_id !== request.user_id);
    cb(null, group);
  },
  CreateExpense: (
    { request }: Call<FakeExpense & { requester_id: string }>,
    cb: Callback,
  ) => {
    const group = groupFor(request.group_id, request.requester_id, cb);
    if (!group) return;
    const sum = request.shares.reduce((total, s) => total + s.amount, 0);
    if (sum !== request.amount) {
      return fail(cb, status.INVALID_ARGUMENT, 'Las partes no suman el total');
    }
    const { requester_id: _requester, ...rest } = request;
    const expense = {
      ...rest,
      id: `e-${expenses.length}`,
      created_at: new Date().toISOString(),
    };
    expenses.push(expense);
    cb(null, expense);
  },
  ListExpenses: (
    { request }: Call<{ group_id: string; requester_id: string }>,
    cb: Callback,
  ) => {
    if (!groupFor(request.group_id, request.requester_id, cb)) return;
    cb(null, {
      expenses: expenses.filter((e) => e.group_id === request.group_id),
    });
  },
};

const balancesImpl = {
  GetGroupBalances: ({ request }: Call<{ group_id: string }>, cb: Callback) => {
    if (outage.balances) return fail(cb, status.UNAVAILABLE, 'caído');
    // Camila no tiene movimientos: no aparece y el BFF le pone 0
    cb(null, {
      group_id: request.group_id,
      balances: [
        { user_id: 'u-martin', net: 8000 },
        { user_id: 'u-diego', net: -8000 },
      ],
    });
  },
  GetSettlementPlan: (
    { request }: Call<{ group_id: string }>,
    cb: Callback,
  ) => {
    cb(null, {
      group_id: request.group_id,
      transfers: [
        { from_user_id: 'u-diego', to_user_id: 'u-martin', amount: 8000 },
      ],
    });
  },
  RegisterPayment: (
    {
      request,
    }: Call<{
      group_id: string;
      from_user_id: string;
      to_user_id: string;
      amount: number;
    }>,
    cb: Callback,
  ) => {
    if (outage.balances) return fail(cb, status.UNAVAILABLE, 'caído');
    cb(null, { id: 'p-1', ...request, created_at: new Date().toISOString() });
  },
};

export function startGrpc(): Promise<{
  server: grpc.Server;
  url: string;
}> {
  const load = (path: string) =>
    grpc.loadPackageDefinition(
      protoLoader.loadSync(path, PROTO_LOADER_OPTIONS),
    ) as unknown as Record<
      string,
      Record<string, { service: grpc.ServiceDefinition }>
    >;
  const server = new grpc.Server();
  server.addService(
    load(GROUPS_PROTO).groups.GroupsService.service,
    groupsImpl,
  );
  server.addService(
    load(BALANCES_PROTO).balances.BalancesService.service,
    balancesImpl,
  );
  return new Promise((resolve, reject) =>
    server.bindAsync(
      '127.0.0.1:0',
      grpc.ServerCredentials.createInsecure(),
      (err, port) =>
        err ? reject(err) : resolve({ server, url: `127.0.0.1:${port}` }),
    ),
  );
}

/** activity-service: responde en activity.rpc con el formato que espera NestJS. */
export async function startActivity(
  rabbitUrl: string,
): Promise<amqplib.ChannelModel> {
  const connection = await amqplib.connect(rabbitUrl);
  const channel = await connection.createChannel();
  await channel.assertQueue('activity.rpc', { durable: true });
  await channel.consume('activity.rpc', (msg) => {
    if (!msg) return;
    const { pattern, data, id } = JSON.parse(msg.content.toString()) as {
      pattern: string;
      data: { groupId?: string; groupIds?: string[] };
      id: string;
    };
    const groupIds =
      pattern === 'activity.get_feed' ? [data.groupId!] : data.groupIds!;
    const reply = outage.activity
      ? { id, err: 'Mongo caído', isDisposed: true }
      : {
          id,
          isDisposed: true,
          response: groupIds.map((groupId) => ({
            id: `a-${groupId}`,
            groupId,
            text: 'Diego le pagó $10.000 a Martín',
            actorName: 'Diego',
            createdAt: '2026-11-11T09:00:00.000Z',
          })),
        };
    channel.sendToQueue(
      msg.properties.replyTo as string,
      Buffer.from(JSON.stringify(reply)),
      { correlationId: msg.properties.correlationId as string },
    );
    channel.ack(msg);
  });
  return connection;
}

/** mcp-server: el texto decide la respuesta, para probar cada caso. */
export const mcpRequests: Record<string, unknown>[] = [];

export function startMcp(
  internalKey: string,
): Promise<{ server: Server; url: string }> {
  const server = createServer((req, res) => {
    let body = '';
    req.on('data', (chunk: Buffer) => (body += chunk.toString()));
    req.on('end', () => {
      if (req.headers['x-internal-key'] !== internalKey) {
        res.writeHead(401).end();
        return;
      }
      const request = JSON.parse(body) as { text: string; paidBy: string };
      mcpRequests.push(request);
      const reply = (code: number, payload: unknown) =>
        res
          .writeHead(code, { 'Content-Type': 'application/json' })
          .end(JSON.stringify(payload));

      switch (request.text) {
        case 'sin monto':
          return reply(422, { message: 'No encontré el monto total' });
        case 'prohibido':
          return reply(403, { message: 'No eres miembro de este grupo' });
        case 'no existe':
          return reply(404, { message: 'Grupo no encontrado' });
        case 'error':
          return void res.writeHead(500).end('no es json');
        case 'cortar':
          return void req.socket.destroy();
        default:
          // Nombres y sumMatches incorrectos a propósito: el BFF los toma del grupo
          return reply(200, {
            description: 'Pizza',
            amount: 10000,
            paidBy: { userId: request.paidBy, name: '???' },
            shares: [
              { userId: 'u-martin', name: '???', amount: 5000 },
              { userId: 'u-camila', name: '???', amount: 5000 },
            ],
            interpretations: [
              { phrase: '10 lucas', meaning: 'Monto total: $10.000' },
            ],
            sumMatches: false,
          });
      }
    });
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () => {
      const address = server.address() as { port: number };
      resolve({ server, url: `http://127.0.0.1:${address.port}` });
    }),
  );
}
