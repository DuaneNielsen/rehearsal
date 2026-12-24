#!/usr/bin/env node
// Plays "claude -p" for the connection check: a token with "bad" in it is refused, one with "busy" cannot be told.
import { appendFileSync } from 'node:fs';

const token = process.env.CLAUDE_CODE_OAUTH_TOKEN || '';
if (process.env.FAKE_CLAUDE_LOG) appendFileSync(process.env.FAKE_CLAUDE_LOG, JSON.stringify({ argv: process.argv.slice(2), token, key: process.env.ANTHROPIC_API_KEY, config: process.env.CLAUDE_CONFIG_DIR }) + '\n');
const [status, result] = token.includes('bad') ? [401, 'Failed to authenticate. API Error: 401 OAuth access token is invalid.'] : token.includes('busy') ? [429, 'You have hit your limit'] : [null, 'OK'];
console.log(JSON.stringify({ type: 'result', is_error: status !== null, api_error_status: status, result }));
process.exit(status ? 1 : 0);
