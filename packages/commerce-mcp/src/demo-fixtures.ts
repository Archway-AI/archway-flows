import { createHash } from 'node:crypto';
import { getIsoCurrencyDecimals, parsePositiveAmountString } from './connectors/shopify.js';
import { CommerceMcpError } from './types.js';

function stableHex(seed: string, len = 8): string {
  return createHash('sha256').update(seed).digest('hex').slice(0, len);
}

function strArg(args: Record<string, unknown>, key: string, fallback: string): string {
  return typeof args[key] === 'string' && args[key].trim() ? args[key].trim() : fallback;
}

function strArrayArg(args: Record<string, unknown>, key: string): string[] {
  return Array.isArray(args[key]) ? args[key].filter((v): v is string => typeof v === 'string') : [];
}

export function executeDemoToolFixture(toolName: string, args: Record<string, unknown>): Record<string, unknown> | undefined {
  switch (toolName) {
    case 'shopify_get_order': {
      const orderId = strArg(args, 'order_id', '5678904821').replace(/^gid:\/\/shopify\/Order\//, '');
      const suffix = orderId.slice(-4) || '4821';
      const orderNumber = `#${suffix}`;
      return {
        order_id: orderId,
        order_number: orderNumber,
        name: orderNumber,
        total_cents: 78500,
        total_price: '785.00',
        currency: 'USD',
        fulfillment_status: 'unfulfilled',
        display_fulfillment_status: 'UNFULFILLED',
        financial_status: 'paid',
        tags: ['vip', 'demo'],
        note: null,
        email: 'demo-buyer@example.com',
        customer_email: 'demo-buyer@example.com',
        customer_id: '88001234',
        fulfillment_orders: [
          { id: `9900${suffix}`, status: 'open' },
        ],
        holdable_fulfillment_orders: [
          { id: `9900${suffix}`, status: 'open' },
        ],
        fulfillment_orders_truncated: false,
      };
    }
    case 'shopify_list_orders':
      return {
        orders: [
          { order_id: '5678904821', order_number: '#4821', total_cents: 78500, fulfillment_status: 'unfulfilled' },
          { order_id: '5678904822', order_number: '#4822', total_cents: 14900, fulfillment_status: 'fulfilled' },
        ],
      };
    case 'shopify_add_order_tag':
      return { order_id: strArg(args, 'order_id', '5678904821'), tag: strArg(args, 'tag', 'demo'), applied: true };
    case 'shopify_remove_order_tags':
      return { order_id: strArg(args, 'order_id', '5678904821'), tags: strArrayArg(args, 'tags'), removed: true };
    case 'shopify_update_order_note':
      return { order_id: strArg(args, 'order_id', '5678904821'), note: strArg(args, 'note', ''), updated: true };
    case 'shopify_hold_fulfillment_order': {
      const foId = strArg(args, 'fulfillment_order_id', '99004821');
      return {
        fulfillment_order_id: foId,
        hold_id: `gid://shopify/FulfillmentHold/demo_${stableHex(foId)}`,
        status: 'on_hold',
      };
    }
    case 'shopify_release_fulfillment_order_hold': {
      const foId = strArg(args, 'fulfillment_order_id', '99004821');
      const releaseAll = args.release_all === true;
      const rawHoldIds: string[] = [];
      if (typeof args.hold_id === 'string' && args.hold_id.trim()) rawHoldIds.push(args.hold_id.trim());
      if (Array.isArray(args.hold_ids)) {
        for (const item of args.hold_ids) {
          if (typeof item === 'string' && item.trim()) rawHoldIds.push(item.trim());
        }
      }
      const resolvedHoldIds = [
        ...new Set(
          rawHoldIds.map(id => (id.startsWith('gid://shopify/') ? id : `gid://shopify/FulfillmentHold/${id}`)),
        ),
      ];
      if (releaseAll && resolvedHoldIds.length > 0) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          'shopify shopify_release_fulfillment_order_hold: specify either hold_id/hold_ids or release_all: true, not both',
          { provider: 'shopify' },
        );
      }
      if (!releaseAll && resolvedHoldIds.length === 0) {
        throw new CommerceMcpError(
          'HOLD_ID_REQUIRED',
          'shopify shopify_release_fulfillment_order_hold requires hold_id, non-empty hold_ids, or explicit release_all: true',
          { provider: 'shopify' },
        );
      }
      return {
        fulfillment_order_id: foId,
        released: true,
        ...(releaseAll ? { released_all: true } : { released_hold_ids: resolvedHoldIds, released_all: false }),
      };
    }
    case 'shopify_cancel_order': {
      const orderId = strArg(args, 'order_id', '5678904821');
      return {
        order_id: orderId,
        cancelled: true,
        status: 'cancelled',
        job_id: `gid://shopify/Job/demo_${stableHex(orderId)}`,
      };
    }
    case 'shopify_create_draft_order': {
      const suffix = stableHex(strArg(args, 'email', 'demo@example.com'));
      return {
        draft_order_id: `demo_draft_${suffix}`,
        name: `#D${suffix.slice(0, 4).toUpperCase()}`,
        invoice_url: `https://demo-store.myshopify.com/invoices/${suffix}`,
        status: 'open',
      };
    }
    case 'shopify_send_order_invoice':
      return { order_id: strArg(args, 'order_id', '5678904821'), sent: true };
    case 'shopify_get_customer': {
      const cid = strArg(args, 'customer_id', '88001234').replace(/^gid:\/\/shopify\/Customer\//, '');
      return {
        customer_id: cid,
        email: 'vip-demo@example.com',
        first_name: 'Maya',
        last_name: 'Chen',
        state: 'enabled',
        tags: ['vip', 'repeat'],
        orders_count: 5,
        total_spent: '1450.00',
        currency: 'USD',
        email_marketing_consent: 'subscribed',
      };
    }
    case 'shopify_add_customer_tags':
      return { customer_id: strArg(args, 'customer_id', '88001234'), tags: strArrayArg(args, 'tags'), applied: true };
    case 'shopify_remove_customer_tags':
      return { customer_id: strArg(args, 'customer_id', '88001234'), tags: strArrayArg(args, 'tags'), removed: true };
    case 'shopify_get_product': {
      const pid = strArg(args, 'product_id', '77001001');
      return {
        product_id: pid,
        title: 'Demo Espresso Grinder',
        handle: 'demo-espresso-grinder',
        status: 'active',
        tags: 'featured, coffee',
      };
    }
    case 'shopify_add_product_tags':
      return { product_id: strArg(args, 'product_id', '77001001'), tags: strArrayArg(args, 'tags'), applied: true };
    case 'shopify_remove_product_tags':
      return { product_id: strArg(args, 'product_id', '77001001'), tags: strArrayArg(args, 'tags'), removed: true };
    case 'shopify_set_metafield': {
      const ownerId = strArg(args, 'owner_id', 'gid://shopify/Order/5678904821');
      const ns = strArg(args, 'namespace', 'custom');
      const key = strArg(args, 'key', 'tier');
      return { metafield_id: `demo_mf_${stableHex(`${ownerId}:${ns}:${key}`)}`, owner_id: ownerId, namespace: ns, key, updated: true };
    }
    case 'shopify_graphql_request':
      return { data: { demo: true }, ok: true };
    case 'shopify_get_order_data':
      return {
        orders: [
          {
            order_id: '5678904821',
            order_number: '#4821',
            total_cents: 78500,
            total_price: '785.00',
            currency: 'USD',
            fulfillment_status: 'unfulfilled',
            financial_status: 'paid',
            tags: ['vip', 'demo'],
            email: 'demo-buyer@example.com',
            created_at: '2026-01-01T09:00:00Z',
          },
        ],
        count: 1,
        has_next_page: false,
        end_cursor: null,
      };
    case 'shopify_capture_payment': {
      const orderId = strArg(args, 'order_id', '5678904821').replace(/^gid:\/\/shopify\/Order\//, '');
      if (args.currency !== undefined && args.currency !== null && (typeof args.currency !== 'string' || !args.currency.trim())) {
        throw new CommerceMcpError(
          'INVALID_ARGUMENTS',
          'shopify currency must be a recognized ISO-4217 3-letter currency code',
          { provider: 'shopify' },
        );
      }
      const currency = typeof args.currency === 'string' ? args.currency.trim().toUpperCase() : 'USD';
      const decimals = getIsoCurrencyDecimals(currency);
      const amount = args.amount !== undefined && args.amount !== null
        ? parsePositiveAmountString(args.amount, 'amount', currency)
        : parsePositiveAmountString(decimals === 0 ? '78500' : '785', 'amount', currency);
      return {
        order_id: orderId,
        transaction_id: `demo_tx_${stableHex(`${orderId}:${amount}`)}`,
        status: 'success',
        captured: true,
        pending: false,
        amount,
        currency,
      };
    }
    case 'shopify_add_order_line_item': {
      const orderId = strArg(args, 'order_id', '5678904821').replace(/^gid:\/\/shopify\/Order\//, '');
      const variantId = strArg(args, 'variant_id', '9002').replace(/^gid:\/\/shopify\/ProductVariant\//, '');
      const rawQty = args.quantity;
      const quantity = typeof rawQty === 'number' && Number.isInteger(rawQty) && rawQty >= 1
        ? rawQty
        : typeof rawQty === 'string' && /^\d+$/.test(rawQty.trim()) && Number(rawQty.trim()) >= 1
          ? Number(rawQty.trim())
          : 1;
      return {
        order_id: orderId,
        calculated_order_id: `demo_calc_${stableHex(`${orderId}:${variantId}`)}`,
        variant_id: variantId,
        quantity,
        committed: true,
      };
    }
    case 'shopify_archive_order': {
      const orderId = strArg(args, 'order_id', '5678904821').replace(/^gid:\/\/shopify\/Order\//, '');
      return {
        order_id: orderId,
        archived: true,
        closed_at: '2026-01-01T12:00:00Z',
      };
    }
    case 'shopify_get_product_data':
      return {
        products: [
          {
            product_id: '77001001',
            title: 'Demo Espresso Grinder',
            handle: 'demo-espresso-grinder',
            status: 'active',
            total_inventory: 12,
            tags: ['featured', 'coffee'],
            vendor: 'Archway Demo',
            product_type: 'Equipment',
          },
        ],
        count: 1,
        has_next_page: false,
        end_cursor: null,
      };
    case 'shopify_get_inventory_data':
      return {
        inventory_items: [
          {
            inventory_item_id: '88001001',
            sku: 'SKU-100',
            tracked: true,
            total_available: 4,
            inventory_levels: [
              { location_id: 'loc_1', location_name: 'PDX Warehouse', available: 4 },
            ],
          },
        ],
        count: 1,
        has_next_page: false,
        end_cursor: null,
      };
    case 'shopify_hide_product': {
      const productId = strArg(args, 'product_id', '77001001').replace(/^gid:\/\/shopify\/Product\//, '');
      const hasPublication = typeof args.publication_id === 'string' && args.publication_id.trim().length > 0;
      return {
        product_id: productId,
        published: false,
        status: hasPublication ? 'unpublished' : 'draft',
      };
    }
    case 'shopify_publish_product': {
      const productId = strArg(args, 'product_id', '77001001').replace(/^gid:\/\/shopify\/Product\//, '');
      return {
        product_id: productId,
        published: true,
        status: 'active',
      };
    }
    case 'slack_post_message': {
      const channel = strArg(args, 'channel', '#ops');
      const text = strArg(args, 'text', '');
      return { channel, ts: `1735689600.${stableHex(`${channel}:${text}`, 6)}`, ok: true };
    }
    case 'slack_list_channel_messages':
      return {
        messages: [{ ts: '1735689600.000100', user_id: 'U_DEMO', text: 'Demo channel message' }],
      };
    case 'stripe_get_payment_intent':
      return {
        payment_intent_id: strArg(args, 'payment_intent_id', 'pi_demo_001'),
        amount_cents: 12900,
        currency: 'USD',
        status: 'succeeded',
      };
    case 'stripe_list_disputes':
      return {
        disputes: [{ dispute_id: 'dp_demo_001', charge_id: 'ch_demo_001', amount_cents: 25000, reason: 'fraudulent', status: 'needs_response' }],
      };
    case 'stripe_create_refund': {
      const pi = strArg(args, 'payment_intent_id', 'pi_demo_001');
      const amount = typeof args.amount_cents === 'number' ? Math.max(1, Math.trunc(args.amount_cents)) : 1000;
      return { refund_id: `re_demo_${stableHex(`${pi}:${amount}`)}`, amount_cents: amount, status: 'succeeded' };
    }
    case 'stripe_get_customer':
      return {
        customer_id: strArg(args, 'customer_id', 'cus_demo_001'),
        email: 'demo-customer@example.com',
        name: 'Demo Customer',
        currency: 'USD',
        delinquent: false,
      };
    case 'klaviyo_get_profile': {
      const id = strArg(args, 'profile_id', 'prof_demo_001');
      return {
        profile_id: id,
        email: id.includes('@') ? id : 'demo-profile@example.com',
        subscribed: true,
        subscription_status: 'subscribed',
      };
    }
    case 'klaviyo_track_event':
      return { accepted: true, event_id: strArg(args, 'event_id', 'evt_demo_001') };
    case 'klaviyo_add_profile_to_list':
      return { list_id: strArg(args, 'list_id', 'list_demo'), profile_id: strArg(args, 'profile_id', 'prof_demo_001'), added: true };
    case 'gorgias_get_ticket':
      return {
        ticket_id: strArg(args, 'ticket_id', '1001'),
        subject: 'Demo order inquiry',
        status: 'open',
        priority: 'normal',
        customer_email: 'demo-buyer@example.com',
      };
    case 'gorgias_list_open_tickets':
      return { tickets: [{ ticket_id: '1001', subject: 'Demo order inquiry', priority: 'normal' }] };
    case 'gorgias_add_internal_note': {
      const tid = strArg(args, 'ticket_id', '1001');
      return { message_id: `msg_demo_${stableHex(`${tid}:${strArg(args, 'body', '')}`)}`, ticket_id: tid };
    }
    case 'gorgias_create_ticket': {
      const subject = strArg(args, 'subject', 'Demo ticket');
      return { ticket_id: `demo_${stableHex(subject, 6)}`, subject, status: 'open' };
    }
    case 'zendesk_list_tickets':
      return { tickets: [{ ticket_id: '2001', subject: 'Demo Zendesk ticket', status: 'open', priority: 'normal' }] };
    case 'zendesk_get_ticket':
      return { ticket_id: strArg(args, 'ticket_id', '2001'), subject: 'Demo Zendesk ticket', status: 'open', priority: 'normal' };
    case 'zendesk_update_ticket_tags':
      return { ticket_id: strArg(args, 'ticket_id', '2001'), tags: strArrayArg(args, 'tags') };
    case 'zendesk_create_ticket': {
      const subject = strArg(args, 'subject', 'Demo Zendesk ticket');
      return { ticket_id: `zd_demo_${stableHex(subject, 6)}`, subject, status: 'new' };
    }
    case 'zendesk_add_ticket_tag':
      return { ticket_id: strArg(args, 'ticket_id', '2001'), tag: strArg(args, 'tag', 'demo'), applied: true };
    case 'resend_send_email':
      return { email_id: `re_email_demo_${stableHex(strArg(args, 'to', 'demo@example.com'))}`, queued: true };
    case 'resend_get_email_status':
      return { email_id: strArg(args, 'email_id', 're_email_demo_001'), status: 'delivered' };
    case 'hubspot_get_contact': {
      const contactId = strArg(args, 'contact_id', 'hs_contact_demo_001');
      return { contact_id: contactId, email: 'demo-contact@example.com', lifecycle_stage: 'customer' };
    }
    case 'hubspot_search_contacts': {
      const email = strArg(args, 'email', 'demo-contact@example.com');
      const stage = strArg(args, 'lifecycle_stage', 'customer');
      return {
        contacts: [{
          contact_id: `hs_demo_${stableHex(email, 6)}`,
          email,
          first_name: 'Maya',
          last_name: 'Chen',
          lifecycle_stage: stage,
        }],
      };
    }
    case 'hubspot_list_deals':
      return {
        deals: [{
          deal_id: 'hs_deal_demo_001',
          deal_name: 'Demo Wholesale Renewal',
          stage: strArg(args, 'stage', 'qualifiedtobuy'),
          amount_cents: 450000,
        }],
      };
    case 'hubspot_upsert_deal': {
      const ext = strArg(args, 'external_id', 'ext_demo_001');
      return {
        deal_id: `hs_deal_${stableHex(ext, 8)}`,
        stage: strArg(args, 'stage', 'qualifiedtobuy'),
      };
    }
    case 'hubspot_log_note': {
      const ext = strArg(args, 'external_id', 'note_demo_001');
      return {
        note_id: `hs_note_${stableHex(ext, 8)}`,
        recorded_at: '2026-01-01T00:00:00.000Z',
      };
    }
    case 'hubspot_associate_records':
      return {
        associated: true,
        association_type: strArg(args, 'association_type', 'deal_to_contact'),
      };
    case 'google_sheets_read_range':
      return {
        rows: [
          { row_number: 1, values: ['order_id', 'status', 'total'] },
          { row_number: 2, values: ['5678904821', 'fulfilled', '785.00'] },
        ],
      };
    case 'google_sheets_append_row': {
      const range = strArg(args, 'range', 'Sheet1!A:C');
      const sheet = range.includes('!') ? range.split('!')[0]! : 'Sheet1';
      return {
        updated_range: `${sheet}!A3:C3`,
        updated_rows: 1,
      };
    }
    case 'shipstation_get_shipment':
      return {
        shipment_id: strArg(args, 'shipment_id', 'ss_demo_1001'),
        order_number: '#4821',
        carrier: 'ups',
        status: 'shipped',
      };
    case 'shipstation_list_awaiting_shipments':
      return {
        shipments: [{
          shipment_id: 'ss_demo_1002',
          order_number: '#4822',
          age_hours: 28,
          warehouse: 'PDX-01',
        }],
      };
    case 'recharge_get_subscription':
      return {
        subscription_id: strArg(args, 'subscription_id', 'rc_sub_demo_001'),
        status: 'active',
        next_charge_at: '2026-02-01T00:00:00Z',
      };
    case 'recharge_skip_charge':
      return {
        charge_id: strArg(args, 'charge_id', 'rc_chg_demo_001'),
        skipped: true,
      };
    case 'loop_returns_get_return':
      return {
        return_id: strArg(args, 'return_id', 'lr_demo_001'),
        order_id: '5678904821',
        refund_cents: 14900,
        state: 'flagged',
      };
    case 'loop_returns_approve_return':
      return {
        return_id: strArg(args, 'return_id', 'lr_demo_001'),
        approved: true,
      };
    case 'postmark_send_email':
      return {
        message_id: `pm_demo_${stableHex(`${strArg(args, 'to', 'demo@example.com')}:${strArg(args, 'subject', 'demo')}`)}`,
        error_code: 0,
      };
    case 'postmark_get_bounce_stats':
      return {
        stream_id: strArg(args, 'stream_id', 'outbound'),
        hard_bounces: 2,
        soft_bounces: 5,
      };
    case 'linear_create_issue': {
      const team = strArg(args, 'team_id', 'OPS');
      const title = strArg(args, 'title', 'Demo issue');
      const hex = stableHex(`${team}:${title}`, 6);
      const num = (parseInt(hex.slice(0, 4), 16) % 900) + 100;
      const identifier = `OPS-${num}`;
      return {
        issue_id: `lin_demo_${hex}`,
        identifier,
        url: `https://linear.app/demo/issue/${identifier}`,
      };
    }
    case 'linear_list_triage_issues':
      return {
        issues: [{
          issue_id: 'lin_demo_101',
          identifier: 'OPS-101',
          title: 'Demo checkout latency triage issue',
        }],
      };
    case 'github_create_issue': {
      const repo = strArg(args, 'repo', 'demo-org/demo-repo');
      const title = strArg(args, 'title', 'Demo issue');
      const num = (parseInt(stableHex(`${repo}:${title}`, 4), 16) % 900) + 1;
      return {
        issue_number: num,
        url: `https://github.com/${repo}/issues/${num}`,
      };
    }
    case 'github_list_pull_requests':
      return {
        pull_requests: [{
          number: 42,
          title: 'Demo release readiness PR',
          author: 'demo-bot',
        }],
      };
    case 'postgres_query_readonly':
      return {
        rows: [
          { id: 'row_demo_001', updated_at: '2026-01-01T12:00:00.000Z' },
          { id: 'row_demo_002', updated_at: '2026-01-01T12:05:00.000Z' },
        ],
      };
    case 'airtable_list_records':
      return {
        records: [{
          record_id: 'recDemo000000001',
          title: 'Demo Airtable record',
        }],
      };
    case 'airtable_create_record': {
      const title = strArg(args, 'title', 'Demo record');
      return {
        record_id: `recDemo${stableHex(title, 10)}`,
        created: true,
      };
    }
    case 'twilio_send_sms': {
      const to = strArg(args, 'to', '+15551234567');
      const body = strArg(args, 'body', 'demo');
      return {
        message_sid: `SMdemo${stableHex(`${to}:${body}`, 26)}`,
        status: 'queued',
      };
    }
    case 'twilio_get_message_status':
      return {
        message_sid: strArg(args, 'message_sid', 'SMdemo00000000000000000000000001'),
        status: 'delivered',
      };
    case 'intercom_get_conversation':
      return {
        conversation_id: strArg(args, 'conversation_id', 'conv_demo_001'),
        state: 'open',
        priority: 'priority',
      };
    case 'intercom_reply_conversation':
      return {
        conversation_id: strArg(args, 'conversation_id', 'conv_demo_001'),
        delivered: true,
      };
    case 'notion_query_database':
      return {
        pages: [{
          page_id: 'notion_demo_page_001',
          title: 'Demo Operations Runbook',
        }],
      };
    case 'notion_create_page': {
      const title = strArg(args, 'title', 'Demo Page');
      const hex = stableHex(title, 12);
      return {
        page_id: `notion_demo_${hex}`,
        url: `https://www.notion.so/demo-${hex}`,
      };
    }
    case 'jira_search_issues': {
      const projectKey = strArg(args, 'project_key', 'OPS');
      return {
        issues: [{
          key: `${projectKey}-101`,
          summary: 'Demo fulfillment incident',
          status: 'In Progress',
        }],
      };
    }
    case 'jira_create_issue': {
      const projectKey = strArg(args, 'project_key', 'OPS');
      const summary = strArg(args, 'summary', 'Demo issue');
      const num = (parseInt(stableHex(`${projectKey}:${summary}`, 4), 16) % 900) + 100;
      return {
        issue_key: `${projectKey}-${num}`,
        issue_id: `${10000 + num}`,
      };
    }
    case 'salesforce_get_account':
      return {
        account_id: strArg(args, 'account_id', '001000000000001AAA'),
        name: 'Demo Commerce Enterprise',
        tier: 'Enterprise',
      };
    case 'salesforce_search_contacts': {
      const email = strArg(args, 'email', 'buyer@demo-account.example');
      return {
        contacts: [{
          contact_id: `003${stableHex(email, 12)}AAA`,
          account_id: strArg(args, 'account_id', '001000000000001AAA'),
          email,
          name: 'Maya Chen',
        }],
      };
    }
    case 'salesforce_list_opportunities':
      return {
        opportunities: [{
          opportunity_id: '006000000000001AAA',
          account_id: strArg(args, 'account_id', '001000000000001AAA'),
          name: 'Demo Annual Expansion',
          stage_name: strArg(args, 'stage_name', 'Qualification'),
          amount_cents: 500000,
        }],
      };
    case 'salesforce_upsert_case': {
      const ext = strArg(args, 'external_id', 'case_ext_demo_001');
      const hex = stableHex(ext, 12);
      return {
        case_id: `500${hex}AAA`,
        case_number: `000${hex.slice(0, 5)}`,
      };
    }
    case 'salesforce_log_activity': {
      const ext = strArg(args, 'external_id', 'act_ext_demo_001');
      return {
        activity_id: `00T${stableHex(ext, 12)}AAA`,
        status: 'Completed',
      };
    }
    case 'salesforce_update_opportunity_stage':
      return {
        opportunity_id: strArg(args, 'opportunity_id', '006000000000001AAA'),
        stage_name: strArg(args, 'stage_name', 'Closed Won'),
      };
    case 'attentive_get_subscriber':
      return {
        subscriber_id: strArg(args, 'subscriber_id', 'sub_demo_001'),
        opted_in: true,
      };
    case 'attentive_send_event':
      return {
        accepted: true,
        event_id: strArg(args, 'event_id', 'att_evt_demo_001'),
      };
    case 'segment_track_event':
      return {
        accepted: true,
        message_id: strArg(args, 'message_id', 'seg_msg_demo_001'),
      };
    case 'http_webhook_fetch_feed':
      return {
        items: [{
          id: 'feed_item_demo_001',
          summary: 'Demo webhook feed event',
        }],
      };
    case 'http_webhook_post_signed':
      return {
        delivered: true,
        status_code: 200,
      };
    default:
      return undefined;
  }
}
