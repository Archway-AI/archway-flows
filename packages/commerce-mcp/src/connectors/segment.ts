import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
} from '../http-client.js';
import type { SegmentProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

export function createSegmentHandlers(cfg: SegmentProviderConfig): Record<string, ToolHandler> {
  const basicAuth = `Basic ${Buffer.from(`${cfg.writeKey}:`).toString('base64')}`;

  return {
    async segment_track_event(args, ctx) {
      const userId = String(args.user_id).trim();
      const event = String(args.event).trim();
      const messageId = String(args.message_id).trim();

      const url = new URL(`${cfg.baseUrl}/v1/track`);
      assertUrlWithinBase('segment', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'segment',
        url.toString(),
        {
          method: 'POST',
          headers: {
            authorization: basicAuth,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            userId,
            event,
            messageId,
          }),
        },
        ctx,
      );
      assertUpstreamOk('segment', response, 'segment_track_event');
      const accepted = isObject(response.json) && typeof response.json.success === 'boolean'
        ? response.json.success
        : true;
      return {
        accepted,
        message_id: messageId.slice(0, 128),
      };
    },
  };
}
