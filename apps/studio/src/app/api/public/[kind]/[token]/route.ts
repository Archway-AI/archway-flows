import { createPublicHandler } from '../../../../../lib/public-route-handler';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

const handle = createPublicHandler();

export const GET = handle;
export const POST = handle;
