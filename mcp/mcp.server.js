// @ts-check
import { McpServer } from '@modelcontextprotocol/server';
import { z } from 'zod';
import version from '../helpers/version.js';

/**
 * Factory to create and configure a new McpServer.
 *
 * The 2026-07-28 MCP revision is stateless: `mcp.routes.js` calls this once
 * per HTTP request, so it must stay cheap. The user is resolved lazily through
 * `getUser`, only by the tools that need one, so `tools/list` and
 * `server/discover` never reach Cosmos DB or Bungie.
 *
 * @param {Object} deps - The dependencies for the server.
 * @param {import('../destiny2/destiny2.controller.js').default} deps.destinyController - The Destiny 2 controller instance.
 * @param {() => Promise<import('../destiny/destiny.service.js').CurrentUser>} deps.getUser - Resolves the user the tools act for.
 * @returns {McpServer} A new McpServer instance configured for the given user.
 */
export function createMcpServer({ destinyController, getUser }) {
    const server = new McpServer({
        name: 'destiny-ghost',
        version,
    });
    const characterSchema = z.object({
        characterId: z.string(),
        className: z.string(),
        powerLevel: z.number(),
    });
    const itemSchema = z.object({
        itemTypeAndTierDisplayName: z.string(),
        displayProperties: z.object({
            name: z.string(),
        }),
    });

    server.registerTool(
        'get-characters',
        {
            title: 'Get Destiny 2 Characters',
            description: 'Return the list of Destiny 2 characters for the authenticated user.',
            outputSchema: z.object({ characters: z.array(characterSchema) }),
        },
        async () => {
            const user = await getUser();
            const characters = await destinyController.getCharacters(
                user.displayName,
                user.membershipType,
            );
            const validation = z.array(characterSchema).safeParse(characters);

            if (!validation.success) {
                throw new Error('Validation of character list failed');
            }

            // The parsed data, not `characters`: Zod strips the fields the
            // output schema doesn't declare, and clients reject extra fields.
            return {
                content: [{ type: 'text', text: `Retrieved ${characters.length} characters.` }],
                structuredContent: { characters: validation.data },
            };
        },
    );

    server.registerTool(
        'get-xur-inventory-for-character',
        {
            title: "Get Xur's Inventory for a Character",
            description: 'Return the list of items Xur is selling for a character.',
            inputSchema: z.object({ characterId: z.string() }),
            outputSchema: z.object({ items: z.array(itemSchema) }),
        },
        async ({ characterId }) => {
            const user = await getUser();
            const items = await destinyController.getXur(
                user.displayName,
                user.membershipType,
                characterId,
            );
            const validation = z.array(itemSchema).safeParse(items);
            if (!validation.success) {
                throw new Error('Validation of Xur inventory failed');
            }

            // As with characters, return the parsed data so only the declared
            // fields of each manifest item definition go out.
            const { data: validItems } = validation;

            return {
                content: [{ type: 'text', text: `Retrieved ${validItems.length} items.` }],
                structuredContent: { items: validItems },
            };
        },
    );

    return server;
}
