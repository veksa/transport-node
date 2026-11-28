import {defineConfig, Options} from 'tsup';

// The root and every subpath are separate entries: `/nest` and `/redis` load only when imported, so their optional
// peers (NestJS, ioredis) are never required by a user of the root.
export default defineConfig((options): Options[] => {
    const commonOptions: Options = {
        entry: {
            index: 'src/index.ts',
            address: 'src/address/index.ts',
            nest: 'src/nest/index.ts',
            redis: 'src/redis/index.ts',
            testing: 'src/testing/index.ts',
        },
        sourcemap: true,
        target: ['node20'],
        platform: 'node',
        external: ['@nestjs/common', '@nestjs/core', '@veksa/transport', 'ioredis', 'ws'],
        ...options,
    };

    return [
        {
            ...commonOptions,
            name: 'ESM',
            format: ['esm'],
            outExtension: () => ({js: '.mjs'}),
        },
        {
            ...commonOptions,
            format: 'cjs',
            // One copy of the shared code across entries, so `TransportServer` from `/nest` is the root's class
            // (it is a DI token).
            splitting: true,
            outDir: './dist/cjs/',
            outExtension: () => ({js: '.cjs'}),
        },
        {
            ...commonOptions,
            name: 'Type Definitions',
            format: ['cjs'],
            dts: {only: true},
        },
    ];
});
