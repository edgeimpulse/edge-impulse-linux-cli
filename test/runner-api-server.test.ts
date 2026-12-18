import assert from 'node:assert';
import { AddressInfo } from 'node:net';
import { Server as HttpServer } from 'node:http';
import { startApiServer } from '../cli/linux/runner-utils';
import type { LinuxImpulseRunner, ModelInformation } from '../library/classifier/linux-impulse-runner';
import type { RunnerBlockThreshold } from '../library/classifier/linux-impulse-runner-types';

/**
 * Posts features to a real /api/features endpoint backed by a fake runner that returns
 * the given classification, and returns the classification from the HTTP response.
 */
async function classifyViaApiServer(thresholds: RunnerBlockThreshold[],
                                    classification: Record<string, number>) {
    const originalListen = HttpServer.prototype.listen;
    let server: HttpServer | undefined;
    // startApiServer does not return its server; capture it so we can read the port and close it.
    HttpServer.prototype.listen = function(this: HttpServer, ...args: unknown[]) {
        // listen() returns the server itself
        server = originalListen.apply(this, <Parameters<typeof originalListen>>args);
        return server;
    } as typeof originalListen;

    const model = {
        project: { owner: 'owner', name: 'project', deploy_version: 1, id: 1 },
        modelParameters: {
            model_type: 'classification',
            input_features_count: 3,
            thresholds: thresholds,
        },
    } as unknown as ModelInformation;
    const runner = {
        getModel: () => model,
        classify: () => Promise.resolve({ result: { classification: { ...classification } }, timing: { } }),
    } as unknown as LinuxImpulseRunner;

    try {
        await startApiServer({
            model,
            runner,
            projectStudioUrl: '',
            port: 0,
            printIncomingInferenceReqs: false,
        });
        assert(server, 'API server did not listen');
        const port = (<AddressInfo>server.address()).port;
        const res = await fetch(`http://127.0.0.1:${port}/api/features`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ features: [ 0, 0, 0 ] }),
        });
        assert.strictEqual(res.status, 200);
        return (<{ result: { classification: Record<string, number> } }>await res.json()).result.classification;
    }
    finally {
        HttpServer.prototype.listen = originalListen;
        await new Promise(resolve => server ? server.close(resolve) : resolve(undefined));
    }
}

describe('runner API server /api/features', () => {
    // Regression models are reported as model_type 'classification' by the .eim, but have no
    // 'classification' min_score threshold. Their output must be returned unmodified.
    it('does not clamp negative or small regression outputs', async () => {
        const classification = await classifyViaApiServer([], { value: -9.16 });
        assert.deepStrictEqual(classification, { value: -9.16 });

        const small = await classifyViaApiServer([], { value: 0.0005 });
        assert.deepStrictEqual(small, { value: 0.0005 });
    });

    it('still filters classification scores below min_score when set', async () => {
        const classification = await classifyViaApiServer(
            [{ id: 42, type: 'classification', min_score: 0.5 }],
            { low: 0.2, high: 0.8 });
        assert.deepStrictEqual(classification, { low: 0, high: 0.8 });
    });
});
