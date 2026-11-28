import {createServer, request as httpRequest, Server} from 'node:http';
import {AddressInfo, connect as connectTcp} from 'node:net';
import WebSocket from 'ws';
import {CloseCode, toAll, TransportServer} from '../index';

const PROTOCOL = 'test-v1';

const logger = {log: jest.fn(), warn: jest.fn(), error: jest.fn()};

let http: Server;
let transport: TransportServer;
let url: string;

const start = async (options: Partial<ConstructorParameters<typeof TransportServer>[0]> = {}) => {
    http = createServer((_request, response) => response.end('ok'));
    transport = new TransportServer({
        protocols: [PROTOCOL, 'legacy-v1'],
        errorPayloadType: 50,
        livenessPayloadTypes: [102],
        maxPayloadBytes: 1024,
        logger,
        handler: message => ({payloadType: message.payloadType + 1, payload: message.payload, clientMsgId: message.clientMsgId}),
        ...options,
    });
    await transport.attach(http);
    await new Promise<void>(resolve => http.listen(0, '127.0.0.1', resolve));
    url = `ws://127.0.0.1:${(http.address() as AddressInfo).port}`;
};

afterEach(async () => {
    await transport.close();
    await new Promise(resolve => http.close(resolve));
});

const open = (path = '/ws', protocols: string | string[] = PROTOCOL) => new WebSocket(`${url}${path}`, protocols);

const opened = (socket: WebSocket) => new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve());
    socket.once('error', reject);
});

const refused = (socket: WebSocket) => new Promise<number>(resolve => {
    socket.once('unexpected-response', (_request, response) => {
        resolve(response.statusCode ?? 0);
        socket.terminate();
    });
    socket.once('error', () => resolve(-1));
});

const closed = (socket: WebSocket) => new Promise<number>(resolve => socket.once('close', code => resolve(code)));

const next = (socket: WebSocket) => new Promise<Record<string, unknown>>(resolve => {
    socket.once('message', data => resolve(JSON.parse(data.toString())));
});

describe('over a real WebSocket', () => {
    it('serves the path with an exact subprotocol and answers frames', async () => {
        await start();

        const socket = open('/ws?token=1', ['other', 'legacy-v1']);

        await opened(socket);
        expect(socket.protocol).toBe('legacy-v1');

        const reply = next(socket);

        socket.send(JSON.stringify({payloadType: 600, payload: {a: 1}, clientMsgId: 'r'}));
        expect(await reply).toEqual({payloadType: 601, payload: {a: 1}, clientMsgId: 'r'});

        const heartbeat = next(socket);

        socket.send(JSON.stringify({payloadType: 102, payload: {}, clientMsgId: 'h'}));
        expect(await heartbeat).toEqual({payloadType: 102, payload: {}, clientMsgId: 'h'});
        socket.close();
    });

    it('refuses an upgrade whose request target is not a URL as another path instead of throwing out of the upgrade listener', async () => {
        await start();

        const port = (http.address() as AddressInfo).port;
        const status = await new Promise<string>((resolve, reject) => {
            const client = connectTcp(port, '127.0.0.1', () => {
                client.write([
                    'GET http://[ HTTP/1.1',
                    'Host: api.example.test',
                    'Upgrade: websocket',
                    'Connection: Upgrade',
                    'Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==',
                    'Sec-WebSocket-Version: 13',
                    `Sec-WebSocket-Protocol: ${PROTOCOL}`,
                    '',
                    '',
                ].join('\r\n'));
            });

            client.once('data', data => {
                resolve(data.toString().split('\r\n')[0]);
                client.destroy();
            });
            client.once('error', reject);
        });

        expect(status).toBe('HTTP/1.1 404 Not Found');
    });

    it('refuses an unknown subprotocol, a prefix of a known one and another path', async () => {
        await start();

        expect(await refused(open('/ws', 'nope'))).toBe(400);
        expect(await refused(open('/ws', 'test-v1-beta'))).toBe(400);
        expect(await refused(open('/other'))).toBe(404);
    });

    it('leaves other paths to other upgrade listeners', async () => {
        await start();

        const onOther = jest.fn((_request, socket) => socket.destroy());

        http.on('upgrade', (request, socket) => {
            if (request.url === '/other') {
                onOther(request, socket);
            }
        });

        await refused(open('/other'));
        expect(onOther).toHaveBeenCalled();
    });

    it('caps sockets per address before the upgrade', async () => {
        const onRefuse = jest.fn();

        await start({limits: {socketsPerAddress: 1}, hooks: {onRefuse}});

        const first = open();

        await opened(first);
        expect(await refused(open())).toBe(429);
        expect(onRefuse).toHaveBeenCalledWith(expect.objectContaining({reason: 'address-limit', address: '127.0.0.1'}));
        first.close();
    });

    it('frees the address slot of a handshake that fails', async () => {
        await start({limits: {socketsPerAddress: 1}});

        const port = (http.address() as AddressInfo).port;
        const status = await new Promise<number>(resolve => {
            const broken = httpRequest({
                port,
                host: '127.0.0.1',
                path: '/ws',
                headers: {Connection: 'Upgrade', Upgrade: 'websocket', 'Sec-WebSocket-Version': '13', 'Sec-WebSocket-Key': 'bad', 'Sec-WebSocket-Protocol': PROTOCOL},
            });

            broken.on('response', response => resolve(response.statusCode ?? 0));
            broken.on('error', () => resolve(-1));
            broken.end();
        });

        expect(status).toBe(400);
        await new Promise(resolve => setTimeout(resolve, 20));

        const socket = open();

        await opened(socket);
        socket.close();
    });

    it('closes a socket that sends a frame over the limit with 1009', async () => {
        await start();

        const socket = open();

        await opened(socket);

        const code = closed(socket);

        socket.send(JSON.stringify({payloadType: 600, payload: {big: 'x'.repeat(2048)}, clientMsgId: 'big'}));
        expect(await code).toBe(1009);
    });

    it('drops a socket with a plain close, never 1000, and closes with 1001 on shutdown', async () => {
        await start();

        const dropped = open();
        const staying = open();

        await Promise.all([opened(dropped), opened(staying)]);
        await new Promise(resolve => setImmediate(resolve));

        const droppedCode = closed(dropped);

        transport.getSocket(transport.localSockets()[0].id)!.close('dropped');
        expect(await droppedCode).toBe(1005);

        const pushed = next(staying);

        await transport.push(toAll(), {payloadType: 900, payload: {}});
        expect((await pushed).payloadType).toBe(900);

        const shutdownCode = closed(staying);

        await transport.close();
        expect(await shutdownCode).toBe(CloseCode.GoingAway);
    });
});
