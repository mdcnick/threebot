#!/usr/bin/env node
// The stdio MCP bridge moved to threebot-mcp-bridge.mjs: plain JavaScript on node:http, so each of
// the processes Antigravity and Pi start per Bot skips Node's TypeScript stripper and undici
// (about half the RSS on Linux). This path stays for any MCP config written before that change,
// until the gateway rewrites it on its next sync.
import "./threebot-mcp-bridge.mjs";
