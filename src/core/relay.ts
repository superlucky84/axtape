export type AxtapeRelayDirection = 'main-to-relay' | 'relay-to-main';

export interface AxtapeRelayEnvelope {
  __axtapeRelay: true;
  channelId: string;
  direction: AxtapeRelayDirection;
  payload: Record<string, unknown>;
}

export function createRelayEnvelope(
  channelId: string,
  direction: AxtapeRelayDirection,
  payload: Record<string, unknown>,
): AxtapeRelayEnvelope {
  return {
    __axtapeRelay: true,
    channelId,
    direction,
    payload,
  };
}

export function isValidRelayMessage(
  event: { source: unknown; data: unknown },
  expectedWindow: unknown,
  expectedChannelId: string,
  expectedDirection: AxtapeRelayDirection,
): event is { source: unknown; data: AxtapeRelayEnvelope } {
  if (!expectedChannelId || event.source !== expectedWindow) return false;
  const data = event.data;
  if (!data || typeof data !== 'object') return false;
  const env = data as Partial<AxtapeRelayEnvelope>;
  return (
    env.__axtapeRelay === true &&
    typeof env.channelId === 'string' &&
    env.channelId === expectedChannelId &&
    env.direction === expectedDirection &&
    Boolean(env.payload) &&
    typeof env.payload === 'object'
  );
}
