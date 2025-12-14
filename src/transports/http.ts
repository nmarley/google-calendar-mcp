import { AsyncLocalStorage } from 'node:async_hooks';
import http from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { OAuth2Client } from 'google-auth-library';

export interface HttpTransportConfig {
    port?: number;
    host?: string;
    externalAuth?: boolean;
    googleClientId?: string;
    googleClientSecret?: string;
}

// Context storage for per-request OAuth2Client
export const requestContext = new AsyncLocalStorage<{
    oauth2Client?: OAuth2Client;
}>();

// Helper to get current request context
export function getCurrentRequestContext():
    | { oauth2Client?: OAuth2Client }
    | undefined {
    return requestContext.getStore();
}

export class HttpTransportHandler {
    private server: McpServer;
    private config: HttpTransportConfig;

    constructor(server: McpServer, config: HttpTransportConfig = {}) {
        this.server = server;
        this.config = config;
    }

    private extractGoogleToken(req: http.IncomingMessage): string | null {
        const authHeader = req.headers.authorization;
        if (!authHeader || !authHeader.startsWith('Bearer ')) {
            return null;
        }
        return authHeader.substring(7); // Remove 'Bearer ' prefix
    }

    private async validateGoogleToken(
        token: string,
    ): Promise<OAuth2Client | null> {
        try {
            const oauth2Client = new OAuth2Client(
                this.config.googleClientId,
                this.config.googleClientSecret,
            );

            oauth2Client.setCredentials({
                access_token: token,
            });

            // Validate token by making a test request to Google
            const tokenInfo = await oauth2Client.getTokenInfo(token);
            if (!tokenInfo.access_type) {
                return null;
            }

            return oauth2Client;
        } catch (error) {
            return null;
        }
    }

    async connect(): Promise<void> {
        const port = this.config.port || 3000;
        const host = this.config.host || '127.0.0.1';

        // Configure transport for stateless mode to allow multiple initialization cycles
        const transport = new StreamableHTTPServerTransport({
            sessionIdGenerator: undefined, // Stateless mode - allows multiple initializations
        });

        await this.server.connect(transport);

        // Create HTTP server to handle the StreamableHTTP transport
        const httpServer = http.createServer(async (req, res) => {
            // Validate Origin header to prevent DNS rebinding attacks (MCP spec requirement)
            const origin = req.headers.origin;
            const allowedOrigins = [
                'http://localhost',
                'http://127.0.0.1',
                'https://localhost',
                'https://127.0.0.1',
            ];

            // For requests with Origin header, validate it
            if (
                origin &&
                !allowedOrigins.some((allowed) => origin.startsWith(allowed))
            ) {
                res.writeHead(403, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        error: 'Forbidden: Invalid origin',
                        message: 'Origin header validation failed',
                    }),
                );
                return;
            }

            // Basic request size limiting (prevent DoS)
            const contentLength = Number.parseInt(
                req.headers['content-length'] || '0',
                10,
            );
            const maxRequestSize = 10 * 1024 * 1024; // 10MB limit
            if (contentLength > maxRequestSize) {
                res.writeHead(413, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        error: 'Payload Too Large',
                        message: 'Request size exceeds maximum allowed size',
                    }),
                );
                return;
            }

            // Handle CORS
            res.setHeader('Access-Control-Allow-Origin', '*');
            res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
            res.setHeader(
                'Access-Control-Allow-Headers',
                'Content-Type, mcp-session-id, Authorization',
            );

            if (req.method === 'OPTIONS') {
                res.writeHead(200);
                res.end();
                return;
            }

            // Validate Accept header for MCP requests (spec requirement)
            if (req.method === 'POST' || req.method === 'GET') {
                const acceptHeader = req.headers.accept;
                if (
                    acceptHeader &&
                    !acceptHeader.includes('application/json') &&
                    !acceptHeader.includes('text/event-stream') &&
                    !acceptHeader.includes('*/*')
                ) {
                    res.writeHead(406, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            error: 'Not Acceptable',
                            message:
                                'Accept header must include application/json or text/event-stream',
                        }),
                    );
                    return;
                }
            }

            // Handle health check endpoint
            if (req.method === 'GET' && req.url === '/health') {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(
                    JSON.stringify({
                        status: 'healthy',
                        server: 'google-calendar-mcp',
                        version: '1.3.0',
                        timestamp: new Date().toISOString(),
                    }),
                );
                return;
            }

            // Handle token authentication for external auth mode
            if (
                this.config.externalAuth &&
                req.method === 'POST' &&
                req.url === '/'
            ) {
                let body = '';
                req.on('data', (chunk) => {
                    body += chunk;
                });
                await new Promise((resolve) => req.on('end', resolve));

                try {
                    const requestData = JSON.parse(body);

                    // Skip auth for initialize and tools/list methods
                    if (
                        requestData.method === 'initialize' ||
                        requestData.method === 'tools/list'
                    ) {
                        // Allow these calls without authentication, but still run in context
                        return await requestContext.run({}, async () => {
                            // Create new request with parsed body for transport handler
                            const bodyBuffer = Buffer.from(body);
                            const newReq = Object.assign(
                                Object.create(req),
                                req,
                                {
                                    _readableState: undefined,
                                    readable: false,
                                },
                            );

                            // Mock readable stream for transport
                            let bodyPosition = 0;
                            newReq.read = () => {
                                if (bodyPosition < bodyBuffer.length) {
                                    const chunk =
                                        bodyBuffer.slice(bodyPosition);
                                    bodyPosition = bodyBuffer.length;
                                    return chunk;
                                }
                                return null;
                            };
                            newReq.on = (event: string, listener: any) => {
                                if (event === 'data') {
                                    process.nextTick(() =>
                                        listener(bodyBuffer),
                                    );
                                }
                                if (event === 'end') {
                                    process.nextTick(() => listener());
                                }
                                return newReq;
                            };

                            return await transport.handleRequest(newReq, res);
                        });
                    }
                    if (requestData.method === 'tools/call') {
                        // Require authentication for tool calls
                        const token = this.extractGoogleToken(req);
                        if (!token) {
                            res.writeHead(401, {
                                'Content-Type': 'application/json',
                            });
                            res.end(
                                JSON.stringify({
                                    jsonrpc: '2.0',
                                    error: {
                                        code: -32003,
                                        message:
                                            'Authorization header with Bearer token required',
                                    },
                                    id: requestData.id || null,
                                }),
                            );
                            return;
                        }

                        const oauth2Client =
                            await this.validateGoogleToken(token);
                        if (!oauth2Client) {
                            res.writeHead(401, {
                                'Content-Type': 'application/json',
                            });
                            res.end(
                                JSON.stringify({
                                    jsonrpc: '2.0',
                                    error: {
                                        code: -32003,
                                        message:
                                            'Invalid or expired Google OAuth token',
                                    },
                                    id: requestData.id || null,
                                }),
                            );
                            return;
                        }

                        // Store the OAuth2Client in async context and handle request
                        const context = { oauth2Client };
                        return await requestContext.run(context, async () => {
                            // Create new request with parsed body for transport handler
                            const bodyBuffer = Buffer.from(body);
                            const newReq = Object.assign(
                                Object.create(req),
                                req,
                                {
                                    _readableState: undefined,
                                    readable: false,
                                },
                            );

                            // Mock readable stream for transport
                            let bodyPosition = 0;
                            newReq.read = () => {
                                if (bodyPosition < bodyBuffer.length) {
                                    const chunk =
                                        bodyBuffer.slice(bodyPosition);
                                    bodyPosition = bodyBuffer.length;
                                    return chunk;
                                }
                                return null;
                            };
                            newReq.on = (event: string, listener: any) => {
                                if (event === 'data') {
                                    process.nextTick(() =>
                                        listener(bodyBuffer),
                                    );
                                }
                                if (event === 'end') {
                                    process.nextTick(() => listener());
                                }
                                return newReq;
                            };

                            return await transport.handleRequest(newReq, res);
                        });
                    }
                    // Other methods, handle normally
                    return await requestContext.run({}, async () => {
                        const bodyBuffer = Buffer.from(body);
                        const newReq = Object.assign(Object.create(req), req, {
                            _readableState: undefined,
                            readable: false,
                        });

                        let bodyPosition = 0;
                        newReq.read = () => {
                            if (bodyPosition < bodyBuffer.length) {
                                const chunk = bodyBuffer.slice(bodyPosition);
                                bodyPosition = bodyBuffer.length;
                                return chunk;
                            }
                            return null;
                        };
                        newReq.on = (event: string, listener: any) => {
                            if (event === 'data') {
                                process.nextTick(() => listener(bodyBuffer));
                            }
                            if (event === 'end') {
                                process.nextTick(() => listener());
                            }
                            return newReq;
                        };

                        return await transport.handleRequest(newReq, res);
                    });
                } catch (jsonError) {
                    // Invalid JSON, let transport handler deal with it
                    return await requestContext.run({}, async () => {
                        return await transport.handleRequest(req, res);
                    });
                }
            }

            // For non-external auth or non-POST requests, handle normally
            try {
                await requestContext.run({}, async () => {
                    return await transport.handleRequest(req, res);
                });
            } catch (error) {
                process.stderr.write(
                    `Error handling request: ${error instanceof Error ? error.message : error}\n`,
                );
                if (!res.headersSent) {
                    res.writeHead(500, { 'Content-Type': 'application/json' });
                    res.end(
                        JSON.stringify({
                            jsonrpc: '2.0',
                            error: {
                                code: -32603,
                                message: 'Internal server error',
                            },
                            id: null,
                        }),
                    );
                }
            }
        });

        httpServer.listen(port, host, () => {
            process.stderr.write(
                `Google Calendar MCP Server listening on http://${host}:${port}\n`,
            );
        });
    }
}
