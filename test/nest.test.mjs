// The NestJS module, tested on the built package: NestJS 12 is ESM-only, which jest's module runtime cannot load,
// and testing `dist` checks what is shipped. Both builds are covered, ESM by import and CommonJS by require.
import 'reflect-metadata';
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {createServer} from 'node:http';
import {describe, it} from 'node:test';
import {NestFactory} from '@nestjs/core';
import {Module} from '@nestjs/common';
import {Test} from '@nestjs/testing';
import * as esm from '../dist/nest.mjs';
import {FakeRawSocket, flush, frame} from '../dist/testing.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../dist/cjs/nest.cjs');

describe('builds', () => {
    it('share one TransportServer class between the root and /nest', async () => {
        assert.equal(cjs.TransportServer, require('../dist/cjs/index.cjs').TransportServer);
        assert.equal(esm.TransportServer, (await import('../dist/index.mjs')).TransportServer);
    });
});

const CONFIG = 'CONFIG';

/** The product's config, as a module the transport options are built from. */
const configModule = suffix => ({module: class ConfigModule {}, providers: [{provide: CONFIG, useValue: {suffix}}], exports: [CONFIG]});

const options = {
    protocols: ['test-v1'],
    errorPayloadType: 50,
    livenessPayloadTypes: [102],
    maxPayloadBytes: 1024,
    logger: {log() {}, warn() {}, error() {}},
};

class Handler {
    constructor(transport, config) {
        this.transport = transport;
        this.config = config;
    }

    handle(message, context) {
        return {payloadType: message.payloadType + 1, payload: {suffix: this.config.suffix, socketId: context.socket.id}, clientMsgId: ''};
    }
}

for (const [name, nest] of [['esm', esm], ['cjs', cjs]]) {
    describe(`TransportModule (${name})`, () => {
        const handlerProvider = {
            provide: Handler,
            inject: [nest.TRANSPORT_SERVER, CONFIG],
            useFactory: (transport, config) => new Handler(transport, config),
        };

        it('builds the server from the factory, sets the handler provider and closes on shutdown', async () => {
            const moduleRef = await Test.createTestingModule({
                imports: [
                    configModule('x'),
                    nest.TransportModule.forRootAsync({
                        imports: [configModule('x')],
                        inject: [CONFIG],
                        useFactory: config => ({...options, channel: `transport-${config.suffix}`}),
                        handler: Handler,
                        attach: false,
                    }),
                ],
                providers: [handlerProvider],
            }).compile();

            await moduleRef.init();

            const server = moduleRef.get(nest.TRANSPORT_SERVER);

            assert.equal(moduleRef.get(nest.TransportServer), server);
            assert.equal(moduleRef.get(Handler).transport, server);

            const raw = new FakeRawSocket();
            const socket = server.accept(raw);

            raw.receive(frame(600, {}, 'n'));
            await flush();
            assert.deepEqual(raw.replyTo('n'), {payloadType: 601, payload: {suffix: 'x', socketId: socket.id}, clientMsgId: 'n'});

            await moduleRef.close();
            assert.equal(raw.closeCode, 1001);
        });

        it('fails the bootstrap when there is no HTTP server to attach to', async () => {
            const moduleRef = await Test.createTestingModule({
                imports: [configModule('x'), nest.TransportModule.forRootAsync({useFactory: () => options, handler: Handler})],
                providers: [handlerProvider],
            }).compile();

            await assert.rejects(moduleRef.init(), /no HTTP server/);
            await moduleRef.close();
        });
    });
}

describe('TransportModule in an application', () => {
    it('attaches to the application HTTP server through a custom adapter', async () => {
        // A minimal HTTP adapter: what HttpAdapterHost hands the module is all that matters here.
        const http = createServer();
        const {AbstractHttpAdapter} = await import('@nestjs/core');

        class BareAdapter extends AbstractHttpAdapter {
            constructor() {
                super({});
                this.setHttpServer(http);
            }

            initHttpServer() {}
            getType() {
                return 'bare';
            }
            close() {}
            useStaticAssets() {}
            setViewEngine() {}
            getRequestHostname() {}
            getRequestMethod() {}
            getRequestUrl() {}
            status() {}
            reply() {}
            end() {}
            render() {}
            redirect() {}
            setErrorHandler() {}
            setNotFoundHandler() {}
            isHeadersSent() {}
            getHeader() {}
            setHeader() {}
            appendHeader() {}
            registerParserMiddleware() {}
            enableCors() {}
            createMiddlewareFactory() {
                return () => undefined;
            }
            applyVersionFilter() {
                return () => undefined;
            }
        }

        const handlerProvider = {
            provide: Handler,
            inject: [esm.TRANSPORT_SERVER, CONFIG],
            useFactory: (transport, config) => new Handler(transport, config),
        };

        class AppModule {}

        Module({
            imports: [configModule('app'), esm.TransportModule.forRootAsync({useFactory: () => options, handler: Handler})],
            providers: [handlerProvider],
        })(AppModule);

        const app = await NestFactory.create(AppModule, new BareAdapter(), {logger: false});

        await app.init();
        assert.equal(http.listenerCount('upgrade'), 1);
        await app.close();
        assert.equal(http.listenerCount('upgrade'), 0);
    });
});
