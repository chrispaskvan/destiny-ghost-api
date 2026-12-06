// @ts-check
/**
 * MCP over Streamable HTTP, 2026-07-28 revision only.
 *
 * The protocol is stateless: there is no initialize handshake and no
 * `Mcp-Session-Id`, so nothing is kept between requests and any instance
 * behind the load balancer can answer any request. Each request gets a fresh
 * McpServer from `createMcpServer`. 2025-era clients are rejected with the
 * unsupported-protocol-version error (`legacy: 'reject'`).
 */
import { toNodeHandler } from '@modelcontextprotocol/node';
import { createMcpHandler } from '@modelcontextprotocol/server';
import { Router } from 'express';
import authorizeUser from '../authorization/authorization.middleware.js';
import configuration from '../helpers/config.js';
import log from '../helpers/log.js';
import { createMcpServer } from './mcp.server.js';

/**
 * @typedef {Object} McpRoutesOptions
 * @property {import('../destiny2/destiny2.controller.js').default} destinyController
 */

/**
 * @param {McpRoutesOptions} options
 * @returns {import('express').Router}
 */
const routes = ({ destinyController }) => {
    const mcpRouter = Router();
    /** @param {Error} err */
    const onerror = err => log.error({ err }, 'MCP request failed');

    /**
     * The tools act for the configured administrator. Resolved at most once
     * per request, and only when a tool asks for it.
     *
     * @returns {() => Promise<import('../destiny/destiny.service.js').CurrentUser>}
     */
    const userResolver = () => {
        /** @type {Promise<import('../destiny/destiny.service.js').CurrentUser> | undefined} */
        let pending;

        return () => {
            pending ??= (async () => {
                const { displayName, membershipType } = configuration.administrators[0];
                const user = await destinyController.getCurrentUser(displayName, membershipType);

                if (!user) {
                    log.error(
                        { displayName },
                        'The configured administrator has no playable Destiny membership.',
                    );

                    throw new Error('No playable Destiny membership.');
                }

                return user;
            })();

            return pending;
        };
    };

    const handler = createMcpHandler(
        () => createMcpServer({ destinyController, getUser: userResolver() }),
        { legacy: 'reject', onerror },
    );
    const nodeHandler = toNodeHandler(handler, { onerror });

    // `express.json()` has already drained the body, so hand over the parsed one.
    mcpRouter.post('/', authorizeUser, (req, res) => nodeHandler(req, res, req.body));

    return mcpRouter;
};

export default routes;
