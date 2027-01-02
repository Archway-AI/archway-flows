import { isObject } from '@archwayai/flows-extensions';
import {
  assertUpstreamOk,
  assertUrlWithinBase,
  boundedHttpFetch,
  encodeSafePathSegment,
} from '../http-client.js';
import { CommerceMcpError, type TwilioProviderConfig } from '../types.js';
import type { ToolHandler } from './shopify.js';

function nonEmptyStr(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

export function createTwilioHandlers(cfg: TwilioProviderConfig): Record<string, ToolHandler> {
  const encodedAccountSid = encodeSafePathSegment('twilio', 'account_sid', cfg.accountSid);
  const basicAuth = `Basic ${Buffer.from(`${cfg.accountSid}:${cfg.authToken}`).toString('base64')}`;

  return {
    async twilio_send_sms(args, ctx) {
      const to = String(args.to).trim();
      const from = String(args.from).trim();
      const body = String(args.body);

      const url = new URL(`${cfg.baseUrl}/2010-04-01/Accounts/${encodedAccountSid}/Messages.json`);
      assertUrlWithinBase('twilio', cfg.baseUrl, url);

      const form = new URLSearchParams({ To: to, From: from, Body: body });
      const response = await boundedHttpFetch(
        'twilio',
        url.toString(),
        {
          method: 'POST',
          headers: {
            authorization: basicAuth,
            'content-type': 'application/x-www-form-urlencoded',
            accept: 'application/json',
          },
          body: form.toString(),
        },
        ctx,
      );
      assertUpstreamOk('twilio', response, 'twilio_send_sms');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'twilio send sms returned non-JSON body', {
          provider: 'twilio',
          status: response.status,
        });
      }
      const messageSid = nonEmptyStr(response.json.sid) ?? nonEmptyStr(response.json.message_sid);
      const status = nonEmptyStr(response.json.status) ?? 'queued';
      if (!messageSid) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'twilio send sms response missing sid', {
          provider: 'twilio',
          status: response.status,
        });
      }
      return {
        message_sid: messageSid.slice(0, 64),
        status: status.slice(0, 32),
      };
    },

    async twilio_get_message_status(args, ctx) {
      const rawSid = String(args.message_sid).trim();
      const encodedSid = encodeSafePathSegment('twilio', 'message_sid', rawSid);
      const url = new URL(`${cfg.baseUrl}/2010-04-01/Accounts/${encodedAccountSid}/Messages/${encodedSid}.json`);
      assertUrlWithinBase('twilio', cfg.baseUrl, url);

      const response = await boundedHttpFetch(
        'twilio',
        url.toString(),
        {
          method: 'GET',
          headers: {
            authorization: basicAuth,
            accept: 'application/json',
          },
        },
        ctx,
      );
      assertUpstreamOk('twilio', response, 'twilio_get_message_status');
      if (!isObject(response.json)) {
        throw new CommerceMcpError('UPSTREAM_HTTP_ERROR', 'twilio get message status returned non-JSON body', {
          provider: 'twilio',
          status: response.status,
        });
      }
      const messageSid = nonEmptyStr(response.json.sid) ?? rawSid;
      const status = nonEmptyStr(response.json.status) ?? 'unknown';
      return {
        message_sid: messageSid.slice(0, 64),
        status: status.slice(0, 32),
      };
    },
  };
}
