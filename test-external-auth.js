#!/usr/bin/env node

// Simple test script for external auth mode
import http from 'node:http';

const serverUrl = 'http://127.0.0.1:3001';

function makeRequest(method, headers = {}, body = null) {
    return new Promise((resolve, reject) => {
        const options = {
            method: 'POST',
            headers: {
                'Content-Type': 'application/json',
                Accept: 'application/json, text/event-stream',
                ...headers,
            },
        };

        const req = http.request(serverUrl, options, (res) => {
            let data = '';
            res.on('data', (chunk) => (data += chunk));
            res.on('end', () => {
                try {
                    const parsed = JSON.parse(data);
                    resolve({ status: res.statusCode, data: parsed });
                } catch (e) {
                    resolve({ status: res.statusCode, data });
                }
            });
        });

        req.on('error', reject);
        if (body) req.write(JSON.stringify(body));
        req.end();
    });
}

async function testMcpProtocol() {
    console.log('Testing MCP Protocol Compliance...\n');

    // Test 1: Initialize
    console.log('1. Testing initialize method...');
    const initResponse = await makeRequest(
        'POST',
        {},
        {
            jsonrpc: '2.0',
            method: 'initialize',
            params: {
                protocolVersion: '2024-11-05',
                capabilities: {},
                clientInfo: { name: 'test-client', version: '1.0.0' },
            },
            id: 1,
        },
    );
    console.log(`   Status: ${initResponse.status}`);
    console.log(`   Response: ${JSON.stringify(initResponse.data, null, 2)}\n`);

    // Test 2: Tools list (should work without auth)
    console.log('2. Testing tools/list method...');
    const toolsResponse = await makeRequest(
        'POST',
        {},
        {
            jsonrpc: '2.0',
            method: 'tools/list',
            params: {},
            id: 2,
        },
    );
    console.log(`   Status: ${toolsResponse.status}`);
    console.log(
        `   Tools count: ${toolsResponse.data.result?.tools?.length || 0}`,
    );
    if (toolsResponse.data.result?.tools) {
        console.log(
            `   Available tools: ${toolsResponse.data.result.tools.map((t) => t.name).join(', ')}`,
        );
    }
    console.log();

    // Test 3: Tool call without auth (should fail)
    console.log('3. Testing tools/call without authorization (should fail)...');
    const noAuthResponse = await makeRequest(
        'POST',
        {},
        {
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
                name: 'list-calendars',
                arguments: {},
            },
            id: 3,
        },
    );
    console.log(`   Status: ${noAuthResponse.status}`);
    console.log(
        `   Response: ${JSON.stringify(noAuthResponse.data, null, 2)}\n`,
    );

    // Test 4: Tool call with fake auth (should fail)
    console.log(
        '4. Testing tools/call with fake authorization (should fail)...',
    );
    const fakeAuthResponse = await makeRequest(
        'POST',
        {
            Authorization: 'Bearer fake-token',
        },
        {
            jsonrpc: '2.0',
            method: 'tools/call',
            params: {
                name: 'list-calendars',
                arguments: {},
            },
            id: 4,
        },
    );
    console.log(`   Status: ${fakeAuthResponse.status}`);
    console.log(
        `   Response: ${JSON.stringify(fakeAuthResponse.data, null, 2)}\n`,
    );

    console.log('Test complete!');
}

testMcpProtocol().catch(console.error);
