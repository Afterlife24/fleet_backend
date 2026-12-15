import { describe, expect, it } from 'vitest';
import serverless from 'serverless-http';
import express from 'express';
import { isBinaryResponse } from '../../src/lambdaBinary.js';

describe('Lambda binary responses', () => {
  it('treats PDFs and images as binary, JSON and text as text', () => {
    expect(isBinaryResponse({ 'content-type': 'application/pdf' })).toBe(true);
    expect(isBinaryResponse({ 'content-type': 'image/png' })).toBe(true);
    expect(isBinaryResponse({ 'content-type': 'image/jpeg' })).toBe(true);
    expect(isBinaryResponse({ 'content-type': 'application/json; charset=utf-8' })).toBe(false);
    expect(isBinaryResponse({ 'content-type': 'text/html' })).toBe(false);
    expect(isBinaryResponse({})).toBe(false);
  });

  it('returns a PDF body through serverless-http byte for byte', async () => {
    const bytes = Buffer.from([0x25, 0x50, 0x44, 0x46, 0xb7, 0xff, 0x00, 0x89, 0x50, 0x4e, 0x47]);
    const app = express();
    app.get('/f', (_req, res) => { res.setHeader('Content-Type', 'application/pdf'); res.send(bytes); });
    const handler = serverless(app, { binary: (h: Record<string, unknown>) => isBinaryResponse(h) });
    const event = {
      version: '2.0', routeKey: '$default', rawPath: '/f', rawQueryString: '', headers: { host: 'x' },
      requestContext: { http: { method: 'GET', path: '/f', sourceIp: '1.1.1.1', userAgent: 't' }, stage: '$default' },
      isBase64Encoded: false,
    };
    const res = (await handler(event, {})) as { body: string; isBase64Encoded: boolean };
    expect(res.isBase64Encoded).toBe(true);
    expect(Buffer.from(res.body, 'base64').equals(bytes)).toBe(true);
  });
});
