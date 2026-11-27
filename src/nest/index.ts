import {
    BeforeApplicationShutdown,
    DynamicModule,
    Inject,
    Injectable,
    InjectionToken,
    Module,
    ModuleMetadata,
    OnApplicationBootstrap,
    OptionalFactoryDependency,
    Type,
} from '@nestjs/common';
import {HttpAdapterHost, ModuleRef} from '@nestjs/core';
import type {ISocketMessage} from '@veksa/transport';
import type {IRequestContext, ITransportServerOptions} from '../interfaces';
import {TransportServer} from '../server/server';

/** The token of the `TransportServer` the module provides; inject it to push, revoke, disconnect. */
export const TRANSPORT_SERVER = Symbol.for('@veksa/transport-node:server');

const TRANSPORT_MODULE_OPTIONS = Symbol.for('@veksa/transport-node:options');

/** The provider that answers frames: usually the product's router over its services. */
export interface ITransportHandler<TSession = unknown, TData extends object = Record<string, unknown>> {
    handle(message: ISocketMessage, context: IRequestContext<TSession, TData>): Promise<ISocketMessage> | ISocketMessage;
}

export interface ITransportModuleAsyncOptions<TSession = unknown, TData extends object = Record<string, unknown>> {
    imports?: ModuleMetadata['imports'];
    inject?: (InjectionToken | OptionalFactoryDependency)[];
    /** The server's options; `handler` is left out, it comes from the `handler` provider. */
    useFactory(...args: any[]): Promise<Omit<ITransportServerOptions<TSession, TData>, 'handler'>> | Omit<ITransportServerOptions<TSession, TData>, 'handler'>;
    /**
     * The class of the frame handler, a provider of the application (it may inject `TRANSPORT_SERVER` itself). It is
     * looked up when the application has bootstrapped, so a handler and the services it calls can depend on the
     * server without a cycle.
     */
    handler: Type<ITransportHandler<TSession, TData>>;
    /** Serve the socket on the application's HTTP server. Default true; false to call `attach` yourself. */
    attach?: boolean;
    /** Make `TRANSPORT_SERVER` injectable everywhere. Default true. */
    global?: boolean;
}

interface IModuleOptions {
    handler: Type<ITransportHandler<any, any>>;
    attach: boolean;
}

@Injectable()
class TransportLifecycle implements OnApplicationBootstrap, BeforeApplicationShutdown {
    constructor(
        @Inject(TRANSPORT_SERVER) private readonly server: TransportServer<any, any>,
        @Inject(TRANSPORT_MODULE_OPTIONS) private readonly options: IModuleOptions,
        @Inject(ModuleRef) private readonly moduleRef: ModuleRef,
        @Inject(HttpAdapterHost) private readonly adapterHost: HttpAdapterHost,
    ) {}

    public async onApplicationBootstrap(): Promise<void> {
        const handler = this.moduleRef.get(this.options.handler, {strict: false});

        this.server.setHandler((message, context) => handler.handle(message, context));

        if (!this.options.attach) {
            await this.server.listen();

            return;
        }

        const httpServer = this.adapterHost.httpAdapter?.getHttpServer();

        if (!httpServer) {
            throw new Error('TransportModule: the application has no HTTP server to attach the socket to');
        }

        await this.server.attach(httpServer);
    }

    public async beforeApplicationShutdown(): Promise<void> {
        await this.server.close();
    }
}

/**
 * Serves the protocol from a NestJS application: builds the `TransportServer`, sets the handler provider on it and
 * attaches it to the application's HTTP server at bootstrap, and closes it gracefully on shutdown (call
 * `app.enableShutdownHooks()`). No WebSocket adapter or gateway is needed.
 */
@Module({})
export class TransportModule {
    public static forRootAsync<TSession = unknown, TData extends object = Record<string, unknown>>(
        options: ITransportModuleAsyncOptions<TSession, TData>,
    ): DynamicModule {
        return {
            module: TransportModule,
            global: options.global ?? true,
            imports: options.imports ?? [],
            providers: [
                {
                    provide: TRANSPORT_MODULE_OPTIONS,
                    useValue: {handler: options.handler, attach: options.attach ?? true} satisfies IModuleOptions,
                },
                {
                    provide: TRANSPORT_SERVER,
                    inject: options.inject ?? [],
                    useFactory: async (...args: unknown[]) => new TransportServer<TSession, TData>(await options.useFactory(...args)),
                },
                {provide: TransportServer, useExisting: TRANSPORT_SERVER},
                TransportLifecycle,
            ],
            exports: [TRANSPORT_SERVER, TransportServer],
        };
    }
}

/** `@InjectTransport() private readonly transport: TransportServer<Session>`. */
export const InjectTransport = (): ParameterDecorator & PropertyDecorator => Inject(TRANSPORT_SERVER);

export {TransportServer};
