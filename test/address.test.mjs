// The `/address` entry, on the built package: it must load nothing but Node's own modules, so a web panel's server
// code can import it without the socket server, `ws` or `@veksa/transport`.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {createRequire, isBuiltin} from 'node:module';
import {describe, it} from 'node:test';
import * as esm from '../dist/address.mjs';

const require = createRequire(import.meta.url);
const cjs = require('../dist/cjs/address.cjs');

const imported = url => {
    const source = readFileSync(url, 'utf8');

    return [...source.matchAll(/(?:from\s*|require\()\s*['"]([^'"]+)['"]/g)].map(match => match[1]);
};

describe('/address', () => {
    it('imports only Node modules, through every chunk it loads', () => {
        for (const entry of ['../dist/address.mjs', '../dist/cjs/address.cjs']) {
            const seen = new Set();
            const walk = url => {
                if (seen.has(url.href)) {
                    return;
                }

                seen.add(url.href);

                for (const specifier of imported(url)) {
                    if (specifier.startsWith('./') || specifier.startsWith('../')) {
                        walk(new URL(specifier, url));
                    } else {
                        assert.ok(isBuiltin(specifier), `${url.pathname} imports ${specifier}`);
                    }
                }
            };

            walk(new URL(entry, import.meta.url));
        }
    });

    it('resolves in both builds', () => {
        for (const build of [esm, cjs]) {
            const resolve = build.createHeaderAddressResolver({realIpHeader: 'x-real-ip'});

            assert.equal(resolve(new Headers({'x-real-ip': '203.0.113.7'})), '203.0.113.7');
            assert.equal(build.limitBucket('2001:db8:1:2::1'), '2001:db8:1:2::/64');
        }
    });
});
