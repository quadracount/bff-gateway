import type { INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import {
  RabbitMQContainer,
  type StartedRabbitMQContainer,
} from '@testcontainers/rabbitmq';
import type * as grpc from '@grpc/grpc-js';
import type * as amqplib from 'amqplib';
import type { Server } from 'node:http';
import request from 'supertest';
import {
  mcpRequests,
  outage,
  startActivity,
  startGrpc,
  startMcp,
} from '../test/fakes';
import { AppModule } from './app.module';

// El BFF completo atendiendo GraphQL, con groups y balances falsos por gRPC,
// un activity-service falso en un RabbitMQ real (Testcontainers, necesita Docker)
// y un mcp-server falso por HTTP.
jest.setTimeout(120_000);

const INTERNAL_KEY = 'clave-interna';

interface GqlResponse {
  data?: Record<string, any>;
  errors?: { message: string; extensions: { code: string } }[];
}

describe('bff-gateway (integración)', () => {
  let rabbit: StartedRabbitMQContainer;
  let grpcServer: grpc.Server;
  let activity: amqplib.ChannelModel;
  let mcp: Server;
  let app: INestApplication;
  let token: string;

  beforeAll(async () => {
    rabbit = await new RabbitMQContainer('rabbitmq:4-management').start();
    const fakeGrpc = await startGrpc();
    grpcServer = fakeGrpc.server;
    activity = await startActivity(rabbit.getAmqpUrl());
    const fakeMcp = await startMcp(INTERNAL_KEY);
    mcp = fakeMcp.server;

    process.env.GROUPS_GRPC_URL = fakeGrpc.url;
    process.env.BALANCES_GRPC_URL = fakeGrpc.url;
    process.env.RABBITMQ_URL = rabbit.getAmqpUrl();
    process.env.MCP_SERVER_URL = fakeMcp.url;
    process.env.INTERNAL_API_KEY = INTERNAL_KEY;
    process.env.JWT_SECRET = 'secreto-de-prueba';

    const moduleRef = await Test.createTestingModule({
      imports: [AppModule],
    }).compile();
    app = moduleRef.createNestApplication({ logger: false });
    await app.init();

    token = (await login('martin@quadracount.dev', 'quadra123')).data!.login
      .token;
  });

  afterAll(async () => {
    await app?.close();
    await activity?.close();
    mcp?.close();
    grpcServer?.forceShutdown();
    await rabbit?.stop();
  });

  async function gql(
    query: string,
    variables: Record<string, unknown> = {},
    auth: string | null = token,
  ): Promise<GqlResponse> {
    const req = request(app.getHttpServer())
      .post('/graphql')
      .send({ query, variables });
    if (auth) req.set('Authorization', `Bearer ${auth}`);
    return (await req).body as GqlResponse;
  }

  const errorCode = (res: GqlResponse) => res.errors?.[0]?.extensions.code;

  function login(email: string, password: string) {
    return gql(
      `mutation($e: String!, $p: String!) { login(email: $e, password: $p) { token user { id name } } }`,
      { e: email, p: password },
      null,
    );
  }

  describe('autenticación', () => {
    it('inicia sesión y devuelve un JWT que sirve para me', async () => {
      const me = await gql(`{ me { id name email } }`);
      expect(me.data!.me).toEqual({
        id: 'u-martin',
        name: 'Martín',
        email: 'martin@quadracount.dev',
      });
    });

    it('registra una cuenta nueva y rechaza un correo repetido', async () => {
      const mutation = `mutation($n: String!, $e: String!) {
        register(name: $n, email: $e, password: "clave-segura") { token user { name } } }`;
      const ok = await gql(mutation, { n: 'Beto', e: 'beto@correo.cl' }, null);
      expect(ok.data!.register.user.name).toBe('Beto');
      expect(ok.data!.register.token).toEqual(expect.any(String));

      const repeated = await gql(
        mutation,
        { n: 'Otro', e: 'beto@correo.cl' },
        null,
      );
      expect(errorCode(repeated)).toBe('CONFLICT');
    });

    it('rechaza credenciales incorrectas, la falta de token y un token inválido', async () => {
      expect(errorCode(await login('martin@quadracount.dev', 'mala'))).toBe(
        'UNAUTHENTICATED',
      );
      expect(errorCode(await gql(`{ me { id } }`, {}, null))).toBe(
        'UNAUTHENTICATED',
      );
      expect(errorCode(await gql(`{ me { id } }`, {}, 'no-es-un-jwt'))).toBe(
        'UNAUTHENTICATED',
      );
    });
  });

  describe('grupos', () => {
    it('una consulta junta datos de groups, balances y activity', async () => {
      const res = await gql(`{
        group(id: "g-depto") {
          name
          myBalance
          members { userId name }
          expenses { description paidBy { name } shares { name amount } }
          balances { member { name } net }
          settlementPlan { from { name } to { name } amount }
          activity(limit: 5) { text groupName }
        }
      }`);
      const group = res.data!.group;
      expect(group.myBalance).toBe(8000);
      expect(group.expenses[0]).toEqual({
        description: 'Gas',
        paidBy: { name: 'Camila' },
        shares: [
          { name: 'Martín', amount: 6000 },
          { name: 'Camila', amount: 6000 },
          { name: 'Diego', amount: 6000 },
        ],
      });
      // En el orden del grupo, y 0 para quien no tiene movimientos
      expect(group.balances).toEqual([
        { member: { name: 'Martín' }, net: 8000 },
        { member: { name: 'Camila' }, net: 0 },
        { member: { name: 'Diego' }, net: -8000 },
      ]);
      expect(group.settlementPlan).toEqual([
        { from: { name: 'Diego' }, to: { name: 'Martín' }, amount: 8000 },
      ]);
      expect(group.activity).toEqual([
        {
          text: 'Diego le pagó $10.000 a Martín',
          groupName: 'Depto Los Carrera 1450',
        },
      ]);
    });

    it('lista mis grupos con mi saldo y la actividad combinada', async () => {
      const res = await gql(
        `{ myGroups { id myBalance } myActivity(limit: 10) { groupId groupName } }`,
      );
      expect(res.data!.myGroups).toEqual([{ id: 'g-depto', myBalance: 8000 }]);
      expect(res.data!.myActivity).toEqual([
        { groupId: 'g-depto', groupName: 'Depto Los Carrera 1450' },
      ]);
    });

    it('sin grupos, la actividad combinada viene vacía', async () => {
      const ana = (await login('ana@quadracount.dev', 'quadra123')).data!.login
        .token;
      const res = await gql(`{ myActivity { id } }`, {}, ana);
      expect(res.data!.myActivity).toEqual([]);
    });

    it('traduce los errores de groups-service', async () => {
      const ana = (await login('ana@quadracount.dev', 'quadra123')).data!.login
        .token;
      expect(
        errorCode(await gql(`{ group(id: "g-depto") { id } }`, {}, ana)),
      ).toBe('FORBIDDEN');
      expect(errorCode(await gql(`{ group(id: "g-no-existe") { id } }`))).toBe(
        'NOT_FOUND',
      );
    });

    it('crea un grupo, agrega y quita miembros', async () => {
      const created = await gql(
        `mutation { createGroup(name: "Viaje") { id members { name } } }`,
      );
      const groupId = created.data!.createGroup.id;
      expect(created.data!.createGroup.members).toEqual([{ name: 'Martín' }]);

      const added = await gql(
        `mutation($g: ID!) { addMember(groupId: $g, email: "camila@quadracount.dev") { members { name } } }`,
        { g: groupId },
      );
      expect(added.data!.addMember.members).toHaveLength(2);

      const unknown = await gql(
        `mutation($g: ID!) { addMember(groupId: $g, email: "nadie@correo.cl") { id } }`,
        { g: groupId },
      );
      expect(errorCode(unknown)).toBe('NOT_FOUND');

      const removed = await gql(
        `mutation($g: ID!) { removeMember(groupId: $g, userId: "u-camila") { members { name } } }`,
        { g: groupId },
      );
      expect(removed.data!.removeMember.members).toEqual([{ name: 'Martín' }]);
    });

    it('quitar a alguien con saldo pendiente responde CONFLICT con el monto', async () => {
      const res = await gql(
        `mutation { removeMember(groupId: "g-depto", userId: "u-diego") { id } }`,
      );
      expect(errorCode(res)).toBe('CONFLICT');
      expect(res.errors![0].message).toContain('debe $8.000');
    });

    it('si balances-service o activity-service están caídos, responde SERVICE_UNAVAILABLE', async () => {
      outage.balances = true;
      expect(
        errorCode(await gql(`{ group(id: "g-depto") { myBalance } }`)),
      ).toBe('SERVICE_UNAVAILABLE');
      outage.balances = false;

      outage.activity = true;
      expect(errorCode(await gql(`{ myActivity { id } }`))).toBe(
        'SERVICE_UNAVAILABLE',
      );
      outage.activity = false;
    });
  });

  describe('gastos y pagos', () => {
    const createExpense = `mutation($input: CreateExpenseInput!) {
      createExpense(input: $input) { description amount paidBy { name } shares { name amount } source } }`;

    it('crea un gasto con los nombres del grupo', async () => {
      const res = await gql(createExpense, {
        input: {
          groupId: 'g-depto',
          description: 'Pizza',
          amount: 9000,
          paidBy: 'u-diego',
          shares: [
            { userId: 'u-martin', amount: 3000 },
            { userId: 'u-camila', amount: 3000 },
            { userId: 'u-diego', amount: 3000 },
          ],
          source: 'ASSISTANT',
        },
      });
      expect(res.data!.createExpense).toMatchObject({
        description: 'Pizza',
        paidBy: { name: 'Diego' },
        source: 'ASSISTANT',
      });
    });

    it('rechaza un gasto cuyas partes no suman el total', async () => {
      const res = await gql(createExpense, {
        input: {
          groupId: 'g-depto',
          description: 'Mal',
          amount: 9000,
          paidBy: 'u-diego',
          shares: [{ userId: 'u-martin', amount: 1 }],
          source: 'MANUAL',
        },
      });
      expect(errorCode(res)).toBe('BAD_USER_INPUT');
    });

    const registerPayment = `mutation($from: ID!, $to: ID!) {
      registerPayment(groupId: "g-depto", fromUserId: $from, toUserId: $to, amount: 8000) {
        from { name } to { name } amount } }`;

    it('registra un pago en el que participa quien inició sesión', async () => {
      const res = await gql(registerPayment, {
        from: 'u-diego',
        to: 'u-martin',
      });
      expect(res.data!.registerPayment).toEqual({
        from: { name: 'Diego' },
        to: { name: 'Martín' },
        amount: 8000,
      });
    });

    it('rechaza pagos ajenos, con no miembros o con balances caído', async () => {
      expect(
        errorCode(
          await gql(registerPayment, { from: 'u-diego', to: 'u-camila' }),
        ),
      ).toBe('FORBIDDEN');
      expect(
        errorCode(
          await gql(registerPayment, { from: 'u-martin', to: 'u-ana' }),
        ),
      ).toBe('BAD_USER_INPUT');

      outage.balances = true;
      expect(
        errorCode(
          await gql(registerPayment, { from: 'u-diego', to: 'u-martin' }),
        ),
      ).toBe('SERVICE_UNAVAILABLE');
      outage.balances = false;
    });
  });

  describe('parseExpenseText (mcp-server)', () => {
    const parse = `mutation($text: String!, $paidBy: ID!) {
      parseExpenseText(groupId: "g-depto", text: $text, paidBy: $paidBy) {
        description amount paidBy { name } shares { name amount } interpretations { phrase } sumMatches } }`;

    it('pide el borrador y completa los nombres y la suma con el grupo verificado', async () => {
      mcpRequests.length = 0;
      const res = await gql(parse, {
        text: '  pizza por 10 lucas  ',
        paidBy: 'u-martin',
      });
      expect(res.data!.parseExpenseText).toEqual({
        description: 'Pizza',
        amount: 10000,
        paidBy: { name: 'Martín' },
        shares: [
          { name: 'Martín', amount: 5000 },
          { name: 'Camila', amount: 5000 },
        ],
        interpretations: [{ phrase: '10 lucas' }],
        sumMatches: true,
      });
      // El usuario viaja al mcp-server como requesterId, y el texto sin espacios de más
      expect(mcpRequests[0]).toMatchObject({
        groupId: 'g-depto',
        text: 'pizza por 10 lucas',
        requesterId: 'u-martin',
      });
    });

    it('valida el texto y quién pagó antes de llamar al mcp-server', async () => {
      expect(
        errorCode(await gql(parse, { text: '   ', paidBy: 'u-martin' })),
      ).toBe('BAD_USER_INPUT');
      expect(
        errorCode(
          await gql(parse, { text: 'x'.repeat(1001), paidBy: 'u-martin' }),
        ),
      ).toBe('BAD_USER_INPUT');
      expect(
        errorCode(await gql(parse, { text: 'algo', paidBy: 'u-ana' })),
      ).toBe('BAD_USER_INPUT');
    });

    it('traduce las respuestas de error del mcp-server', async () => {
      const code = async (text: string) =>
        errorCode(await gql(parse, { text, paidBy: 'u-martin' }));
      expect(await code('sin monto')).toBe('BAD_USER_INPUT');
      expect(await code('prohibido')).toBe('FORBIDDEN');
      expect(await code('no existe')).toBe('NOT_FOUND');
      expect(await code('error')).toBe('SERVICE_UNAVAILABLE');
      expect(await code('cortar')).toBe('SERVICE_UNAVAILABLE');
    });
  });

  describe('REST interno para el mcp-server', () => {
    const internal = (path: string, headers: Record<string, string>) => {
      const req = request(app.getHttpServer()).get(path);
      for (const [name, value] of Object.entries(headers)) req.set(name, value);
      return req;
    };
    const auth = {
      'X-Internal-Key': INTERNAL_KEY,
      'X-Requester-Id': 'u-martin',
    };

    it('devuelve los miembros y los saldos a nombre del usuario', async () => {
      const members = await internal('/internal/groups/g-depto/members', auth);
      expect(members.status).toBe(200);
      expect(members.body).toContainEqual({ userId: 'u-diego', name: 'Diego' });

      const balances = await internal(
        '/internal/groups/g-depto/balances',
        auth,
      );
      expect(balances.body).toContainEqual({
        userId: 'u-camila',
        name: 'Camila',
        net: 0,
      });
    });

    it('exige la clave interna, el usuario y que sea miembro', async () => {
      expect(
        (await internal('/internal/groups/g-depto/members', {})).status,
      ).toBe(401);
      expect(
        (
          await internal('/internal/groups/g-depto/members', {
            'X-Internal-Key': INTERNAL_KEY,
          })
        ).status,
      ).toBe(400);
      expect(
        (
          await internal('/internal/groups/g-depto/members', {
            'X-Internal-Key': INTERNAL_KEY,
            'X-Requester-Id': 'u-ana',
          })
        ).status,
      ).toBe(403);
    });
  });
});
