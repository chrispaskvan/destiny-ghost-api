/**
 * Exercises `createMcpServer` through the real SDK handler, the same way
 * `mcp.routes.js` serves it, to pin down the 2026-07-28 wire behavior: no
 * handshake, per-request `_meta`, and 2025-era clients rejected.
 */
import { createMcpHandler } from '@modelcontextprotocol/server';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createMcpServer } from './mcp.server.js';

const protocolVersion = '2026-07-28';
const meta = {
    'io.modelcontextprotocol/protocolVersion': protocolVersion,
    'io.modelcontextprotocol/clientInfo': { name: 'spec', version: '1.0.0' },
    'io.modelcontextprotocol/clientCapabilities': {},
};

describe('MCP 2026-07-28 handler', () => {
    let destinyController;
    let getUser;
    let handler;

    /**
     * @param {string} method
     * @param {Record<string, unknown>} [params]
     */
    const send = async (method, params = {}) => {
        const headers = {
            accept: 'application/json, text/event-stream',
            'content-type': 'application/json',
            'mcp-method': method,
            'mcp-protocol-version': protocolVersion,
            ...(typeof params.name === 'string' ? { 'mcp-name': params.name } : {}),
        };
        const response = await handler.fetch(
            new Request('http://localhost/mcp', {
                method: 'POST',
                headers,
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method,
                    params: { ...params, _meta: meta },
                }),
            }),
        );

        return { status: response.status, body: await response.json() };
    };

    beforeEach(() => {
        destinyController = {
            getCharacters: vi.fn(),
            getXur: vi.fn(),
        };
        getUser = vi.fn().mockResolvedValue({ displayName: 'guardian', membershipType: 3 });
        handler = createMcpHandler(() => createMcpServer({ destinyController, getUser }), {
            legacy: 'reject',
        });
    });

    it('lists both tools without an initialize handshake or resolving the user', async () => {
        const { status, body } = await send('tools/list');

        expect(status).toBe(200);
        expect(body.result.tools.map(({ name }) => name)).toEqual([
            'get-characters',
            'get-xur-inventory-for-character',
        ]);
        expect(getUser).not.toHaveBeenCalled();
    });

    it('calls get-characters and returns structured content', async () => {
        const characters = [{ characterId: '1', className: 'Titan', powerLevel: 2000 }];

        destinyController.getCharacters.mockResolvedValue(characters);

        const { status, body } = await send('tools/call', {
            name: 'get-characters',
            arguments: {},
        });

        expect(status).toBe(200);
        expect(body.result.structuredContent).toEqual({ characters });
        expect(destinyController.getCharacters).toHaveBeenCalledWith('guardian', 3);
    });

    it('reports a failing tool as an error result', async () => {
        destinyController.getXur.mockResolvedValue([{ itemTypeAndTierDisplayName: 'Exotic' }]);

        const { status, body } = await send('tools/call', {
            name: 'get-xur-inventory-for-character',
            arguments: { characterId: '1' },
        });

        expect(status).toBe(200);
        expect(body.result.isError).toBe(true);
    });

    it('rejects a 2025-era initialize', async () => {
        const response = await handler.fetch(
            new Request('http://localhost/mcp', {
                method: 'POST',
                headers: {
                    accept: 'application/json, text/event-stream',
                    'content-type': 'application/json',
                },
                body: JSON.stringify({
                    jsonrpc: '2.0',
                    id: 1,
                    method: 'initialize',
                    params: {
                        protocolVersion: '2025-11-25',
                        capabilities: {},
                        clientInfo: { name: 'legacy', version: '1.0.0' },
                    },
                }),
            }),
        );
        const body = await response.json();

        expect(body.error.data.supported).toEqual([protocolVersion]);
    });
});
