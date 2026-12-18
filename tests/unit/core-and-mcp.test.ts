import { describe, expect, it } from 'vitest';
import {
  RingBuffer,
  computeContrastRatio,
  parseUserAgentFamily,
  redactSensitiveText,
  redactUrl,
} from '../../packages/core/dist/index.js';
import { BUGTAPE_MCP_TOOLS, BugtapeMcpHandler } from '../../packages/mcp/dist/index.js';

describe('@bugtape/core utilities', () => {
  it('enforces bounded FIFO eviction in RingBuffer', () => {
    const buf = new RingBuffer<number>(3);
    buf.push(1);
    buf.push(2);
    buf.push(3);
    buf.push(4);
    expect(buf.size).toBe(3);
    expect(buf.toArray()).toEqual([2, 3, 4]);
  });

  it('redacts emails, JWTs, bearer tokens, and card-like numbers', () => {
    const sample =
      'Failed for user alice@example.com with Bearer eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxIn0.abcDEF123 and card 4111-2222-3333-4444';
    const clean = redactSensitiveText(sample, 300);
    expect(clean).not.toContain('alice@example.com');
    expect(clean).not.toContain('eyJhbGci');
    expect(clean).not.toContain('4111-2222-3333-4444');
    expect(clean).toContain('[REDACTED]');
  });

  it('redacts query parameter values while preserving pathname and keys', () => {
    const redacted = redactUrl('https://shop.example.com/checkout?token=secret123&coupon=VIP');
    expect(redacted).toBe('https://shop.example.com/checkout?token=[REDACTED]&coupon=[REDACTED]');
  });

  it('classifies mobile WebViews and browsers cleanly', () => {
    expect(
      parseUserAgentFamily(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148 KAKAOTALK 11.0',
      ),
    ).toBe('iOS WebView 18');
    expect(
      parseUserAgentFamily(
        'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
      ),
    ).toBe('iOS Safari 18');
    expect(
      parseUserAgentFamily(
        'Mozilla/5.0 (Linux; Android 14; Pixel 8; wv) AppleWebKit/537.36 Chrome/128.0.0.0 Mobile Safari/537.36',
      ),
    ).toBe('Android WebView');
  });

  it('computes WCAG contrast ratios accurately', () => {
    expect(computeContrastRatio('rgb(0, 0, 0)', 'rgb(255, 255, 255)')).toBe(21);
    const low = computeContrastRatio('rgb(180, 180, 180)', 'rgb(255, 255, 255)');
    expect(low).not.toBeNull();
    expect(low!).toBeLessThan(3);
  });
});

describe('@bugtape/mcp protocol & self-repairable errors', () => {
  it('exposes all 7 Phase-1 tools including bugtape_inspect_styles', async () => {
    const handler = new BugtapeMcpHandler({ bridgeUrl: 'http://127.0.0.1:59999' });
    const initResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
    });
    expect((initResp?.result as { serverInfo: { name: string } }).serverInfo.name).toBe('bugtape-mcp');

    const listResp = await handler.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/list',
    });
    const tools = (listResp?.result as { tools: typeof BUGTAPE_MCP_TOOLS }).tools;
    expect(tools.map(t => t.name)).toEqual([
      'bugtape_list_sessions',
      'bugtape_get_latest_tape',
      'bugtape_layout_audit',
      'bugtape_scroll_map',
      'bugtape_inspect_styles',
      'bugtape_act_and_trace',
      'bugtape_save_tape',
    ]);
  });

  it('returns structured INVALID_INPUT error when selector is missing on bugtape_inspect_styles', async () => {
    const handler = new BugtapeMcpHandler({ bridgeUrl: 'http://127.0.0.1:59999' });
    const res = await handler.callTool('bugtape_inspect_styles', {});
    expect(res.isError).toBe(true);
    expect((res.payload as { error: { code: string; suggested_action: string } }).error.code).toBe(
      'INVALID_INPUT',
    );
    expect(
      (res.payload as { error: { suggested_action: string } }).error.suggested_action,
    ).toContain('selector');
  });

  it('returns structured BRIDGE_UNREACHABLE error when dev server is down', async () => {
    const handler = new BugtapeMcpHandler({ bridgeUrl: 'http://127.0.0.1:59999' });
    const res = await handler.callTool('bugtape_list_sessions', {});
    expect(res.isError).toBe(true);
    expect((res.payload as { error: { code: string } }).error.code).toBe('BRIDGE_UNREACHABLE');
  });
});
